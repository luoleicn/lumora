//! Reader identities describe immutable file versions, independent of the
//! content hashes used for sync and annotations. Anonymous files disappear
//! when the last reader, tool and cache entry release their descriptors.
use super::{page_geometry, worker, Page};
use crate::native_pdf::{
    extract_document_links, parse_page_count, parse_page_sizes, NativePdfDocumentInfo,
    NativePdfLink, NativePdfPageInfo, MAX_PDF_LINK_PARSE_BYTES,
};
use lumora_pdf_renderer::linux::INPUT;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    fs::{File, Metadata},
    io::{self, Read, Seek},
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::Path,
    process::Command,
    sync::{Arc, LazyLock, Mutex, OnceLock},
};

const RECENT_BYTES: u64 = 128 * 1024 * 1024;
const RECENT_DOCUMENTS: usize = 2;
type Slot = Arc<OnceLock<Result<Arc<Document>, String>>>;

#[derive(Default)]
struct Sessions {
    active: HashMap<String, (usize, Slot)>,
    recent: VecDeque<(String, Slot, u64)>,
}

impl Sessions {
    fn retain_recent(&mut self, id: &str, slot: Slot, size: u64) {
        if size > RECENT_BYTES {
            return;
        }
        self.recent.push_back((id.to_owned(), slot, size));
        while self.recent.len() > RECENT_DOCUMENTS
            || self.recent.iter().map(|(_, _, size)| size).sum::<u64>() > RECENT_BYTES
        {
            self.recent.pop_front();
        }
    }
}

static SESSIONS: LazyLock<Mutex<Sessions>> = LazyLock::new(Mutex::default);

pub(super) fn trim_recent() {
    if let Ok(mut sessions) = SESSIONS.lock() {
        sessions.recent.clear();
    }
}

pub(super) struct Document {
    pub(super) file: File,
    size: u64,
    page_count: usize,
    initial: Vec<Page>,
    complete: OnceLock<Result<Vec<Page>, String>>,
    links: OnceLock<Vec<Vec<NativePdfLink>>>,
}

impl Document {
    fn read(id: &str, snapshot: File, first_page_width: Option<u32>) -> Result<Self, String> {
        // Reopen read-only before sharing the file with another process.
        let file =
            File::open(format!("/proc/self/fd/{}", snapshot.as_raw_fd())).map_err(io_error)?;
        drop(snapshot);
        let size = file.metadata().map_err(io_error)?.len();
        worker::prepare(id, &file, first_page_width);
        // A fit-width open only needs sheet one. A restored view must have
        // all exact sizes before converting its saved offset into a page.
        let (page_count, initial) = read_geometry(&file, first_page_width.is_some())?;
        Ok(Self {
            file,
            size,
            page_count,
            initial,
            complete: OnceLock::new(),
            links: OnceLock::new(),
        })
    }

    fn pages(&self) -> Result<&[Page], String> {
        if self.initial.len() == self.page_count {
            return Ok(&self.initial);
        }
        self.complete
            .get_or_init(|| {
                let (count, pages) = read_geometry(&self.file, false)?;
                if count != self.page_count || pages.first() != self.initial.first() {
                    return Err("Inconsistent PDF page metadata.".into());
                }
                Ok(pages)
            })
            .as_deref()
            .map_err(Clone::clone)
    }

    pub(super) fn page(&self, number: u32) -> Result<&Page, String> {
        let index = number.checked_sub(1).ok_or("Invalid native PDF page.")? as usize;
        if index >= self.page_count {
            return Err("Invalid native PDF page.".into());
        }
        if let Some(page) = self.initial.get(index) {
            return Ok(page);
        }
        Ok(&self.pages()?[index])
    }

    fn info(&self, id: &str, first_only: bool) -> Result<NativePdfDocumentInfo, String> {
        let pages = if first_only && self.complete.get().is_none() {
            &self.initial[..]
        } else {
            self.pages()?
        };
        Ok(NativePdfDocumentInfo {
            session_id: id.to_owned(),
            pages: page_infos(pages),
            total_pages: (pages.len() < self.page_count).then_some(self.page_count),
        })
    }

    fn extract_links(&self) -> Result<Vec<Vec<NativePdfLink>>, String> {
        if self.size > MAX_PDF_LINK_PARSE_BYTES as u64 {
            return Ok(Vec::new());
        }
        // SAFETY: this anonymous snapshot has no writers. GBytes retains
        // the read-only mapping until lopdf is done borrowing its bytes.
        let bytes: glib::Bytes = unsafe {
            let map = glib::ffi::g_mapped_file_new_from_fd(
                self.file.as_raw_fd(),
                glib::ffi::GFALSE,
                std::ptr::null_mut(),
            );
            if map.is_null() {
                return Err("Failed to map PDF snapshot for links.".into());
            }
            let bytes = glib::ffi::g_mapped_file_get_bytes(map);
            glib::ffi::g_mapped_file_unref(map);
            glib::translate::from_glib_full(bytes)
        };
        extract_document_links(&bytes, &page_infos(self.pages()?))
    }
}

fn page_infos(pages: &[Page]) -> Vec<NativePdfPageInfo> {
    pages
        .iter()
        .map(|p| NativePdfPageInfo {
            width: p.width,
            height: p.height,
            links: Vec::new(),
        })
        .collect()
}

fn read_geometry(file: &File, first_only: bool) -> Result<(usize, Vec<Page>), String> {
    let limit = if first_only { "1" } else { "100000" };
    let output = Command::new("pdfinfo")
        .args(["-f", "1", "-l", limit, "-box", INPUT])
        .stdin(file.try_clone().map_err(io_error)?)
        .output()
        .map_err(|e| format!("Native PDF metadata service is unavailable: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "Native PDF metadata failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    let metadata = String::from_utf8_lossy(&output.stdout);
    let count = parse_page_count(&metadata)?;
    let mut pages = parse_page_sizes(&metadata, if first_only { 1 } else { count })?;
    Ok((count, page_geometry(&metadata, &mut pages)))
}

// Completion borrows the existing session. It never reopens the source path
// or takes a second reader reference, even with concurrent requests.
pub(in crate::native_pdf) fn document_pages(id: &str) -> Result<NativePdfDocumentInfo, String> {
    get(id)?.info(id, false)
}

fn io_error(e: io::Error) -> String {
    format!("Native PDF snapshot failed: {e}")
}

fn version(m: &Metadata) -> Result<String, String> {
    if !m.is_file() {
        return Err("Expected a regular PDF file.".into());
    }
    let mut hash = Sha256::new();
    hash.update(b"linux-pdf-file-v1");
    for field in [
        m.dev(),
        m.ino(),
        m.len(),
        m.mtime() as u64,
        m.mtime_nsec() as u64,
        m.ctime() as u64,
        m.ctime_nsec() as u64,
    ] {
        hash.update(field.to_le_bytes());
    }
    Ok(hex::encode(hash.finalize()))
}

fn snapshot(mut source: File, expected: &str) -> Result<File, String> {
    let mut dest = tempfile::tempfile().map_err(io_error)?;
    if rustix::fs::ioctl_ficlone(&dest, &source).is_err() {
        io::copy(&mut source, &mut dest).map_err(io_error)?;
    }
    let after = source.metadata().map_err(io_error)?;
    if dest.metadata().map_err(io_error)?.len() != after.len() || version(&after)? != expected {
        return Err("PDF changed during snapshot.".into());
    }
    Ok(dest)
}

pub(in crate::native_pdf) fn open_path(
    path: &Path,
    first_page_width: Option<u32>,
) -> Result<NativePdfDocumentInfo, String> {
    let source = File::open(path).map_err(io_error)?;
    let id = version(&source.metadata().map_err(io_error)?)?;
    let result = acquire(&id, first_page_width, || snapshot(source, &id))?;
    if std::fs::metadata(path)
        .map_err(io_error)
        .and_then(|m| version(&m))
        .as_ref()
        != Ok(&id)
    {
        close(&id)?;
        return Err("PDF changed while opening.".into());
    }
    Ok(result)
}

// Legacy IndexedDB uploads have no stable source path. Keep their content
// identity without allocating a second, document-sized buffer.
pub(in crate::native_pdf) fn open_upload(path: &Path) -> Result<NativePdfDocumentInfo, String> {
    let source = File::open(path).map_err(io_error)?;
    let expected = version(&source.metadata().map_err(io_error)?)?;
    let mut file = snapshot(source, &expected)?;
    file.rewind().map_err(io_error)?;
    let mut header = [0; 5];
    if file.read_exact(&mut header).is_err() || &header != b"%PDF-" {
        return Err("Native renderer received invalid PDF data.".into());
    }
    let mut hash = Sha256::new();
    hash.update(header);
    io::copy(&mut file, &mut hash).map_err(io_error)?;
    acquire(&hex::encode(hash.finalize()), None, || Ok(file))
}

fn acquire(
    id: &str,
    first_page_width: Option<u32>,
    create: impl FnOnce() -> Result<File, String>,
) -> Result<NativePdfDocumentInfo, String> {
    let slot = {
        let mut sessions = SESSIONS.lock().map_err(|e| e.to_string())?;
        let recent = sessions
            .recent
            .iter()
            .position(|(key, ..)| key == id)
            .and_then(|i| sessions.recent.remove(i))
            .map(|(_, slot, _)| slot);
        let (readers, slot) = sessions
            .active
            .entry(id.to_owned())
            .or_insert_with(|| (0, recent.unwrap_or_default()));
        *readers += 1;
        slot.clone()
    };
    // Do not hold the registry lock during copying, metadata or link work.
    let result = slot
        .get_or_init(|| {
            create()
                .and_then(|file| Document::read(id, file, first_page_width))
                .map(Arc::new)
        })
        .as_ref()
        .map_err(Clone::clone)
        .and_then(|doc| doc.info(id, first_page_width.is_some()));
    if result.is_err() {
        close(id)?;
    }
    result
}

pub(super) fn get(id: &str) -> Result<Arc<Document>, String> {
    SESSIONS
        .lock()
        .map_err(|e| e.to_string())?
        .active
        .get(id)
        .and_then(|(_, slot)| slot.get())
        .cloned()
        .unwrap_or_else(|| Err("Native PDF session has expired.".into()))
}

pub(in crate::native_pdf) fn attach_file(command: &mut Command, id: &str) -> Result<(), String> {
    command
        .stdin(get(id)?.file.try_clone().map_err(io_error)?)
        .arg(INPUT);
    Ok(())
}

pub(in crate::native_pdf) fn page_links(
    id: &str,
    number: u32,
) -> Result<Vec<NativePdfLink>, String> {
    let doc = get(id)?;
    doc.page(number)?;
    let links = doc.links.get_or_init(|| {
        doc.extract_links().unwrap_or_else(|error| {
            eprintln!("Native PDF link extraction unavailable: {error}");
            Vec::new()
        })
    });
    Ok(links
        .get((number - 1) as usize)
        .cloned()
        .unwrap_or_default())
}

pub(in crate::native_pdf) fn close(id: &str) -> Result<(), String> {
    let mut sessions = SESSIONS.lock().map_err(|e| e.to_string())?;
    let Some((readers, slot)) = sessions.active.get_mut(id) else {
        return Ok(());
    };
    *readers -= 1;
    if *readers > 0 {
        return Ok(());
    }
    let slot = slot.clone();
    sessions.active.remove(id);
    if let Some(Ok(doc)) = slot.get() {
        // A failed or abandoned completion must be retryable on the next open.
        if doc.initial.len() == doc.page_count || matches!(doc.complete.get(), Some(Ok(_))) {
            let size = doc.size;
            sessions.retain_recent(id, slot, size);
        }
    }
    drop(sessions);
    worker::release(id);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_pdf::{find, page_text, NativePdfLinkTarget};
    use lopdf::{dictionary, Document as Pdf, Object, Stream};
    use std::fs;

    fn fixture(word: &str) -> Vec<u8> {
        fixture_pages(word, false)
    }

    fn fixture_pages(word: &str, mixed: bool) -> Vec<u8> {
        let mut pdf = Pdf::with_version("1.7");
        let pages = pdf.new_object_id();
        let font = pdf.add_object(dictionary! {
            "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica",
        });
        let stream = pdf.add_object(Stream::new(
            dictionary! {},
            format!("BT /F1 12 Tf 40 700 Td ({word}) Tj ET").into_bytes(),
        ));
        let link = pdf.add_object(dictionary! {
            "Type" => "Annot", "Subtype" => "Link",
            "Rect" => vec![40.into(), 700.into(), 150.into(), 730.into()],
            "A" => dictionary! { "S" => "URI", "URI" => Object::string_literal(format!("https://example.org/{word}")) },
        });
        let page = pdf.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages, "Contents" => stream,
            "Annots" => vec![link.into()],
            "Resources" => dictionary! { "Font" => dictionary! { "F1" => font } },
            "MediaBox" => vec![0.into(), 0.into(), 600.into(), 800.into()],
        });
        let mut kids = vec![Object::Reference(page)];
        if mixed {
            let landscape = pdf.add_object(dictionary! {
                "Type" => "Page", "Parent" => pages, "Rotate" => 90,
                "MediaBox" => vec![0.into(), 0.into(), 400.into(), 700.into()],
            });
            kids.push(landscape.into());
        }
        pdf.objects.insert(
            pages,
            dictionary! {
                "Type" => "Pages", "Count" => kids.len() as i64, "Kids" => kids,
            }
            .into(),
        );
        let catalog = pdf.add_object(dictionary! {"Type" => "Catalog", "Pages" => pages});
        pdf.trailer.set("Root", catalog);
        let mut bytes = vec![];
        pdf.save_to(&mut bytes).unwrap();
        bytes
    }

    #[test]
    fn first_page_is_available_before_mixed_sizes_and_completion_uses_one_session() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("mixed.pdf");
        fs::write(&path, fixture_pages("first", true)).unwrap();
        let first = open_path(&path, Some(1600)).unwrap();
        let id = &first.session_id;
        assert_eq!(first.total_pages, Some(2));
        assert_eq!(first.pages.len(), 1);
        let doc = get(id).unwrap();
        assert_eq!(doc.page(1).unwrap().width, 600.);
        assert!(doc.page(3).is_err());
        assert!(doc.complete.get().is_none());
        fs::remove_file(&path).unwrap();
        std::thread::scope(|threads| {
            for _ in 0..2 {
                threads.spawn(|| {
                    let full = document_pages(id).unwrap();
                    assert_eq!(&full.session_id, id);
                    assert_eq!(full.total_pages, None);
                    assert_eq!(full.pages.len(), 2);
                    assert_eq!(full.pages[0].height, 800.);
                    assert_eq!(full.pages[1].width, 700.);
                    assert_eq!(full.pages[1].height, 400.);
                });
            }
        });
        close(id).unwrap();
        assert!(document_pages(id).is_err());
    }

    #[test]
    fn restored_views_and_single_sheets_do_not_need_completion() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("restore.pdf");
        fs::write(&path, fixture_pages("first", true)).unwrap();
        let restored = open_path(&path, None).unwrap();
        assert_eq!(restored.pages.len(), 2);
        assert_eq!(restored.total_pages, None);
        close(&restored.session_id).unwrap();
        fs::write(&path, fixture("only")).unwrap();
        let single = open_path(&path, Some(1600)).unwrap();
        assert_eq!(single.pages.len(), 1);
        assert_eq!(single.total_pages, None);
        close(&single.session_id).unwrap();
    }

    #[test]
    fn snapshot_keeps_text_links_and_search_consistent_across_replacements() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("论文.pdf");
        fs::write(&path, fixture("first")).unwrap();
        let first = open_path(&path, None).unwrap();
        let id = &first.session_id;
        let doc = get(id).unwrap();
        assert!(doc.links.get().is_none());
        trim_recent();
        assert!(Arc::ptr_eq(&doc, &get(id).unwrap()));
        assert!(first.pages[0].links.is_empty());
        assert_eq!(open_path(&path, None).unwrap().session_id, *id);
        close(id).unwrap();
        assert!(Arc::ptr_eq(&doc, &get(id).unwrap()));

        let next = dir.path().join("replacement.pdf");
        fs::write(&next, fixture("other")).unwrap();
        fs::rename(&next, &path).unwrap();
        let second = open_path(&path, None).unwrap().session_id;
        assert_ne!(id, &second);
        fs::remove_file(&path).unwrap();
        assert!(page_text(id, 1).unwrap().ends_with(b"first"));
        assert!(page_text(&second, 1).unwrap().ends_with(b"other"));
        assert_eq!(find::search(id, "first", 0).unwrap()[0], 1);
        assert!(doc.links.get().is_none());
        assert!(page_links(id, 2).is_err());
        assert!(matches!(&page_links(id, 1).unwrap()[0].target,
            NativePdfLinkTarget::External { url } if url == "https://example.org/first"));
        assert!(doc.links.get().is_some());
        close(id).unwrap();
        assert!(get(id).is_err());
        assert!(page_links(id, 1).is_err());
        close(&second).unwrap();
    }

    #[test]
    fn detects_changes_during_copy_and_preserves_legacy_upload_digests() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("upload.tmp");
        fs::write(&path, b"invalid").unwrap();
        assert!(open_upload(&path).is_err());
        let original = File::open(&path).unwrap();
        let stale = version(&original.metadata().unwrap()).unwrap();
        let bytes = fixture("upload");
        fs::write(&path, &bytes).unwrap();
        assert!(snapshot(original, &stale).is_err());
        let id = open_upload(&path).unwrap().session_id;
        assert_eq!(id, hex::encode(Sha256::digest(&bytes)));
        fs::remove_file(&path).unwrap();
        assert_eq!(page_links(&id, 1).unwrap().len(), 1);
        close(&id).unwrap();
    }

    #[test]
    fn recent_snapshots_are_bounded_by_both_size_and_count() {
        let mut sessions = Sessions::default();
        for id in ["a", "b", "c"] {
            sessions.retain_recent(id, Slot::default(), 1);
        }
        assert_eq!(sessions.recent.len(), 2);
        assert_eq!(sessions.recent[0].0, "b");
        sessions.retain_recent("big", Slot::default(), RECENT_BYTES);
        sessions.retain_recent("oversized", Slot::default(), RECENT_BYTES + 1);
        assert_eq!(sessions.recent.len(), 1);
        assert_eq!(sessions.recent[0].0, "big");
    }

    #[test]
    fn deduplicates_concurrent_opens_and_retries_after_errors() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let id = uuid::Uuid::new_v4().to_string();
        assert!(acquire(&id, None, || Err("disk full".into())).is_err());
        let count = AtomicUsize::new(0);
        std::thread::scope(|threads| {
            for _ in 0..4 {
                threads.spawn(|| {
                    acquire(&id, None, || {
                        count.fetch_add(1, Ordering::Relaxed);
                        let mut file = tempfile::tempfile().unwrap();
                        std::io::Write::write_all(&mut file, &fixture("once")).unwrap();
                        Ok(file)
                    })
                    .unwrap();
                });
            }
        });
        assert_eq!(count.into_inner(), 1);
        for _ in 0..4 {
            assert!(get(&id).is_ok());
            close(&id).unwrap();
        }
        assert!(get(&id).is_err());
    }
}

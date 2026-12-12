// Session IDs identify immutable PDF snapshots. Keep a bounded
// set of normalized texts, never the search terms or previous match lists.
use std::collections::VecDeque;
use std::sync::{Arc, LazyLock, Mutex, OnceLock};

static CACHE: LazyLock<DocumentTexts> = LazyLock::new(DocumentTexts::default);

#[cfg(target_os = "macos")]
pub(super) extern "C" fn trim_search() {
    if let Ok(mut entries) = CACHE.0.lock() {
        entries.clear();
    }
}

const MAX_ENTRIES: usize = 256;
const MAX_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES: usize = 4 * 1024 * 1024;
type TextSlot = Arc<OnceLock<Result<Arc<str>, String>>>;

#[derive(Default)]
struct DocumentTexts(Mutex<VecDeque<(String, TextSlot)>>);

impl DocumentTexts {
    fn load(
        &self,
        id: &str,
        extract: impl FnOnce() -> Result<String, String>,
    ) -> Result<Arc<str>, String> {
        let slot = {
            let mut entries = self.0.lock().map_err(|e| e.to_string())?;
            let entry = entries
                .iter()
                .position(|(key, _)| key == id)
                .and_then(|at| entries.remove(at))
                .unwrap_or_else(|| (id.to_owned(), TextSlot::default()));
            let slot = entry.1.clone();
            entries.push_back(entry);
            if entries.len() > MAX_ENTRIES {
                entries.pop_front();
            }
            slot
        };

        // Concurrent queries share an extraction without holding the LRU
        // lock while PDFKit or Poppler runs. Failures and oversize files are not retained.
        let result = slot.get_or_init(|| extract().map(|text| normalize_pages(&text).into()));
        if !matches!(result, Ok(text) if text.len() <= MAX_ENTRY_BYTES) {
            self.0
                .lock()
                .map_err(|e| e.to_string())?
                .retain(|(_, value)| !Arc::ptr_eq(value, &slot));
        }
        let mut entries = self.0.lock().map_err(|e| e.to_string())?;
        let mut bytes = 0;
        for i in (0..entries.len()).rev() {
            if let Some(Ok(value)) = entries[i].1.get() {
                bytes += value.len();
            }
            if bytes > MAX_TOTAL_BYTES {
                entries.drain(..=i);
                break;
            }
        }
        result.clone()
    }
}

fn normalize_pages(text: &str) -> String {
    text.split('\x0c')
        .map(|page| {
            page.split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase()
        })
        .collect::<Vec<_>>()
        .join("\x0c")
}

// Only send counts. The UI resolves the selected occurrence to a page
// lazily, avoiding millions of allocated strings for common characters.
fn find_matches(text: &str, query: &str) -> Vec<u32> {
    text.split('\x0c')
        .map(|page| page.matches(query).count() as u32)
        .collect()
}

pub(super) fn search(id: &str, query: &str, start: u32) -> Result<Vec<u32>, String> {
    if start >= 100000 {
        return Err("Invalid search page".into());
    }
    #[cfg(not(target_os = "macos"))]
    if start != 0 {
        return Ok(Vec::new());
    }
    let query = query
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    if query.is_empty() || query.chars().count() > 256 {
        return Ok(Vec::new());
    }
    let text = CACHE.load(&format!("{id}:{start}"), || {
        #[cfg(target_os = "macos")]
        {
            super::pdfkit::search_text(id, start)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let path = super::session_path(id)?;
            let output = std::process::Command::new("pdftotext")
                .arg("-layout")
                .arg(path)
                .arg("-")
                .output()
                .map_err(|error| format!("Native PDF search service is unavailable: {error}"))?;
            if !output.status.success() {
                return Err(format!(
                    "Native PDF search failed: {}",
                    String::from_utf8_lossy(&output.stderr).trim()
                ));
            }
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        }
    })?;
    Ok(find_matches(&text, &query))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_page_boundaries_and_occurrence_numbers() {
        let text = normalize_pages("A  robot\narm   robot arm\x0c\x0cROBOT ARM");
        assert_eq!(find_matches(&text, "robot arm"), [2, 0, 1]);
        assert_eq!(find_matches(&text, "arm robot"), [1, 0, 0]);
    }

    #[test]
    fn shares_extraction_retries_errors_and_evicts_old_documents() {
        let texts = DocumentTexts::default();
        assert!(texts.load("a", || Err("unavailable".into())).is_err());
        let count = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..6 {
                scope.spawn(|| {
                    let text = texts
                        .load("a", || {
                            count.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                            Ok("First".into())
                        })
                        .unwrap();
                    assert_eq!(&*text, "first");
                });
            }
        });
        assert_eq!(count.into_inner(), 1);
        for n in 0..MAX_ENTRIES {
            texts.load(&n.to_string(), || Ok("other".into())).unwrap();
        }
        assert_eq!(
            &*texts.load("a", || Ok("reloaded".into())).unwrap(),
            "reloaded"
        );
    }
}

use super::{snapshot, Tile};
use lumora_pdf_renderer::linux::{request_bytes, MAX_PNG, UNAVAILABLE, WORKER_FLAG};
use std::{
    env,
    io::{self, Read, Write},
    os::{fd::OwnedFd, unix::net::UnixStream},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};

static MISSING_LIBRARY: AtomicBool = AtomicBool::new(false);
// Match the two concurrent image jobs in PdfResourceCache. Reuse the
// first idle slot so sequential reading only starts one helper.
static SLOTS: [Mutex<Option<Worker>>; 2] = [const { Mutex::new(None) }; 2];

struct Worker {
    id: String,
    process: Child,
    stream: UnixStream,
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

impl Worker {
    fn start(id: &str, file: &std::fs::File, first_page_width: Option<u32>) -> io::Result<Self> {
        let (stream, peer) = UnixStream::pair()?;
        stream.set_read_timeout(Some(Duration::from_secs(10)))?;
        stream.set_write_timeout(Some(Duration::from_secs(2)))?;
        // Use only the companion beside our executable. Development builds
        // and older installations can still run the identical embedded worker.
        let desktop = env::current_exe()?;
        let spawn = |path: &std::path::Path| -> io::Result<Child> {
            Command::new(path)
                .arg(WORKER_FLAG)
                .args(first_page_width.map(|w| w.to_string()))
                .stdin(file.try_clone()?)
                .stdout(Stdio::from(OwnedFd::from(peer.try_clone()?)))
                .spawn()
        };
        let process =
            spawn(&desktop.with_file_name("lumora-pdf-worker")).or_else(|_| spawn(&desktop))?;
        Ok(Self {
            id: id.to_owned(),
            process,
            stream,
        })
    }

    fn request(
        &mut self,
        number: u32,
        pixels: u32,
        tile: Option<Tile>,
    ) -> io::Result<Option<Vec<u8>>> {
        let request = request_bytes(number, pixels, tile);
        self.stream.write_all(request.as_flattened())?;
        let mut header = [0; 4];
        self.stream.read_exact(&mut header)?;
        let size = u32::from_le_bytes(header);
        if size == UNAVAILABLE {
            MISSING_LIBRARY.store(true, Ordering::Relaxed);
            return Ok(None);
        }
        if size == 0 || size as usize > MAX_PNG {
            return Ok(None);
        }
        let mut bytes = vec![0; size as usize];
        self.stream.read_exact(&mut bytes)?;
        Ok(bytes.starts_with(b"\x89PNG\r\n\x1a\n").then_some(bytes))
    }
}

// Start loading the helper while pdfinfo reads the page tree and the UI
// lays out the document. Never wait on a renderer serving another reader.
pub(super) fn prepare(id: &str, file: &std::fs::File, first_page_width: Option<u32>) {
    // The unit test runner does not implement the worker entry point.
    if cfg!(test) || MISSING_LIBRARY.load(Ordering::Relaxed) {
        return;
    }
    if let Ok(mut slot) = SLOTS[0].try_lock() {
        if slot.is_none() {
            *slot = Worker::start(id, file, first_page_width).ok();
        }
    }
}

pub(super) fn render(
    id: &str,
    number: u32,
    pixels: u32,
    tile: Option<Tile>,
    file: &std::fs::File,
) -> Result<Option<Vec<u8>>, String> {
    if MISSING_LIBRARY.load(Ordering::Relaxed) {
        return Ok(None);
    }
    let mut slot = match SLOTS.iter().find_map(|slot| slot.try_lock().ok()) {
        Some(slot) => slot,
        None => SLOTS[0].lock().map_err(|e| e.to_string())?,
    };
    // A pending request may have waited behind a final close. Never
    // resurrect a released snapshot. close() drops its map lock first.
    snapshot::get(id)?;
    if slot.as_ref().is_none_or(|worker| worker.id != id) {
        slot.take();
        *slot = Worker::start(id, file, None).ok();
    }
    let result = slot
        .as_mut()
        .and_then(|worker| worker.request(number, pixels, tile).ok().flatten());
    // A failed or timed-out child must not serve a later request with
    // leftover bytes. The caller can still use pdftocairo for this page.
    if result.is_none() {
        slot.take();
    }
    Ok(result)
}

pub(super) fn release(id: &str) {
    for slot in &SLOTS {
        if let Ok(mut slot) = slot.lock() {
            if slot.as_ref().is_some_and(|worker| worker.id == id) {
                slot.take();
            }
        }
    }
}

// Requests hold a slot until the PNG is complete. Leave busy slots alone.
pub(super) fn trim_idle() {
    for slot in &SLOTS {
        if let Ok(mut slot) = slot.try_lock() {
            slot.take();
        }
    }
}

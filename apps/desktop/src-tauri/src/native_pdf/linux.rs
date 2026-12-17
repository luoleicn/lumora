//! Linux keeps the Poppler CLI for text and as the compatible image fallback.
//! A worker owns one immutable snapshot. Never share a Poppler object between
//! requests running concurrently or load untrusted page content into CEF.
mod snapshot;
mod worker;

use super::NativePdfPageInfo;
use lumora_pdf_renderer::linux::{page_rows, scaled_rows};
pub(crate) use lumora_pdf_renderer::linux::{run_worker_if_requested, Tile};
pub(super) use snapshot::{attach_file, close, document_pages, open_path, open_upload, page_links};

#[derive(Debug, PartialEq)]
struct Page {
    width: f64,
    height: f64,
    compatible: bool,
}

// Keep the monitor alive for the lifetime of the desktop event loop. The
// OS signal is advisory and can repeat. Never wait for a worker on GTK.
pub(crate) fn watch_memory(app: &tauri::App) -> gio::MemoryMonitor {
    use gio::prelude::MemoryMonitorExt;
    use tauri::Manager;

    let handle = app.handle().clone();
    let monitor = gio::MemoryMonitor::dup_default();
    monitor.connect_low_memory_warning(move |_, _| {
        if let Some(view) = handle.get_webview_window("main") {
            let _ = view.eval("window.dispatchEvent(new Event('lumora-pdf-low-memory'))");
        }
        tauri::async_runtime::spawn_blocking(|| {
            snapshot::trim_recent();
            super::find::trim_search();
            worker::trim_idle();
        });
    });
    monitor
}

pub(super) fn render_tile(
    id: &str,
    number: u32,
    pixels: u32,
    tile: Tile,
) -> Result<Vec<u8>, String> {
    let document = snapshot::get(id)?;
    let page = document.page(number)?;
    let rows = scaled_rows(page.width, page.height, pixels).ok_or("Invalid PDF tile scale.")?;
    if !page.compatible || !tile.fits(pixels, rows) {
        return Err("PDF page requires whole-page rendering.".into());
    }
    worker::render(id, number, pixels, Some(tile), &document.file)?
        .ok_or_else(|| "Native PDF tiles unavailable.".into())
}

pub(super) fn render(id: &str, number: u32, pixels: u32) -> Result<Option<Vec<u8>>, String> {
    let document = snapshot::get(id)?;
    let page = document.page(number)?;
    page_rows(page.width, page.height, pixels)
        .ok_or("Native PDF page exceeds the image budget.")?;
    if !page.compatible {
        return Ok(None);
    }
    worker::render(id, number, pixels, None, &document.file)
}

fn parse_box<'a>(mut fields: impl Iterator<Item = &'a str>) -> Option<[f64; 4]> {
    let mut rect = [0.; 4];
    for coordinate in &mut rect {
        *coordinate = fields
            .next()?
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())?;
    }
    (rect[2] > rect[0] && rect[3] > rect[1]).then_some(rect)
}

// pdfinfo "size" is the unrotated CropBox. The existing command renderer,
// pdftotext coordinates and link normalization use the MediaBox instead.
// Keep that coordinate system even on pages with a non-zero crop origin.
fn page_geometry(metadata: &str, pages: &mut [NativePdfPageInfo]) -> Vec<Page> {
    #[derive(Default, Clone)]
    struct Boxes {
        media: Option<[f64; 4]>,
        crop: Option<[f64; 4]>,
        rotated: bool,
    }
    let mut boxes = vec![Boxes::default(); pages.len()];
    for line in metadata.lines().filter(|s| s.starts_with("Page ")) {
        let mut fields = line.split_ascii_whitespace().skip(1);
        let Some(index) = fields
            .next()
            .and_then(|v| v.parse::<usize>().ok())
            .and_then(|n| n.checked_sub(1))
        else {
            continue;
        };
        let Some(page) = boxes.get_mut(index) else {
            continue;
        };
        match fields.next() {
            Some("rot:") => page.rotated = matches!(fields.next(), Some("90" | "270")),
            Some("MediaBox:") => page.media = parse_box(fields),
            Some("CropBox:") => page.crop = parse_box(fields),
            _ => {}
        }
    }
    pages
        .iter_mut()
        .zip(boxes)
        .map(|(page, bounds)| {
            let compatible = bounds.media.is_some() && bounds.media == bounds.crop;
            if !compatible {
                if let Some([x0, y0, x1, y1]) = bounds.media {
                    page.width = x1 - x0;
                    page.height = y1 - y0;
                }
            }
            if bounds.rotated {
                std::mem::swap(&mut page.width, &mut page.height);
            }
            Page {
                width: page.width,
                height: page.height,
                compatible,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_pdf::parse_pages;

    #[test]
    fn preserves_media_coordinates_and_only_falls_back_on_incompatible_pages() {
        let metadata = "Pages: 3
Page    1 size: 600 x 800 pts
Page    1 rot: 90
Page    2 size: 600 x 800 pts
Page    2 rot: 270
Page    3 size: 500 x 500 pts
Page    1 MediaBox: 0 0 600 800
Page    1 CropBox: 0 0 600 800
Page    2 MediaBox: 0 0 640 840
Page    2 CropBox: 10 10 610 810
Page    3 MediaBox: 0 0 500 500
Page    3 CropBox: 0 0 NaN 500";
        let mut pages = parse_pages(metadata).unwrap();
        let plan = page_geometry(metadata, &mut pages);
        assert!(plan[0].compatible);
        assert_eq!((pages[0].width, pages[0].height), (800., 600.));
        assert!(!plan[1].compatible);
        assert_eq!((pages[1].width, pages[1].height), (840., 640.));
        assert!(!plan[2].compatible);
    }
}

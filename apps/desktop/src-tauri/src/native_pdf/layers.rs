//! Geometry crosses IPC, pixels stay in the macOS process.
use serde::Deserialize;
use std::ffi::{c_char, c_void, CString};
use std::ptr::NonNull;

#[derive(Clone, Copy, Deserialize)]
#[repr(C)]
pub(crate) struct BoxRect {
    left: f64,
    top: f64,
    width: f64,
    height: f64,
}

impl BoxRect {
    fn valid(self) -> bool {
        self.left.abs() < 1e8
            && self.top.abs() < 1e8
            && self.width > 0.0
            && self.height > 0.0
            && self.width < 1e6
            && self.height < 1e6
    }
}

#[derive(Deserialize)]
#[repr(C)]
pub(crate) struct PageFrame {
    rect: BoxRect,
    number: u32,
    pixels: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Layout {
    owner: u64,
    revision: u64,
    inner_width: f64,
    inner_height: f64,
    clip: BoxRect,
    pages: Vec<PageFrame>,
    detach: bool,
}

extern "C" {
    fn lumora_pdfkit_watch_pressure(web: *const c_void, trim_search: extern "C" fn());
    fn lumora_pdfkit_layout(
        web: *const c_void,
        owner: u64,
        revision: u64,
        width: f64,
        height: f64,
        clip: BoxRect,
        pages: *const PageFrame,
        length: usize,
        detach: bool,
    ) -> i64;
    fn lumora_pdfkit_scroll(
        web: *const c_void,
        owner: u64,
        base: u64,
        sequence: u64,
        dx: f64,
        dy: f64,
    ) -> i32;
    fn lumora_pdfkit_surface(key: *const c_char, number: u32, pixels: u32) -> *mut c_void;
    fn lumora_pdfkit_present(
        web: *const c_void,
        owner: u64,
        number: u32,
        image: *const c_void,
    ) -> bool;
    fn CFRelease(image: *const c_void);
}

pub(crate) fn watch_pressure(app: &tauri::App) {
    use tauri::Manager;
    if let Some(webview) = app.get_webview_window("main") {
        let _ = webview.with_webview(|platform| {
            if let Some(wry) = platform.downcast_ref::<tauri_runtime_wry::Webview>() {
                // SAFETY: the observer is bound to the main view's lifetime.
                // trim_search is a static callback that only clears a locked cache.
                unsafe { lumora_pdfkit_watch_pressure(wry.inner(), super::find::trim_search) };
            }
        });
    }
}

struct Image(NonNull<c_void>);
// SAFETY: PDFKit returns an immutable IOSurface with no active locks.
// No AppKit object, document or drawing context crosses threads.
unsafe impl Send for Image {}
impl Drop for Image {
    fn drop(&mut self) {
        // SAFETY: release our single Create-rule reference, also on cancellation.
        unsafe { CFRelease(self.0.as_ptr()) };
    }
}

async fn on_main<T: Send + 'static>(
    webview: tauri::Webview,
    apply: impl FnOnce(*const c_void) -> T + Send + 'static,
) -> Result<T, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    webview
        .with_webview(move |view| {
            if let Some(wry) = view.downcast_ref::<tauri_runtime_wry::Webview>() {
                let _ = send.send(apply(wry.inner()));
            }
        })
        .map_err(|e| e.to_string())?;
    receive.await.map_err(|_| "PDFKit view unavailable".into())
}

#[tauri::command]
pub(crate) async fn pdfkit_layout(webview: tauri::Webview, frame: Layout) -> Result<i64, String> {
    if frame.pages.len() > 32
        || (!frame.detach
            && (!frame.clip.valid()
                || !(1.0..=100000.0).contains(&frame.inner_width)
                || !(1.0..=100000.0).contains(&frame.inner_height)
                || frame
                    .pages
                    .iter()
                    .any(|p| !p.rect.valid() || !valid_page(p.number, p.pixels))))
    {
        return Err("Invalid PDFKit layout".into());
    }
    if frame.revision == 1 && !frame.detach {
        // The window stays opaque. Only the reader viewport in the DOM is
        // transparent, exposing the sibling view underneath it.
        webview
            .set_background_color(Some(tauri::webview::Color(0, 0, 0, 0)))
            .map_err(|e| e.to_string())?;
    }
    on_main(webview, move |web| {
        // SAFETY: the webview pointer and the repr(C) frame array are
        // borrowed only for the duration of this main-thread callback.
        unsafe {
            lumora_pdfkit_layout(
                web,
                frame.owner,
                frame.revision,
                frame.inner_width,
                frame.inner_height,
                frame.clip,
                frame.pages.as_ptr(),
                frame.pages.len(),
                frame.detach,
            )
        }
    })
    .await
}

#[tauri::command]
pub(crate) async fn pdfkit_scroll(
    webview: tauri::Webview,
    owner: u64,
    base: u64,
    sequence: u64,
    dx: f64,
    dy: f64,
) -> Result<i32, String> {
    if !dx.is_finite() || !dy.is_finite() || dx.abs() > 1e8 || dy.abs() > 1e8 {
        return Err("Invalid PDFKit scroll position".into());
    }
    on_main(webview, move |web| {
        // SAFETY: the view is borrowed only for the main-thread callback.
        unsafe { lumora_pdfkit_scroll(web, owner, base, sequence, dx, dy) }
    })
    .await
}

fn valid_page(number: u32, pixels: u32) -> bool {
    super::validate_page_number(number).is_ok() && (256..=8192).contains(&pixels)
}

fn draw(id: &str, number: u32, pixels: u32) -> Result<Image, String> {
    if !valid_page(number, pixels) || id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid PDFKit surface request".into());
    }
    let key = CString::new(id).map_err(|e| e.to_string())?;
    // SAFETY: key remains valid for the synchronous call. A successful
    // render returns one retained IOSurface, owned by Image from here on.
    NonNull::new(unsafe { lumora_pdfkit_surface(key.as_ptr(), number, pixels) })
        .map(Image)
        .ok_or_else(|| "PDFKit surface creation failed".into())
}

#[tauri::command]
pub(crate) async fn pdfkit_paint(
    webview: tauri::Webview,
    session_id: String,
    owner: u64,
    number: u32,
    pixels: u32,
) -> Result<bool, String> {
    let image = tauri::async_runtime::spawn_blocking(move || draw(&session_id, number, pixels))
        .await
        .map_err(|e| e.to_string())??;
    on_main(webview, move |web| {
        // SAFETY: Core Animation retains the image before this closure drops it.
        let installed = unsafe { lumora_pdfkit_present(web, owner, number, image.0.as_ptr()) };
        drop(image);
        installed
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn content_origin_accounts_for_the_title_bar_without_stretching_pages() {
        extern "C" {
            fn lumora_pdfkit_clip_origin(
                frame: f64,
                inner: f64,
                scale: f64,
                clip: BoxRect,
                flipped: bool,
            ) -> f64;
        }
        let clip = BoxRect {
            left: 200.,
            top: 80.,
            width: 600.,
            height: 610.,
        };
        // SAFETY: pure coordinate transform, BoxRect is repr(C).
        unsafe {
            assert_eq!(lumora_pdfkit_clip_origin(732., 700., 1., clip, false), 10.);
            assert_eq!(lumora_pdfkit_clip_origin(732., 700., 1., clip, true), 112.);
            assert_eq!(lumora_pdfkit_clip_origin(700., 700., 1., clip, true), 80.);
        }
    }

    #[test]
    fn rejects_nonfinite_and_out_of_range_layouts() {
        let good = BoxRect {
            left: -10.,
            top: 8.,
            width: 1024.,
            height: 500.,
        };
        assert!(good.valid());
        assert!(!BoxRect {
            width: f64::INFINITY,
            ..good
        }
        .valid());
        assert!(!BoxRect {
            top: f64::NAN,
            ..good
        }
        .valid());
        assert!(!valid_page(0, 512));
        assert!(!valid_page(3, 20_000));
    }
}

// Verify the real IOSurface bytes against the PNG at the same crop/rotation,
// independent of WebKit, the display profile, or a running window server.
#[cfg(test)]
pub(super) fn assert_surface_pixels(id: &str, number: u32, width: u32, rgba: &[u8]) {
    extern "C" {
        fn IOSurfaceLock(s: *const c_void, flags: u32, seed: *mut u32) -> i32;
        fn IOSurfaceUnlock(s: *const c_void, flags: u32, seed: *mut u32) -> i32;
        fn IOSurfaceGetBaseAddress(s: *const c_void) -> *const u8;
        fn IOSurfaceGetBytesPerRow(s: *const c_void) -> usize;
        fn IOSurfaceGetHeight(s: *const c_void) -> usize;
        fn IOSurfaceGetWidth(s: *const c_void) -> usize;
    }
    let image = draw(id, number, width).unwrap();
    let surface = image.0.as_ptr();
    // SAFETY: all reads are from the returned surface while it is locked.
    unsafe {
        let height = IOSurfaceGetHeight(surface);
        let stride = IOSurfaceGetBytesPerRow(surface);
        assert_eq!(IOSurfaceGetWidth(surface), width as usize);
        assert_eq!(rgba.len(), width as usize * 4 * height);
        assert!(stride >= width as usize * 4);
        assert_eq!(IOSurfaceLock(surface, 1, std::ptr::null_mut()), 0);
        let data = std::slice::from_raw_parts(IOSurfaceGetBaseAddress(surface), stride * height);
        let matches = data
            .chunks_exact(stride)
            .zip(rgba.chunks_exact(width as usize * 4))
            .all(|(row, expected)| {
                row.chunks_exact(4)
                    .zip(expected.chunks_exact(4))
                    .all(|(b, r)| [b[2], b[1], b[0], b[3]] == r)
            });
        assert_eq!(IOSurfaceUnlock(surface, 1, std::ptr::null_mut()), 0);
        assert!(matches, "PDFKit surface differs from PNG");
    }
}

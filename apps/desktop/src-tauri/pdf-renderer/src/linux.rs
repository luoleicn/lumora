//! Shared by the lightweight Linux executable and its embedded fallback.
mod poppler;

use poppler::Poppler;
use std::{
    env,
    io::{self, Read, Write},
    os::{fd::AsFd, unix::net::UnixStream},
};

pub const WORKER_FLAG: &str = "--lumora-pdf-worker";
pub const MAX_PNG: usize = 144 * 1024 * 1024;
pub const UNAVAILABLE: u32 = u32::MAX;
// Each Poppler tool reopens its inherited descriptor with an independent
// seek position. This works after the original file is moved or replaced.
pub const INPUT: &str = "/proc/self/fd/0";

// The reader budgets 16 MP at 2x. Allow headroom for extreme zoom, but
// bound the bitmap (128 MiB) and Cairo dimensions before either renderer.
pub fn scaled_rows(width: f64, height: f64, pixels: u32) -> Option<u32> {
    if !width.is_finite() || width <= 0. || !(256..=8192).contains(&pixels) {
        return None;
    }
    let rows = (height * f64::from(pixels) / width).ceil();
    (1.0..=32767.0).contains(&rows).then_some(rows as u32)
}

pub fn page_rows(width: f64, height: f64, pixels: u32) -> Option<u32> {
    scaled_rows(width, height, pixels).filter(|rows| rows * pixels <= 32 * 1024 * 1024)
}

/// Half-open coordinates in the scaled page, before any viewport transform.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize)]
pub struct Tile {
    x: u32,
    y: u32,
    width: u32,
    height: u32,
}

impl Tile {
    pub fn fits(self, pixels: u32, rows: u32) -> bool {
        // Allow wide viewports while keeping the same 16 MiB bitmap limit.
        (1..=4096).contains(&self.width)
            && (1..=4096).contains(&self.height)
            && self.width * self.height <= 2048 * 2048
            && self.x.checked_add(self.width).is_some_and(|x| x <= pixels)
            // pdfinfo rounds points, while Cairo uses the exact page size.
            && self.y < rows
            && self.y.checked_add(self.height).is_some_and(|y| y <= rows + 1)
    }
}

pub fn request_bytes(number: u32, pixels: u32, tile: Option<Tile>) -> [[u8; 4]; 6] {
    let Tile {
        x,
        y,
        width,
        height,
    } = tile.unwrap_or_default();
    [number, pixels, x, y, width, height].map(u32::to_le_bytes)
}

pub fn run_worker_if_requested() -> bool {
    let mut args = env::args_os().skip(1);
    if args.next().as_deref() != Some(WORKER_FLAG.as_ref()) {
        return false;
    }
    // stdin is the read-only PDF. stdout is the private duplex socket.
    if let Ok(fd) = io::stdout().as_fd().try_clone_to_owned() {
        let mut stream = UnixStream::from(fd);
        let first_page_width = args
            .next()
            .and_then(|s| s.to_str()?.parse::<u32>().ok())
            .filter(|w| (256..=2560).contains(w));
        let _ = serve(&mut stream, first_page_width);
    }
    true
}

// Six little-endian u32s followed by a length-prefixed PNG response.
// A zero rectangle selects the original bounded full-page path.
fn serve(stream: &mut UnixStream, first_page_width: Option<u32>) -> io::Result<()> {
    let poppler = Poppler::load().ok();
    let document = poppler
        .as_ref()
        .and_then(|api| api.document(INPUT.as_ref()));
    // Overlap a likely first page with metadata parsing and React layout.
    // No data is sent until the exact page/width is requested. A resize,
    // different target, or cancelled open must never leave a stale reply.
    let mut prepared = first_page_width.and_then(|width| {
        let image = document.as_ref()?.render(1, width, None, true)?;
        Some((width, image))
    });
    if prepared.is_some() && idle(stream) {
        prepared.take();
        trim();
    }
    let mut request = [[0; 4]; 6];
    while stream.read_exact(request.as_flattened_mut()).is_ok() {
        let [number, pixels, x, y, width, height] = request.map(u32::from_le_bytes);
        let region = Tile {
            x,
            y,
            width,
            height,
        };
        let tile = (region != Tile::default()).then_some(region);
        let png = prepared
            .take()
            .filter(|(width, _)| number == 1 && *width == pixels && tile.is_none())
            .map(|(_, image)| image)
            .or_else(|| {
                document
                    .as_ref()
                    .filter(|_| (1..=100_000).contains(&number))
                    .and_then(|doc| doc.render(number, pixels, tile, false))
            })
            .filter(|bytes| bytes.len() <= MAX_PNG)
            .unwrap_or_default();
        let len = if poppler.is_none() {
            UNAVAILABLE
        } else {
            png.len() as u32
        };
        stream.write_all(&len.to_le_bytes())?;
        stream.write_all(&png)?;
        stream.flush()?;
        drop(png);
        #[cfg(target_env = "gnu")]
        if idle(stream) {
            trim();
        }
    }
    Ok(())
}

// glibc can keep an entire retired canvas in its heap after a zoom. Reuse
// those pages during a burst, then return free memory once, not on a timer
// that wakes a dormant worker. poll does not consume a partial request.
fn idle(stream: &UnixStream) -> bool {
    use std::os::fd::AsRawFd;
    let mut fd = libc::pollfd {
        fd: stream.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: poll borrows a single live socket and a writable pollfd.
    unsafe { libc::poll(&mut fd, 1, 4000) == 0 }
}

fn trim() {
    // SAFETY: this only asks glibc to return already-free heap pages in
    // this isolated worker. There is no change to the browser allocator.
    #[cfg(target_env = "gnu")]
    unsafe {
        libc::malloc_trim(0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tile_limits_apply_even_when_the_full_page_exceeds_the_allocation_budget() {
        let tile = Tile {
            x: 7680,
            y: 10240,
            width: 512,
            height: 1229,
        };
        assert!(tile.fits(8192, 11469));
        assert!(!Tile {
            x: u32::MAX,
            ..tile
        }
        .fits(8192, 11469));
        assert!(!Tile { height: 0, ..tile }.fits(8192, 11469));
        assert!(!Tile {
            height: 1231,
            ..tile
        }
        .fits(8192, 11469));
        let wide = Tile {
            x: 0,
            y: 0,
            width: 2560,
            height: 1600,
        };
        assert!(wide.fits(3200, 4480));
        assert!(!Tile {
            height: 1640,
            ..wide
        }
        .fits(3200, 4480));
        assert!(!Tile {
            x: 0,
            width: 4097,
            height: 500,
            ..tile
        }
        .fits(8192, 11469));
    }

    #[test]
    fn bounds_allocation_and_rounds_up_fractional_page_heights() {
        assert_eq!(page_rows(600., 840., 1600), Some(2240));
        assert_eq!(page_rows(640., 840., 600), Some(788));
        assert_eq!(page_rows(600., 840., 8192), None);
        assert_eq!(page_rows(1., 200., 256), None);
        assert_eq!(page_rows(0., 1., 600), None);
        assert_eq!(page_rows(100., f64::INFINITY, 600), None);
    }
}

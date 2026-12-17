//! CEF #3002 / tauri-apps/tauri #16189. Chromium 154 attaches its own
//! MessagePumpGlib work source even with Tauri driving the external pump.
//! The unused source never enters Run(), so it asks for a zero timeout on
//! every poll. Remove this workaround when upgrading to Chromium with CL 8829952.

pub(crate) mod focus;

use glib::{ffi, translate::from_glib, ControlFlow, MainContext, Priority, Source};
use std::{ffi::CStr, os::unix::fs::FileTypeExt};

pub(crate) struct Startup {
    context: MainContext,
    start: u32,
}

impl Startup {
    pub(crate) fn begin() -> Self {
        let context = MainContext::default();
        let start = marker(&context);
        Self { context, start }
    }

    pub(crate) fn finish(self, app: &tauri::App) {
        // Only inspect the pinned Chromium generation, on the browser thread,
        // between CEF initialization and entering the GTK event loop.
        if !app.webview_version().is_ok_and(|v| v == "154.0.8037.98") {
            return;
        }
        if !self.detach_unique(is_stalled_chromium_source) {
            eprintln!("Lumora: no unique idle Chromium work source, leaving GLib unchanged");
        }
    }

    fn detach_unique(self, matches: impl Fn(&Source) -> bool) -> bool {
        let Ok(_owner) = self.context.acquire() else {
            return false;
        };
        let end = marker(&self.context);
        let mut candidates = (self.start..end)
            .skip(1)
            .filter_map(|id| {
                // SAFETY: Both bounds are nonzero source IDs. Lookup takes a
                // reference and skips startup sources that have already gone away.
                self.context.find_source_by_id(&unsafe { from_glib(id) })
            })
            .filter(matches);
        let Some(source) = candidates.next() else {
            return false;
        };
        if candidates.next().is_some() {
            return false;
        }
        // GLib detaches it from the context. Chromium keeps its reference.
        source.destroy();
        true
    }
}

// Bound inspection to the sources created during initialization. The marker
// is detached synchronously, without running its callback or a nested loop.
fn marker(context: &MainContext) -> u32 {
    let source = glib::source::idle_source_new(None, Priority::LOW, || ControlFlow::Break);
    let id = source.attach(Some(context));
    source.destroy();
    id.as_raw()
}

fn is_stalled_chromium_source(source: &Source) -> bool {
    if source.priority() != ffi::G_PRIORITY_DEFAULT_IDLE || !source.can_recurse() {
        return false;
    }

    // SAFETY: the caller owns the main context and holds a strong source
    // reference. Only inspect the GLib GSource prefix and GLib's own poll
    // list, never Chromium's C++ objects. The CEF source and its poll record
    // are created and released on this thread.
    unsafe {
        let raw = source.as_ptr();
        let Some(prepare) = (*raw).source_funcs.as_ref().and_then(|f| f.prepare) else {
            return false;
        };
        // Tauri's live pump has the same priority and a pipe of its own.
        if !belongs_to_cef(prepare as *const libc::c_void) {
            return false;
        }
        let Some(node) = (*raw).poll_fds.as_ref() else {
            return false;
        };
        let Some(poll) = node.data.cast::<ffi::GPollFD>().as_ref() else {
            return false;
        };
        if !node.next.is_null()
            || poll.events != ffi::G_IO_IN as u16
            || !std::fs::metadata(format!("/proc/self/fd/{}", poll.fd))
                .is_ok_and(|m| m.file_type().is_fifo())
        {
            return false;
        }

        // Probe only the matching CEF pipe. A ready source or one allowing
        // GLib to block (including the upstream fix) must stay attached.
        let mut timeout = -1;
        prepare(raw, &mut timeout) == ffi::GFALSE && timeout == 0
    }
}

fn belongs_to_cef(address: *const libc::c_void) -> bool {
    // SAFETY: dladdr initializes info on success. The callback's shared
    // object remains loaded throughout CEF startup.
    unsafe {
        let mut info = std::mem::MaybeUninit::uninit();
        if libc::dladdr(address, info.as_mut_ptr()) == 0 {
            return false;
        }
        let path = info.assume_init().dli_fname;
        if path.is_null() {
            return false;
        }
        let path = CStr::from_ptr(path).to_bytes();
        path == b"libcef.so" || path.ends_with(b"/libcef.so")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attach_idle(context: &MainContext) -> Source {
        let source =
            glib::source::idle_source_new(None, Priority::DEFAULT_IDLE, || ControlFlow::Break);
        source.attach(Some(context));
        source
    }

    #[test]
    fn only_detaches_a_unique_match_from_the_startup_window() {
        let context = MainContext::new();
        let before = attach_idle(&context);
        let startup = Startup {
            context: context.clone(),
            start: marker(&context),
        };
        attach_idle(&context).destroy();
        let target = attach_idle(&context);
        assert!(startup.detach_unique(|_| true));
        assert!(target.is_destroyed());
        assert!(!before.is_destroyed());
        assert!(context.iteration(false));
        assert!(before.is_destroyed());
    }

    #[test]
    fn ambiguous_sources_are_left_attached() {
        let context = MainContext::new();
        let startup = Startup {
            context: context.clone(),
            start: marker(&context),
        };
        let first = attach_idle(&context);
        let second = attach_idle(&context);
        assert!(!startup.detach_unique(|_| true));
        assert!(!first.is_destroyed());
        assert!(!second.is_destroyed());
    }

    #[test]
    fn preserves_another_recursive_pump_with_a_wakeup_pipe() {
        use std::os::fd::AsRawFd;
        let context = MainContext::new();
        let startup = Startup {
            context: context.clone(),
            start: marker(&context),
        };
        let (reader, _writer) = std::io::pipe().unwrap();
        let mut poll = ffi::GPollFD {
            fd: reader.as_raw_fd(),
            events: ffi::G_IO_IN as u16,
            revents: 0,
        };
        let source = attach_idle(&context);
        // SAFETY: this private context has no other users and poll remains
        // valid until the source has dispatched and detached.
        unsafe {
            ffi::g_source_set_can_recurse(source.as_ptr(), ffi::GTRUE);
            ffi::g_source_add_poll(source.as_ptr(), &mut poll);
        }
        assert!(!startup.detach_unique(is_stalled_chromium_source));
        assert!(context.iteration(false));
        assert!(source.is_destroyed());
    }
}

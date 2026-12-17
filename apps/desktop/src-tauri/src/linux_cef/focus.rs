//! Mutter can send WM_TAKE_FOCUS on every click under XWayland. GTK
//! normally answers with its hidden input window, taking the keyboard away
//! from CEF just after Chromium has focused the clicked DOM element.

use gdk4_x11::{x11::xlib, x11_get_xatom_by_name_for_display as atom, X11Display, X11Surface};
use glib::Propagation;
use gtk4::prelude::*;
use std::cell::Cell;
use tauri::Manager;
use tauri_runtime_cef::cef::{Browser, ImplBrowser, ImplBrowserHost};

pub(crate) fn install(app: &tauri::App) {
    let Some(view) = app.get_webview_window("main") else {
        return;
    };
    let main = view.clone();
    let _ = view.with_webview(move |platform| {
        let Some(cef) = platform.downcast_ref::<tauri_runtime_cef::Webview>() else {
            return;
        };
        if let Ok(window) = main.gtk_window() {
            route_focus(&window, cef.browser());
        }
    });
}

struct FocusRequest {
    parent: xlib::Window,
    protocols: xlib::Atom,
    take_focus: xlib::Atom,
}

impl FocusRequest {
    fn timestamp(&self, message: &xlib::XClientMessageEvent) -> Option<xlib::Time> {
        if message.window != self.parent
            || message.message_type != self.protocols
            || message.format != 32
            || message.data.get_long(0) as xlib::Atom != self.take_focus
        {
            return None;
        }
        // Pass the WM timestamp through so X11 can reject stale requests.
        // CurrentTime would allow a delayed message to steal focus back.
        let time = message.data.get_long(1) as u32 as xlib::Time;
        (time != xlib::CurrentTime).then_some(time)
    }
}

fn route_focus(window: &gtk4::ApplicationWindow, browser: Browser) {
    let Some(surface) = window
        .surface()
        .and_then(|s| s.downcast::<X11Surface>().ok())
    else {
        return;
    };
    let Ok(display) = surface.display().downcast::<X11Display>() else {
        return;
    };
    let Ok(x) = xlib::Xlib::open() else { return };
    let request = FocusRequest {
        parent: surface.xid(),
        protocols: atom(&display, "WM_PROTOCOLS"),
        take_focus: atom(&display, "WM_TAKE_FOCUS"),
    };
    let weak = window.downgrade();
    // SAFETY: GDK supplies a borrowed XEvent on the GTK/CEF UI thread.
    // Its tag determines the active union member. Both the event and the
    // display's Xlib connection are used only within the signal callback.
    let handler = unsafe {
        display.connect_xevent(move |display, event| {
            let Some(event) = event.as_ref() else {
                return Propagation::Proceed;
            };
            if event.get_type() != xlib::ClientMessage {
                return Propagation::Proceed;
            }
            let Some(time) = request.timestamp(&event.client_message) else {
                return Propagation::Proceed;
            };
            if !weak
                .upgrade()
                .is_some_and(|w| w.is_mapped() && w.is_sensitive())
                || browser.is_valid() == 0
            {
                return Propagation::Proceed;
            }
            let Some(host) = browser.host() else {
                return Propagation::Proceed;
            };
            let child = host.window_handle() as xlib::Window;
            if child == 0 || child == request.parent {
                return Propagation::Proceed;
            }

            // Only consume this request if the embedded window accepted it.
            // A hidden or closing child can race with the focus request.
            display.error_trap_push();
            (x.XSetInputFocus)(display.xdisplay(), child, xlib::RevertToParent, time);
            if display.error_trap_pop() == 0 {
                Propagation::Stop
            } else {
                Propagation::Proceed
            }
        })
    };
    // The display outlives the GTK surface and its XID can be reused.
    let handler = Cell::new(Some(handler));
    window.connect_unrealize(move |_| {
        if let Some(id) = handler.take() {
            display.disconnect(id);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const REQUEST: FocusRequest = FocusRequest {
        parent: 11,
        protocols: 23,
        take_focus: 31,
    };

    fn message() -> xlib::XClientMessageEvent {
        xlib::XClientMessageEvent {
            type_: xlib::ClientMessage,
            serial: 0,
            send_event: 1,
            display: std::ptr::null_mut(),
            window: REQUEST.parent,
            message_type: REQUEST.protocols,
            format: 32,
            data: [REQUEST.take_focus, 1234, 0, 0, 0].into(),
        }
    }

    #[test]
    fn preserves_x11_time_and_rejects_untimed_requests() {
        let mut msg = message();
        assert_eq!(REQUEST.timestamp(&msg), Some(1234));
        msg.data.set_long(1, -2);
        assert_eq!(REQUEST.timestamp(&msg), Some(0xffff_fffe));
        msg.data.set_long(1, 0);
        assert_eq!(REQUEST.timestamp(&msg), None);
    }

    #[test]
    fn leaves_other_windows_and_protocols_to_gtk() {
        let msg = message();
        for other in [
            xlib::XClientMessageEvent { window: 12, ..msg },
            xlib::XClientMessageEvent {
                message_type: 24,
                ..msg
            },
            xlib::XClientMessageEvent { format: 8, ..msg },
            xlib::XClientMessageEvent {
                data: [REQUEST.take_focus + 1, 1234, 0, 0, 0].into(),
                ..msg
            },
        ] {
            assert_eq!(REQUEST.timestamp(&other), None);
        }
    }
}

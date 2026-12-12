#[cfg_attr(target_os = "linux", tauri_runtime_cef::cef_entry_point)]
fn main() {
    #[cfg(target_os = "linux")]
    set_linux_window_identity();

    lumora_lib::run()
}

#[cfg(target_os = "linux")]
fn set_linux_window_identity() {
    // GTK 4 derives the X11/XWayland WM_CLASS from GLib's program name.
    // Set it before CEF opens the display so GNOME can match lumora.desktop.
    glib::set_prgname(Some(env!("CARGO_PKG_NAME")));
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn gtk_program_name_matches_desktop_launcher() {
    set_linux_window_identity();
    let class = include_str!("../linux/lumora.desktop")
        .lines()
        .find_map(|line| line.strip_prefix("StartupWMClass="))
        .expect("Linux launcher must declare StartupWMClass");
    assert_eq!(glib::prgname().as_deref(), Some(class));
}

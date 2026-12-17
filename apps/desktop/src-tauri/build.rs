#[cfg(target_os = "linux")]
#[path = "linux/cef_runtime.rs"]
mod cef_runtime;

fn main() {
    tauri_build::build();
    #[cfg(target_os = "macos")]
    {
        let bridge = "src/native_pdf/pdfkit.m";
        println!("cargo:rerun-if-changed={bridge}");
        let layers = "src/native_pdf/layers.m";
        println!("cargo:rerun-if-changed={layers}");
        cc::Build::new()
            .file(layers)
            .file(bridge)
            .flag("-fobjc-arc")
            .flag("-fobjc-exceptions")
            .compile("lumora_pdfkit");
        for framework in ["PDFKit", "Foundation", "CoreGraphics", "QuartzCore", "IOSurface", "AppKit"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    #[cfg(target_os = "linux")]
    configure_development_sandbox();
}

// Chromium prefers an adjacent helper even when CHROME_DEVEL_SANDBOX is set.
// A Cargo build can't install a root-owned helper. Allow developers to point
// the unpackaged build at an existing one, keeping the SDK copy for packaging.
#[cfg(target_os = "linux")]
fn configure_development_sandbox() {
    use std::{
        env, fs,
        os::unix::fs::{symlink, MetadataExt},
        path::PathBuf,
    };

    println!("cargo:rerun-if-env-changed=CHROME_DEVEL_SANDBOX");
    let Some(cef) = env::var_os("DEP_TAURI_RUNTIME_CEF_CEF_DIR") else {
        return;
    };
    let cef = PathBuf::from(cef);
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let profile = cef_runtime::stage(&out, &cef).expect("stage CEF beside the Linux executable");
    let original = cef.join("chrome-sandbox");
    let local = profile.join("chrome-sandbox");
    fs::copy(&original, profile.join("chrome-sandbox.cef"))
        .expect("stage CEF sandbox for packages");

    if local.is_symlink() {
        fs::remove_file(&local).expect("unlink development sandbox");
        fs::copy(&original, &local).expect("restore CEF sandbox");
    }
    if let Some(helper) = env::var_os("CHROME_DEVEL_SANDBOX") {
        let helper = PathBuf::from(helper);
        let info =
            fs::metadata(&helper).expect("CHROME_DEVEL_SANDBOX must point to an installed helper");
        assert!(
            helper.is_absolute()
                && info.is_file()
                && info.uid() == 0
                && info.mode() & 0o4777 == 0o4755,
            "CHROME_DEVEL_SANDBOX must be an absolute path to a root-owned 4755 helper"
        );
        fs::remove_file(&local).expect("replace development sandbox");
        symlink(helper, local).expect("link development sandbox");
    }
}

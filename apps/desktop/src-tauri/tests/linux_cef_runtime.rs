#![cfg(target_os = "linux")]

#[path = "../linux/cef_runtime.rs"]
mod cef_runtime;

use std::{fs, os::unix::fs::MetadataExt};

#[test]
fn older_cargo_already_has_the_runtime_beside_the_executable() {
    let temp = tempfile::tempdir().unwrap();
    let profile = temp.path().join("debug");
    let out = profile.join("build/lumora-abcdef/out");
    fs::create_dir_all(&out).unwrap();
    fs::write(profile.join("libcef.so"), "existing").unwrap();
    assert_eq!(cef_runtime::stage(&out, temp.path()).unwrap(), profile);
    assert_eq!(fs::read(profile.join("libcef.so")).unwrap(), b"existing");
}

#[test]
fn cargo_100_stages_only_cef_files_next_to_the_binary_and_refreshes_stale_copies() {
    let temp = tempfile::tempdir().unwrap();
    let sdk = temp.path().join("sdk");
    let profile = temp.path().join("x86_64-unknown-linux-gnu/release");
    let build = profile.join("build");
    let out = build.join("lumora/abcdef/out");
    fs::create_dir_all(&out).unwrap();
    fs::create_dir_all(sdk.join("locales")).unwrap();
    fs::create_dir_all(build.join("locales")).unwrap();
    fs::write(profile.join("libcef.so"), "stale").unwrap();
    fs::write(build.join("unrelated"), "other").unwrap();
    for name in ["libcef.so", "chrome-sandbox", "locales/en-US.pak"] {
        fs::write(sdk.join(name), "current").unwrap();
        fs::copy(sdk.join(name), build.join(name)).unwrap();
    }
    // A restored build cache may omit some of the staged resources.
    fs::write(sdk.join("icudtl.dat"), "icu").unwrap();
    for _ in 0..2 {
        assert_eq!(cef_runtime::stage(&out, &sdk).unwrap(), profile);
        assert!(!profile.join("unrelated").exists());
        assert_eq!(fs::read(profile.join("icudtl.dat")).unwrap(), b"icu");
        for name in ["libcef.so", "chrome-sandbox", "locales/en-US.pak"] {
            assert_eq!(fs::read(profile.join(name)).unwrap(), b"current");
            let inode = fs::metadata(profile.join(name)).unwrap().ino();
            assert_eq!(inode, fs::metadata(build.join(name)).unwrap().ino());
            assert_ne!(inode, fs::metadata(sdk.join(name)).unwrap().ino());
        }
    }
}

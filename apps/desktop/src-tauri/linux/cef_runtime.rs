use std::{fs, io, os::unix::fs::MetadataExt, path::Path};

// cef-dll-sys 154 copies the SDK files three parents above OUT_DIR.
// Cargo 1.100 changed build/<crate>-<hash>/out to build/<crate>/<hash>/out.
// Both the executable's $ORIGIN and the package builder need the profile root.
pub fn stage<'a>(out: &'a Path, sdk: &Path) -> io::Result<&'a Path> {
    let build = out
        .ancestors()
        .find(|dir| dir.ends_with("build"))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("unexpected OUT_DIR: {}", out.display()),
            )
        })?;
    let profile = build.parent().unwrap();
    if out.ancestors().nth(3) == Some(build) {
        // Only reuse files from Cargo's private copy. The SDK cache must
        // remain independent of any changes to the packaged binaries.
        for dir in ["", "locales"] {
            fs::create_dir_all(profile.join(dir))?;
            for entry in fs::read_dir(sdk.join(dir))? {
                let entry = entry?;
                if !entry.file_type()?.is_file() {
                    continue;
                }
                let name = Path::new(dir).join(entry.file_name());
                let source = build.join(&name);
                let dest = profile.join(&name);
                if let (Ok(from), Ok(to)) = (source.symlink_metadata(), dest.symlink_metadata()) {
                    if from.dev() == to.dev() && from.ino() == to.ino() {
                        continue;
                    }
                }
                if dest.is_file() || dest.is_symlink() {
                    fs::remove_file(&dest)?;
                }
                // Avoid another 1.4 GiB copy of libcef.so. A cache restore
                // may leave only the original SDK, so allow a fresh copy.
                if fs::hard_link(source, &dest).is_err() {
                    fs::copy(entry.path(), &dest)?;
                }
            }
        }
    }
    Ok(profile)
}

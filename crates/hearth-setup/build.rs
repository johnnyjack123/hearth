//! Embeds the programs the installer unpacks. The release workflow builds
//! them first and points `HEARTH_BUNDLE_DIR` at them; without it (any
//! other build) the installer gets empty stand-ins and says so when run.
//! On Windows the installer also gets the Hearth mark as its icon, as the
//! app does (`hearth-app/build.rs`).

#[path = "../hearth-app/src/mark.rs"]
mod mark;
#[path = "../hearth-app/build/windows_icon.rs"]
mod windows_icon;

use std::env;
use std::fs;
use std::path::{Path, PathBuf};

const PROGRAMS: [&str; 4] = [
    "hearth.exe",
    "hearthd.exe",
    "hearth-vmd.exe",
    "hearth-app.exe",
];

fn main() {
    // Windows treats programs with "setup" in their name as installers and
    // asks for admin rights; this one installs per user and must not run
    // elevated, or `hearth setup` would set up the wrong account.
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo::rustc-link-arg-bins=/MANIFEST:EMBED");
        println!("cargo::rustc-link-arg-bins=/MANIFESTUAC:level='asInvoker'");
    }
    println!("cargo::rerun-if-env-changed=HEARTH_BUNDLE_DIR");
    println!("cargo::rerun-if-changed=build.rs");
    println!("cargo::rerun-if-changed=../hearth-app/build/windows_icon.rs");
    println!("cargo::rerun-if-changed=../hearth-app/src/mark.rs");
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        let images: Vec<_> = windows_icon::SIZES
            .iter()
            .map(|&side| (side, mark::rgba(side as usize, mark::BRAND)))
            .collect();
        windows_icon::link(&out, &images);
    }
    let bundle = env::var_os("HEARTH_BUNDLE_DIR").map(PathBuf::from);
    embed(&out, bundle.as_deref());
}

/// Copies the programs from `bundle` into `out`, or writes empty stand-ins.
#[allow(clippy::disallowed_methods)] // fsguard: allow(build script, copies the release's programs into Cargo's OUT_DIR)
fn embed(out: &Path, bundle: Option<&Path>) {
    for name in PROGRAMS {
        let target = out.join(name);
        match bundle {
            Some(dir) => {
                let source = dir.join(name);
                println!("cargo::rerun-if-changed={}", source.display());
                // fsguard: allow(build script, copies the release's programs into Cargo's OUT_DIR)
                fs::copy(&source, &target)
                    .unwrap_or_else(|e| panic!("{} einbetten: {e}", source.display()));
            }
            // fsguard: allow(build script, writes only into Cargo's OUT_DIR)
            None => fs::write(&target, b"").expect("Platzhalter schreiben"),
        }
    }
}

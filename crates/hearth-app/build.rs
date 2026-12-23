//! Gives `hearth-app.exe` the Hearth mark as its icon, so the start menu,
//! the taskbar and the entry in the Windows settings show it (Windows
//! only; the window icon at run time is set in `main.rs`).

#[path = "src/mark.rs"]
mod mark;
#[path = "build/windows_icon.rs"]
mod windows_icon;

use std::env;
use std::path::PathBuf;

fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    println!("cargo::rerun-if-changed=build/windows_icon.rs");
    println!("cargo::rerun-if-changed=src/mark.rs");
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        return;
    }
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    let images: Vec<_> = windows_icon::SIZES
        .iter()
        .map(|&side| (side, mark::rgba(side as usize, mark::BRAND)))
        .collect();
    windows_icon::link(&out, &images);
}

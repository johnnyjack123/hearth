//! The one door to the file system for the app's own code. Everything it
//! opens goes through an fsguard [`Guard`] that denies all but:
//!
//! - the configuration folder, read only, without the device token and
//!   other secrets: status, questions, held merges, requests and logs that
//!   the CLI and the background service write;
//! - `desktop/` inside it, the app's own folder: the window lock and the
//!   request of a second start to come to the front;
//! - the system's font folders, read only.
//!
//! The app also has `hearth-core` read the configuration and change a few
//! things in it (project switches, answers to questions, taking back what a
//! chat was allowed). That library goes through its own guard, one per
//! process; [`register_core`] gives it no more than that.

use std::collections::BTreeSet;
use std::fs::File;
use std::path::{Path, PathBuf};

use fsguard::{Code, Guard, OpenMode, Perms, RootOptions, WriteOptions};
use hearth_core::config::ConfigDir;

/// Root name of the configuration folder.
pub const CONFIG_ROOT: &str = "config";
/// Root name of the app's own folder in it.
pub const DESKTOP_ROOT: &str = "desktop";

/// The app's own folder below the configuration folder.
const DESKTOP_DIR: &str = "desktop";
/// Held by the open window; a second start of the same configuration
/// finds it locked.
const LOCK_FILE: &str = "app.lock";
/// A request of a second start to show the running window, with the page.
const FOCUS_FILE: &str = "app.focus";

/// Never read, even though they lie in the configuration folder: the
/// device token under Linux and anything that looks like a key.
const DENY: &[&str] = &[
    ".git",
    ".env",
    ".env.*",
    "*.key",
    "*.pem",
    "*.p12",
    "*.pfx",
    "tokens.json",
];

/// Registers with hearth-core's guard what the app has hearth-core do:
/// read the configuration without secrets, change existing project files
/// (the switches on the Projects page), and leave answers and revocations
/// for the background service. Everything else in the configuration stays
/// the CLI's and the service's.
pub fn register_core(config: &ConfigDir) -> hearth_core::Result<()> {
    use hearth_core::files::{self, Perms};
    use hearth_core::host::inbox::{DECISIONS_DIR, REVOKE_DIR};
    files::allow_denying(config.root(), Perms::READ_ONLY, DENY)?;
    files::allow_denying(&config.projects_dir(), Perms::READ | Perms::MODIFY, DENY)?;
    for dir in [DECISIONS_DIR, REVOKE_DIR] {
        files::allow_created(&config.root().join(dir), Perms::READ | Perms::CREATE)?;
    }
    Ok(())
}

/// The guard of the app for `config`. Creates the configuration folder
/// and `desktop/` in it if they are missing.
pub fn guard(config: &ConfigDir) -> Result<Guard, fsguard::Error> {
    let guard = Guard::new();
    // Registered first: `create` makes the configuration folder as well.
    // Create and modify for the lock and the focus request, delete because
    // the window removes a focus request once it has followed it.
    guard.add_root_with(
        config.root().join(DESKTOP_DIR),
        RootOptions::new(Perms::READ | Perms::CREATE | Perms::MODIFY | Perms::DELETE)
            .name(DESKTOP_ROOT)
            .deny(DENY.iter().copied())
            .create(true),
    )?;
    guard.add_root_with(
        config.root(),
        RootOptions::new(Perms::READ_ONLY)
            .name(CONFIG_ROOT)
            .deny(DENY.iter().copied()),
    )?;
    for (index, dir) in font_dirs().iter().enumerate() {
        // A system without one of these folders simply has no such font;
        // the built-in ones stay.
        let _ = guard.add_root_with(
            dir,
            RootOptions::new(Perms::READ_ONLY).name(format!("fonts-{index}")),
        );
    }
    Ok(guard)
}

/// The folders of the system fonts the theme may load.
fn font_dirs() -> BTreeSet<PathBuf> {
    crate::theme::font_paths()
        .filter_map(|path| Path::new(path).parent().map(Path::to_path_buf))
        .collect()
}

/// Holds the window lock; `None` if another window of this configuration
/// is open (or the lock cannot be taken at all).
pub fn single_instance(guard: &Guard, config: &ConfigDir) -> Option<File> {
    let path = config.root().join(DESKTOP_DIR).join(LOCK_FILE);
    // An empty file the first time; never truncated, since another
    // window may hold it.
    let created = guard.write_with(
        &path,
        b"",
        WriteOptions {
            overwrite: false,
            ..WriteOptions::default()
        },
    );
    if let Err(error) = created
        && error.code() != Code::AlreadyExists
    {
        return None;
    }
    // Read and write: locking a file needs both on Windows.
    let file = guard.open(&path, OpenMode::ReadWrite).ok()?;
    file.try_lock().ok().map(|()| file)
}

/// Asks the open window to come to the front, at `page` if given.
pub fn request_focus(guard: &Guard, config: &ConfigDir, page: &str) {
    let _ = guard.write(focus_file(config), page);
}

/// A focus request of a second start, removed once read; `None` without
/// one.
pub fn take_focus_request(guard: &Guard, config: &ConfigDir) -> Option<String> {
    let path = focus_file(config);
    let wanted = guard.read_to_string(&path).ok()?;
    let _ = guard.delete_file(&path);
    Some(wanted)
}

/// Drops a focus request left from before this window started.
pub fn forget_focus_request(guard: &Guard, config: &ConfigDir) {
    let _ = guard.delete_file(focus_file(config));
}

fn focus_file(config: &ConfigDir) -> PathBuf {
    config.root().join(DESKTOP_DIR).join(FOCUS_FILE)
}

#[cfg(test)]
mod tests;

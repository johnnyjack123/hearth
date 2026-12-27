//! The file guard as `hearth` uses it ([`hearth_core::files`]): the folders
//! every command may use, and small helpers for the commands.
//!
//! From the start, `hearth` may use its configuration folder and hearth's
//! data folder (`%LOCALAPPDATA%\hearth` and the like); both belong to
//! hearth alone. What a command needs beyond that, it registers right
//! before using it, with the smallest permissions: the program folder for
//! `setup` and `uninstall`, the autostart and start menu folders, the
//! folder for rescued work, the file `HEARTH_TERMINAL_LOG` names.

use std::path::{Path, PathBuf};

use hearth_core::config::ConfigDir;
use hearth_core::files::{self, Kind, Perms, TreeOptions};

/// Registers the folders every command may use, creating them if missing:
/// the configuration folder (`HEARTH_HOME` or `~/.hearth`) and hearth's
/// data folder. Runs first in `main`, also before the configuration of
/// llm-harness is copied into the first.
pub fn register_startup() -> hearth_core::Result<()> {
    register(
        &ConfigDir::default_root()?,
        &hearth_core::paths::local_data_dir()?,
    )
}

/// [`register_startup`] with explicit folders, for tests.
fn register(config: &Path, data: &Path) -> hearth_core::Result<()> {
    files::allow_created(config, files::ALL)?;
    files::allow_created(data, files::ALL)
}

/// For tests that reach code of hearth-core using hearth's data folder
/// (`git-no-hooks`, in-use markers): registers it as `main` does.
#[cfg(test)]
pub fn allow_data_dir() {
    files::allow_created(&hearth_core::paths::local_data_dir().unwrap(), files::ALL).unwrap();
}

/// The regular files directly in `dir`, sorted; none if it is missing.
pub fn files_in(dir: &Path) -> Result<Vec<PathBuf>, fsguard::Error> {
    let mut found: Vec<PathBuf> = match files::guard().list_dir(dir) {
        Ok(entries) => entries
            .into_iter()
            .filter(|entry| entry.kind == Kind::File)
            .map(|entry| entry.path)
            .collect(),
        Err(e) if files::not_found(&e) => Vec::new(),
        Err(e) => return Err(e),
    };
    found.sort();
    Ok(found)
}

/// Deletes a folder of hearth's own that goes entirely (`hearth
/// uninstall`: the configuration and data folders, the service's folders,
/// podman's download, the app bundle on macOS); a missing one is fine.
/// The folder is registered with `delete` if it is not a root yet. Its
/// contents go through the guard, then its root, then the empty folder:
/// the guard never deletes a root itself.
pub fn delete_root(dir: &Path) -> anyhow::Result<()> {
    if files::probe(dir).is_none() {
        return Ok(());
    }
    if !is_root(dir) {
        files::allow(dir, Perms::DELETE)?;
    }
    files::guard().delete_tree_with(
        dir,
        TreeOptions {
            contents_only: true,
            // These folders go as a whole by design: program files the
            // user approved for the sandbox, rescued bundles and podman's
            // download of the VM's system (about 1 GB) exceed the guard's
            // default limit of 10 000 files and 1 GiB.
            max_files: Some(1_000_000),
            max_bytes: Some(256 << 30),
            ..TreeOptions::default()
        },
    )?;
    release(dir)?;
    remove_empty_dir(dir)?;
    Ok(())
}

/// Removes `dir` if it is empty, after taking its root away from the
/// guard (listing it needs `read`); a folder that still holds something
/// stays registered.
pub fn remove_empty_root(dir: &Path) -> std::io::Result<()> {
    if !files::guard().list_dir(dir)?.is_empty() {
        return Err(std::io::ErrorKind::DirectoryNotEmpty.into());
    }
    release(dir)?;
    remove_empty_dir(dir)
}

/// Whether `dir` is registered as a root of its own.
fn is_root(dir: &Path) -> bool {
    files::guard()
        .roots()
        .iter()
        .any(|(_, path, _)| hearth_core::paths::same_path(path, dir))
}

/// Takes the roots registered at `dir` away from the guard.
fn release(dir: &Path) -> Result<(), fsguard::Error> {
    let guard = files::guard();
    for (name, path, _) in guard.roots() {
        if hearth_core::paths::same_path(&path, dir) {
            guard.remove_root(&name)?;
        }
    }
    Ok(())
}

#[allow(clippy::disallowed_methods)] // fsguard: allow(removes a folder of hearth's own once the guard emptied it and its root is gone; the guard never deletes a root itself, and remove_dir only takes an empty folder)
fn remove_empty_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::remove_dir(dir) // fsguard: allow(the empty folder of a root the guard emptied and released)
}

#[cfg(test)]
mod tests;

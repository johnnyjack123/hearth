//! The file guard as `hearth` uses it ([`hearth_core::files`]): the folders
//! every command may use, and small helpers for the commands.
//!
//! From the start, `hearth` may use its configuration folder and hearth's
//! data folder (`%LOCALAPPDATA%\hearth` and the like); both belong to
//! hearth alone. What a command needs beyond that, it registers right
//! before using it, with the smallest permissions: the program folder for
//! `setup` and `uninstall`, the autostart and start menu folders, the
//! folder for rescued work, the file `HEARTH_TERMINAL_LOG` names.

use std::path::{Component, Path, PathBuf};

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

// Elevated steps delete in places a user process can change beforehand:
// the user's profile, and ProgramData before the service locked it. The
// guard registers a folder where its path leads, so a junction on the way
// would turn "delete podman's download" into "delete that folder" as
// administrator (security review 28.12., finding 9). These helpers keep a
// folder only if its root sits where the path says.

/// Like [`delete_root`], but only if no link on the way leads elsewhere:
/// the root the guard registers must sit at `dir` as written. `Ok(false)`
/// if a link was found and nothing was deleted; a missing folder is fine.
pub fn delete_root_in_place(dir: &Path) -> anyhow::Result<bool> {
    if files::probe(dir).is_none() {
        return Ok(true);
    }
    if !allow_in_place(dir, Perms::DELETE)? {
        return Ok(false);
    }
    delete_root(dir)?;
    Ok(true)
}

/// Registers the existing folder `dir` with `perms` like [`files::allow`],
/// and takes it away again unless its root sits at `dir` as written.
/// Whether `dir` is usable now; a missing folder is not.
pub fn allow_in_place(dir: &Path, perms: Perms) -> anyhow::Result<bool> {
    if files::probe(dir) != Some(Kind::Dir) {
        return Ok(false);
    }
    files::allow(dir, perms)?;
    if registered_in_place(dir) {
        return Ok(true);
    }
    release(dir)?;
    Ok(false)
}

/// Whether a root of the guard (a grant too) sits at `path` as written.
/// The guard registers the place a path leads to, so with a link on the
/// way the root lies elsewhere.
pub fn registered_in_place(path: &Path) -> bool {
    files::guard()
        .roots()
        .iter()
        .any(|(_, root, _)| written_alike(root, path))
}

/// Whether `path` exists and is reached without a link, in itself or in a
/// folder above: resolved, it is still spelled as written. A check before
/// handing the path to a program that does not go through the guard.
pub fn reached_directly(path: &Path) -> bool {
    hearth_core::paths::canonical(path).is_ok_and(|resolved| written_alike(&resolved, path))
}

/// Whether two paths are written alike, part by part: without the `\\?\`
/// prefix and, on Windows, without regard to case. Unlike
/// `paths::same_path` it resolves nothing, so a path through a link differs
/// from the place it leads to.
pub fn written_alike(a: &Path, b: &Path) -> bool {
    spelling(a) == spelling(b)
}

/// The parts of `path` as [`written_alike`] compares them.
fn spelling(path: &Path) -> Vec<String> {
    hearth_core::paths::strip_verbatim(path.to_owned())
        .components()
        .filter(|part| !matches!(part, Component::CurDir))
        .map(|part| {
            let text = part.as_os_str().to_string_lossy();
            if cfg!(windows) {
                text.to_lowercase()
            } else {
                text.into_owned()
            }
        })
        .collect()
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
    files::forget(dir)
}

#[allow(clippy::disallowed_methods)] // fsguard: allow(removes a folder of hearth's own once the guard emptied it and its root is gone; the guard never deletes a root itself, and remove_dir only takes an empty folder)
fn remove_empty_dir(dir: &Path) -> std::io::Result<()> {
    std::fs::remove_dir(dir) // fsguard: allow(the empty folder of a root the guard emptied and released)
}

#[cfg(test)]
mod tests;

//! The file guard of hearth's programs.
//!
//! Every file a hearth program opens goes through one fsguard [`Guard`] per
//! process ([`guard`]). It allows nothing until the program registers the
//! folders it needs with [`allow`], each with the smallest set of
//! permissions: the configuration, `%LOCALAPPDATA%\hearth`, a project
//! folder. A file the user names (a CA certificate, a program to install)
//! is a [`grant`] for as long as it is read.
//!
//! hearth-core registers nothing on its own, so each program decides what
//! it may touch: the desktop app reads the configuration, the CLI changes
//! it, the VM service only knows its own folder. A function of hearth-core
//! that reaches a folder its program did not register fails with
//! `outside-roots` instead of touching it.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

pub use fsguard::{
    Code, DeleteStats, DirEntry, DirOptions, Grant, Guard, Kind, Metadata, MoveOptions, OpenMode,
    Perms, RootOptions, TreeOptions, WriteOptions,
};

use crate::{Error, Result, tr};

/// Never touched in any folder hearth registers: version control and
/// environment files. Key files are not on the list: a CA certificate the
/// user keeps in the configuration folder must stay readable.
pub const DENY: &[&str] = &[".git", ".env", ".env.*"];

/// Every permission: for folders that belong to hearth alone, like its
/// configuration in the CLI or a temporary folder of its own.
pub const ALL: Perms = Perms::READ_WRITE;

static GUARD: OnceLock<Guard> = OnceLock::new();

/// Folders registered so far, with the name and permissions of their root,
/// so registering a folder twice adds permissions instead of a second root.
static REGISTERED: Mutex<BTreeMap<PathBuf, (String, Perms)>> = Mutex::new(BTreeMap::new());

/// The guard of this process. It starts without roots and allows nothing.
pub fn guard() -> &'static Guard {
    GUARD.get_or_init(Guard::new)
}

/// Lets this process use the existing folder `dir` with `perms`, never
/// touching [`DENY`] in it. Registering a folder again adds permissions.
pub fn allow(dir: &Path, perms: Perms) -> Result<()> {
    register(dir, perms, DENY, false)
}

/// Like [`allow`], and creates the folder with its parents if it is missing.
pub fn allow_created(dir: &Path, perms: Perms) -> Result<()> {
    register(dir, perms, DENY, true)
}

/// Like [`allow`], with patterns of its own that are never touched below
/// the folder (in addition to [`DENY`]).
pub fn allow_denying(dir: &Path, perms: Perms, deny: &[&str]) -> Result<()> {
    let patterns: Vec<&str> = DENY.iter().chain(deny).copied().collect();
    register(dir, perms, &patterns, false)
}

fn register(dir: &Path, perms: Perms, deny: &[&str], create: bool) -> Result<()> {
    let mut registered = REGISTERED.lock().unwrap_or_else(|e| e.into_inner());
    let mut wanted = perms;
    if let Some((name, had)) = registered.get(dir) {
        if had.contains(perms) {
            return Ok(());
        }
        wanted = *had | perms;
        let _ = guard().remove_root(name);
    }
    let options = RootOptions::new(wanted)
        .deny(deny.iter().copied())
        .create(create);
    let name = guard()
        .add_root_with(dir, options)
        .map_err(|e| error(tr!("{} freigeben", "Registering {}", dir.display()), e))?;
    registered.insert(dir.to_path_buf(), (name, wanted));
    Ok(())
}

/// Lets this process use one file or folder the user named, until the
/// returned grant is dropped.
pub fn grant(path: &Path, perms: Perms) -> Result<Grant> {
    guard()
        .grant(path, perms)
        .map_err(|e| error(tr!("{} freigeben", "Registering {}", path.display()), e))
}

/// A guard error as hearth's error, with what was being done.
pub fn error(context: impl Into<String>, e: fsguard::Error) -> Error {
    Error::io(context, e.into())
}

/// Whether a guard error means that the path does not exist.
pub fn not_found(e: &fsguard::Error) -> bool {
    e.code() == Code::NotFound
}

/// The text of a file, or `None` if it does not exist.
pub fn read_optional(path: &Path) -> std::result::Result<Option<String>, fsguard::Error> {
    match guard().read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if not_found(&e) => Ok(None),
        Err(e) => Err(e),
    }
}

/// Whether a regular file is at `path`, through the guard; anything the
/// guard refuses counts as no.
pub fn is_file(path: &Path) -> bool {
    guard()
        .metadata(path)
        .is_ok_and(|meta| meta.kind == Kind::File)
}

/// Whether a folder is at `path`, through the guard; anything the guard
/// refuses counts as no.
pub fn is_dir(path: &Path) -> bool {
    guard()
        .metadata(path)
        .is_ok_and(|meta| meta.kind == Kind::Dir)
}

/// What exists at `path`, read without the guard, following links. Only
/// for finding something before it is registered or started: the
/// repository above the working directory, a program on `PATH`, Podman's
/// machine file. It reads no content and changes nothing; whatever is used
/// afterwards goes through the guard.
pub fn probe(path: &Path) -> Option<Kind> {
    #[allow(clippy::disallowed_methods)]
    // fsguard: allow(finds a folder or program before it is registered; reads no content)
    let meta = std::fs::metadata(path).ok()?; // fsguard: allow(finds a folder or program before it is registered; reads no content)
    Some(if meta.is_file() {
        Kind::File
    } else if meta.is_dir() {
        Kind::Dir
    } else {
        Kind::Other
    })
}

#[cfg(test)]
mod tests;

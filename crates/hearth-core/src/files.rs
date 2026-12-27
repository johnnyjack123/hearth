//! The file guard of hearth's programs.
//!
//! Every file a hearth program opens goes through one fsguard [`Guard`] per
//! process ([`guard`]). It allows nothing until the program registers the
//! folders it needs with [`allow`], each with the smallest set of
//! permissions: the configuration, `%LOCALAPPDATA%\hearth`, a project
//! folder. A file the user names (a CA certificate, a program to install)
//! is a [`grant`] for as long as it is read.
//!
//! The configuration and hearth's data folder each program registers
//! itself, so it decides what it may touch: the desktop app reads the
//! configuration, the CLI changes it, the VM service only knows its own
//! folder. hearth-core adds only what one step needs while it runs: a
//! grant for a single file it was told to read (a CA certificate, a program
//! file, Podman's machine file) and the project folder of a direct-mode
//! session. A function of hearth-core that reaches a folder its program did
//! not register fails with `outside-roots` instead of touching it.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

pub use fsguard::{
    Code, DeleteStats, DirEntry, DirOptions, Grant, Guard, Kind, Metadata, MoveOptions, Op,
    OpenMode, Perms, RootOptions, TreeOptions, WriteOptions,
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
static REGISTERED: Mutex<BTreeMap<PathBuf, Registration>> = Mutex::new(BTreeMap::new());

/// A folder this process registered: its root's name in the guard, its
/// rights and what is kept out below it.
struct Registration {
    name: String,
    perms: Perms,
    deny: BTreeSet<String>,
}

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
    let mut patterns: BTreeSet<String> = deny.iter().map(|&p| p.to_owned()).collect();
    if let Some(had) = registered.get(dir) {
        if had.perms.contains(perms) && patterns.is_subset(&had.deny) {
            return Ok(());
        }
        // Both registrations hold: the rights of either, and what either
        // keeps out stays out.
        wanted = had.perms | perms;
        patterns.extend(had.deny.iter().cloned());
        let _ = guard().remove_root(&had.name);
    }
    let options = RootOptions::new(wanted)
        .deny(patterns.iter().cloned())
        .create(create);
    let name = match guard().add_root_with(dir, options.clone()) {
        Ok(name) => Ok(name),
        // The guard knows a root by the identity of its folder. One that
        // was deleted leaves its root behind, and Linux in particular hands
        // its identity to the next new folder; the guard then takes the new
        // folder for the old. Roots whose folder is gone reach nothing:
        // drop them and try once more.
        Err(e) if e.code() == Code::InvalidPolicy && drop_vanished(&mut registered) => {
            guard().add_root_with(dir, options)
        }
        Err(e) => Err(e),
    }
    .map_err(|e| error(tr!("{} freigeben", "Registering {}", dir.display()), e))?;
    registered.insert(
        dir.to_path_buf(),
        Registration {
            name,
            perms: wanted,
            deny: patterns,
        },
    );
    Ok(())
}

/// Takes the roots whose folder or file no longer exists away from the
/// guard, and forgets them; whether there were any.
fn drop_vanished(registered: &mut BTreeMap<PathBuf, Registration>) -> bool {
    let guard = guard();
    let mut dropped = false;
    for (name, path, _) in guard.roots() {
        if probe(&path).is_none() && guard.remove_root(&name).is_ok() {
            registered.retain(|_, had| had.name != name);
            dropped = true;
        }
    }
    dropped
}

/// [`drop_vanished`] for callers that do not hold the record.
fn drop_vanished_roots() -> bool {
    let mut registered = REGISTERED.lock().unwrap_or_else(|e| e.into_inner());
    drop_vanished(&mut registered)
}

/// Takes every root at `dir` away from the guard again, also one registered
/// without these functions, and forgets what was registered there: a
/// folder deleted as a whole (`hearth uninstall`) is no longer reachable,
/// and registering it again starts from nothing.
pub fn forget(dir: &Path) -> std::result::Result<(), fsguard::Error> {
    let mut registered = REGISTERED.lock().unwrap_or_else(|e| e.into_inner());
    registered.retain(|path, _| !crate::paths::same_path(path, dir));
    let guard = guard();
    for (name, path, _) in guard.roots() {
        if crate::paths::same_path(&path, dir) {
            guard.remove_root(&name)?;
        }
    }
    Ok(())
}

/// Lets this process use one file or folder the user named, until the
/// returned grant is dropped.
pub fn grant(path: &Path, perms: Perms) -> Result<Grant> {
    guard()
        .grant(path, perms)
        .map_err(|e| error(tr!("{} freigeben", "Registering {}", path.display()), e))
}

/// Makes a file the user named readable while the returned grant lives,
/// unless a registered folder allows reading it already. A grant there would
/// be the most specific root and take that folder's other rights away from
/// the file for as long as it lives.
pub fn readable(path: &Path) -> std::result::Result<Option<Grant>, fsguard::Error> {
    if guard().check(Op::Read, path, None).is_ok() {
        return Ok(None);
    }
    guard().grant(path, Perms::READ).map(Some)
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

/// Creates `dir` with its parents through the guard; an existing folder is
/// fine.
pub fn ensure_dir(dir: &Path) -> std::result::Result<(), fsguard::Error> {
    guard().create_dir_with(
        dir,
        DirOptions {
            parents: true,
            exist_ok: true,
            ..DirOptions::default()
        },
    )
}

/// A folder in the guard's private temporary folder, deleted with
/// everything in it when dropped. The guard creates its temporary folder on
/// first use, readable by the user alone, and removes it on `close`.
#[derive(Debug)]
pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    /// Creates a new folder whose name starts with `prefix`.
    pub fn new(prefix: &str) -> std::result::Result<TempDir, fsguard::Error> {
        let path = match guard().temp_dir(prefix) {
            Ok(path) => Ok(path),
            // The first one sets up the guard's private temp folder, which
            // may get the identity of a deleted, still registered folder
            // (see `register`).
            Err(e) if e.code() == Code::InvalidPolicy && drop_vanished_roots() => {
                guard().temp_dir(prefix)
            }
            Err(e) => Err(e),
        }?;
        Ok(TempDir { path })
    }

    /// Where the folder is.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = guard().delete_tree(&self.path);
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
#[allow(clippy::disallowed_methods)] // fsguard: allow(finds a folder or program before it is registered; reads no content)
pub fn probe(path: &Path) -> Option<Kind> {
    let meta = std::fs::metadata(path).ok()?; // fsguard: allow(finds a folder or program before it is registered; reads no content)
    let kind = meta.file_type();
    let (file, dir) = (kind.is_file(), kind.is_dir()); // fsguard: allow(FileType of the metadata above, not a path query)
    Some(if file {
        Kind::File
    } else if dir {
        Kind::Dir
    } else {
        Kind::Other
    })
}

#[cfg(test)]
pub(crate) mod testing;
#[cfg(test)]
mod tests;

//! The installer's door to the file system. Everything it opens goes
//! through an fsguard [`Guard`] that knows one folder: the program folder
//! it installs into (`%LOCALAPPDATA%\Programs\hearth`). It runs
//! `hearth setup` from there, which takes care of everything else.

use std::path::Path;

use fsguard::{Guard, Kind, Perms, RootOptions};

/// Root name of the program folder.
pub const PROGRAMS_ROOT: &str = "programs";

/// Never touched in the program folder; nothing of hearth is named so.
const DENY: &[&str] = &[".git", ".env", ".env.*", "*.key", "*.pem"];

/// Read (what is there and whether it runs), create (new programs and
/// their `*.exe.new`), modify (a new version over the old one) and rename
/// (`*.exe.new` into place, a running program aside to `*.exe.old<n>`).
/// Not delete: each leftover it removes gets a grant of its own
/// ([`delete_leftover`]).
fn perms() -> Perms {
    Perms::READ | Perms::CREATE | Perms::MODIFY | Perms::RENAME
}

/// The guard of the installer for the program folder `dir`, which it
/// creates with its parents if missing.
pub fn guard(dir: &Path) -> Result<Guard, fsguard::Error> {
    let guard = Guard::new();
    guard.add_root_with(
        dir,
        RootOptions::new(perms())
            .name(PROGRAMS_ROOT)
            .deny(DENY.iter().copied())
            .create(true),
    )?;
    Ok(guard)
}

/// Whether a regular file is at `path`; anything the guard refuses counts
/// as no.
pub fn is_file(guard: &Guard, path: &Path) -> bool {
    guard
        .metadata(path)
        .is_ok_and(|meta| meta.kind == Kind::File)
}

/// Deletes `path`: a program an earlier update moved aside, or a new
/// version that could not take its place. The folder allows no deleting;
/// this one file may be deleted, for this call only. Only a regular file:
/// a grant would follow a link to wherever it points. Returns whether it
/// is gone.
pub fn delete_leftover(guard: &Guard, path: &Path) -> bool {
    if !is_file(guard, path) {
        return false;
    }
    let Ok(_grant) = guard.grant(path, Perms::DELETE) else {
        return false;
    };
    guard.delete_file(path).is_ok()
}

#[cfg(test)]
mod tests;

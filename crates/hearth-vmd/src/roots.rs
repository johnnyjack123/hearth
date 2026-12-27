//! What the service may touch on disk. Every file access of the service
//! goes through hearth-core's guard (`hearth_core::files`), which allows
//! nothing until [`register`] names these, each with the least it needs:
//!
//! - its own folder `C:\ProgramData\hearth\vmd`: read, create and change
//!   its log and the record of the last compaction, create podman's private
//!   folders, rename the full log aside. Never delete. podman's
//!   configuration (`containers.conf`) and anything that looks like a key
//!   stay out: the service has no business with them;
//! - `vmd.toml` in it, read only: it decides what runs as SYSTEM and who
//!   may talk to the service, and only `hearth vmd install` writes it;
//! - podman's home in it, read only: the service reads the machine JSON
//!   there, podman (a process of its own) keeps it.
//!
//! Nothing in the user's profile, except the VM's disk file for a look at
//! its size ([`disk_size`]).
//!
//! Registering follows links at and above a root, so `serve` checks the
//! folder for links and foreign owners (`check_service_root`) before.
//! The guard adds its own rules on top: a link as the last part of a path
//! is never followed, and one further up counts where it leads.

use std::path::Path;

use hearth_core::files::{self, DirOptions, Kind, Perms};
use hearth_core::tr;

use crate::{log, machine};

/// podman's home in the service folder (`vmd::podman_home`).
pub const HOME: &str = "home";

/// The configuration in the service folder.
pub const CONFIG: &str = "vmd.toml";

/// Never touched in the service folder, in addition to hearth-core's list:
/// podman's configuration, which `hearth vmd install` writes and podman
/// reads, and key files.
const OFF_LIMITS: &[&str] = &["/containers.conf", "*.key", "*.pem"];

/// Read (configuration, compaction record, size of the log), create (log,
/// record, podman's private folders), modify (append to the log, update the
/// record, replace the old log) and rename (the full log moves aside).
fn own() -> Perms {
    Perms::READ | Perms::CREATE | Perms::MODIFY | Perms::RENAME
}

/// Registers the service folder `dir` (`vmd::service_dir`) and creates
/// podman's private folders in it.
pub fn register(dir: &Path) -> Result<(), String> {
    files::allow_denying(dir, own(), OFF_LIMITS).map_err(|e| e.to_string())?;
    let guard = files::guard();
    let make = DirOptions {
        exist_ok: true,
        ..DirOptions::default()
    };
    for name in std::iter::once(HOME).chain(machine::PRIVATE_DIRS) {
        let path = dir.join(name);
        if let Err(error) = guard.create_dir_with(&path, make) {
            log::line(&tr!(
                "{} anlegen: {error}",
                "Creating {}: {error}",
                path.display()
            ));
        }
    }
    // Registering follows a link, so only a real folder becomes a root;
    // the guard's metadata does not follow one. Read only after creating
    // it: a read-only root would refuse `create` on itself.
    let home = dir.join(HOME);
    if !guard
        .metadata(&home)
        .is_ok_and(|meta| meta.kind == Kind::Dir)
    {
        return Err(tr!(
            "{} ist kein Ordner",
            "{} is not a folder",
            home.display()
        ));
    }
    files::allow(&home, Perms::READ).map_err(|e| e.to_string())?;
    // A link counts as missing here, and reading it later fails; a missing
    // configuration fails when it is read, with that message.
    let config = dir.join(CONFIG);
    if files::is_file(&config) {
        files::allow(&config, Perms::READ).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Size of the VM's disk file in bytes, 0 if unknown. The file lies in the
/// user's profile, which the service otherwise never touches; a read-only
/// grant for exactly this file lasts for this one look.
pub fn disk_size(path: &Path) -> u64 {
    let Ok(_grant) = files::grant(path, Perms::READ) else {
        return 0;
    };
    files::guard().metadata(path).map_or(0, |meta| meta.size)
}

#[cfg(test)]
mod tests;

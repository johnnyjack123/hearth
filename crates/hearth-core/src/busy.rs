//! Markers of hearth commands that use a machine's VM (`hearth run`,
//! `shell`, `net watch` …), so the background service does not stop an idle
//! VM under a terminal session.
//!
//! Each command holds a file in `<local data>/busy/<machine>/` open without
//! delete sharing. Windows refuses to delete a file that is open that way,
//! so whoever counts simply tries to delete every marker: one that goes away
//! belonged to a process that has ended, also one that crashed; one that
//! stays is in use.

use std::fs::File;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::files::{self, Kind, OpenMode};
use crate::lang::tr;
use crate::{Error, Result, paths, tr};

/// Longest label read from a marker; it is only shown in the log.
const MAX_LABEL: usize = 100;

/// Directory of the markers for `machine`.
pub fn dir(machine: &str) -> Result<PathBuf> {
    let valid = !machine.is_empty()
        && machine.len() <= 64
        && machine
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        && !machine.starts_with('.');
    if !valid {
        return Err(Error::Unsupported(tr!(
            "Ungültiger Machine-Name für Belegt-Marker: {machine:?}",
            "Invalid machine name for an in-use marker: {machine:?}"
        )));
    }
    Ok(paths::local_data_dir()?.join("busy").join(machine))
}

/// A held marker; dropping it releases it.
#[derive(Debug)]
pub struct Marker {
    file: Option<File>,
    path: PathBuf,
}

impl Marker {
    /// Marks the VM of `machine` as used by this process until the marker is
    /// dropped or the process ends. `label` says what uses it, e.g.
    /// `hearth run`.
    pub fn acquire(machine: &str, label: &str) -> Result<Marker> {
        Marker::acquire_in(&dir(machine)?, label)
    }

    /// [`Marker::acquire`] in an explicit directory (tests).
    #[allow(clippy::disallowed_types, clippy::disallowed_methods)] // fsguard: allow(the marker needs a Windows share mode the guard cannot set; the path is checked first)
    pub fn acquire_in(dir: &Path, label: &str) -> Result<Marker> {
        files::ensure_dir(dir).map_err(|e| {
            files::error(tr("Belegt-Ordner anlegen", "Creating the in-use folder"), e)
        })?;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let path = dir.join(format!("{}-{nanos}.busy", std::process::id()));
        // Opened outside the guard for the share mode below; the guard
        // decides first whether the file may be created there at all.
        let path = files::guard()
            .check(files::Op::Open(OpenMode::CreateNew), &path, None)
            .map_err(|e| {
                files::error(tr("Belegt-Marker anlegen", "Creating the in-use marker"), e)
            })?;
        let mut options = std::fs::OpenOptions::new(); // fsguard: allow(the marker needs a Windows share mode the guard cannot set; the path is checked first)
        options.write(true).create_new(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt as _;
            use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
            // Readable for the label, but not deletable while open.
            options.share_mode(FILE_SHARE_READ);
        }
        let mut file = options
            .open(&path)
            .map_err(|e| Error::io(tr("Belegt-Marker anlegen", "Creating the in-use marker"), e))?;
        let _ = file.write_all(label.as_bytes());
        let _ = file.flush();
        Ok(Marker {
            file: Some(file),
            path,
        })
    }
}

impl Drop for Marker {
    fn drop(&mut self) {
        drop(self.file.take());
        let _ = files::guard().delete_file(&self.path);
    }
}

/// Labels of the other processes that use the VM of `machine` right now;
/// markers of ended processes are removed on the way. This process's own
/// markers do not count: it knows what it does itself.
pub fn users(machine: &str) -> Vec<String> {
    dir(machine)
        .map(|dir| users_in(&dir, Some(std::process::id())))
        .unwrap_or_default()
}

/// [`users`] in an explicit directory, without the markers of process
/// `except` (tests pass `None`).
pub fn users_in(dir: &Path, except: Option<u32>) -> Vec<String> {
    let Ok(entries) = files::guard().list_dir(dir) else {
        return Vec::new();
    };
    let own = except.map(|pid| format!("{pid}-"));
    let mut users = Vec::new();
    for entry in entries {
        let path = entry.path;
        if entry.kind != Kind::File || path.extension().is_none_or(|ext| ext != "busy") {
            continue;
        }
        let name = entry.name;
        if own
            .as_deref()
            .is_some_and(|own| name.to_string_lossy().starts_with(own))
        {
            continue;
        }
        if released(&path) {
            continue;
        }
        let label = files::guard()
            .read(&path)
            .map(|bytes| {
                let text = String::from_utf8_lossy(&bytes);
                text.chars()
                    .filter(|c| !c.is_control())
                    .take(MAX_LABEL)
                    .collect::<String>()
            })
            .unwrap_or_default();
        users.push(if label.is_empty() {
            "hearth".to_owned()
        } else {
            label
        });
    }
    users.sort();
    users
}

/// Whether the marker at `path` is no longer held; removes it if so.
#[cfg(windows)]
fn released(path: &Path) -> bool {
    // Fails with a sharing violation while the holder keeps it open.
    files::guard().delete_file(path).is_ok()
}

/// Without Windows' share modes a marker cannot tell whether its holder
/// still runs; markers of crashed processes then stay until removed by hand.
#[cfg(not(windows))]
fn released(_path: &Path) -> bool {
    false
}

#[cfg(test)]
mod tests;

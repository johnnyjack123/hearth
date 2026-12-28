//! Jev's ratings of the diff parts it has read, so a takeover that comes
//! again does not ask about the same text twice: autosync after every reply
//! and "save progress" while a merge waits for approval otherwise sent the
//! whole pending diff each time (wish of the user, 7.12.). Keyed by a hash
//! of exactly what Jev read; a changed file is a new part.
//!
//! The file lies in hearth's configuration, which neither the sandbox nor
//! the direct mode can write; a broken file counts as empty.
//!
//! A rating is the verdict of one server's Jev. It counts only while this
//! computer is paired with that server, and goes with logging out or
//! pairing with another one: a harmless verdict of a hostile server would
//! otherwise keep a part away from the next server for 90 days (security
//! review of 28.12., finding 12).

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use hearth_core::config::ConfigDir;
use hearth_core::files;
use hearth_core::server::DiffFile;
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};

/// Ratings kept at most; the oldest go first.
const MAX_ENTRIES: usize = 4000;

/// A rating older than this is asked for anew (Jev may have improved).
const MAX_AGE_SECS: u64 = 90 * 24 * 3600;

const FILE: &str = "jev-cache.json";

#[derive(Serialize, Deserialize, Clone, Copy)]
struct Entry {
    danger: f64,
    at: u64,
}

/// The file: the ratings and the server that gave them.
#[derive(Serialize, Deserialize)]
struct Stored {
    server: String,
    entries: BTreeMap<String, Entry>,
}

/// Jev's ratings from earlier checks.
pub struct JevCache {
    path: PathBuf,
    /// The server this computer is paired with; without one, nothing is
    /// read or kept.
    server: Option<String>,
    entries: BTreeMap<String, Entry>,
    changed: bool,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs())
}

impl JevCache {
    /// The ratings of this configuration from the server it is paired
    /// with; none if the file is missing, broken or from another server.
    pub fn load(config: &ConfigDir) -> Self {
        let path = config.root().join(FILE);
        let server = config.global().ok().and_then(|global| global.server.url);
        let entries = files::guard()
            .read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Stored>(&bytes).ok())
            .filter(|stored| server.as_ref() == Some(&stored.server))
            .map(|stored| stored.entries)
            .unwrap_or_default();
        let oldest = now().saturating_sub(MAX_AGE_SECS);
        Self {
            path,
            server,
            entries: entries
                .into_iter()
                .filter(|(_, entry)| entry.at >= oldest && (0.0..=1.0).contains(&entry.danger))
                .collect(),
            changed: false,
        }
    }

    /// The key of a part: everything Jev reads of it.
    pub fn key(part: &DiffFile) -> String {
        let mut hash = Sha256::new();
        for field in [&part.status, &part.path, &part.added] {
            hash.update(field.as_bytes());
            hash.update([0]);
        }
        hash.finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    /// Jev's danger for a part it rated before.
    pub fn get(&self, key: &str) -> Option<f64> {
        self.entries.get(key).map(|entry| entry.danger)
    }

    /// Notes Jev's danger for a part.
    pub fn put(&mut self, key: String, danger: f64) {
        if self.server.is_some() && (0.0..=1.0).contains(&danger) {
            self.entries.insert(key, Entry { danger, at: now() });
            self.changed = true;
        }
    }

    /// Writes the ratings back, the newest [`MAX_ENTRIES`]; a failure only
    /// means asking again next time.
    pub fn save(mut self) {
        if !self.changed {
            return;
        }
        if self.entries.len() > MAX_ENTRIES {
            let mut ages: Vec<u64> = self.entries.values().map(|entry| entry.at).collect();
            ages.sort_unstable_by(|a, b| b.cmp(a));
            let cut = ages[MAX_ENTRIES - 1];
            self.entries.retain(|_, entry| entry.at >= cut);
        }
        let Some(server) = self.server else {
            return;
        };
        let stored = Stored {
            server,
            entries: self.entries,
        };
        let Ok(json) = serde_json::to_vec(&stored) else {
            return;
        };
        // Written aside and renamed by the guard.
        let _ = files::guard().write(&self.path, json);
    }

    /// Forgets every rating; on logging out and on pairing with another
    /// server. A file that stays (no rights) still counts only for its
    /// server.
    pub fn forget(config: &ConfigDir) {
        let _ = files::guard().delete_file(config.root().join(FILE));
    }
}

#[cfg(test)]
mod tests;

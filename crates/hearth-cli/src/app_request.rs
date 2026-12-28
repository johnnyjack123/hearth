//! Program files the browser asked for (app catalog, step 3b), waiting in
//! `app-requests/` for the user's approval on this computer: the tray icon
//! asks, or `hearth app approve <id>` in a terminal. Until then nothing of
//! the file leaves the computer, and nothing reads it: whether it exists
//! and what it is shows only on approval, so the browser cannot probe
//! this computer's files (review of 1.12., finding 47).

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::Context as _;
use hearth_core::config::ConfigDir;
use hearth_core::files;
use serde::{Deserialize, Serialize};

use crate::merge_request::{new_id, valid};

/// Requests waiting at most; the browser cannot pile up more.
pub const MAX_PENDING: usize = 10;

/// Requests from the browser per hour, also ones that fail their checks:
/// each is a question about this computer, and each may bring a
/// notification.
pub const MAX_PER_HOUR: usize = 10;

/// What [`PendingFile`](hearth_core::tunnel::PendingFile) and the
/// approval dialogs say before the file was looked at.
pub const UNCHECKED: &str = "wird beim Freigeben geprüft";

/// Counts the browser's requests of the last hour, see [`MAX_PER_HOUR`].
/// In memory: a restart of the service starts over, which a server cannot
/// cause.
#[derive(Default)]
pub struct RequestLimit(Mutex<VecDeque<Instant>>);

impl RequestLimit {
    /// Counts a request; `false` when the hour has had enough.
    pub fn admit(&self) -> bool {
        self.admit_at(Instant::now())
    }

    fn admit_at(&self, now: Instant) -> bool {
        let mut times = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let hour = Duration::from_secs(60 * 60);
        while times
            .front()
            .is_some_and(|time| now.saturating_duration_since(*time) >= hour)
        {
            times.pop_front();
        }
        if times.len() >= MAX_PER_HOUR {
            return false;
        }
        times.push_back(now);
        true
    }
}

/// A program file waiting for approval. The tray icon reads these files
/// too (`hearthd/menu.rs`), without sharing this code.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileRequest {
    /// The id the browser shows.
    pub id: String,
    /// App name it becomes.
    pub name: String,
    /// Name for people.
    pub title: String,
    /// The file on this computer.
    pub path: String,
    /// What it was when asked for, in German: requests before 0.5 only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Its size then, in bytes: requests before 0.5 only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    /// When it was asked for, Unix seconds.
    pub created: u64,
}

fn dir(config: &ConfigDir) -> PathBuf {
    config.root().join("app-requests")
}

/// Stores a request and returns it. One of the same name is replaced. Its
/// errors go to the browser that asked, so they stay German.
pub fn create(
    config: &ConfigDir,
    name: &str,
    title: &str,
    path: &str,
) -> anyhow::Result<FileRequest> {
    let dir = dir(config);
    hearth_core::files::ensure_dir(&dir).with_context(|| format!("{} anlegen", dir.display()))?;
    let others: Vec<FileRequest> = list(config)
        .into_iter()
        .filter(|request| {
            if request.name == name {
                remove(config, &request.id);
                false
            } else {
                true
            }
        })
        .collect();
    anyhow::ensure!(
        others.len() < MAX_PENDING,
        "Schon {MAX_PENDING} Programme warten auf Freigabe; erst diese bestätigen oder ablehnen \
         (hearth app list)"
    );
    let request = FileRequest {
        id: new_id(),
        name: name.to_owned(),
        title: title.to_owned(),
        path: path.to_owned(),
        kind: None,
        size: None,
        created: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs()),
    };
    let file = dir.join(format!("{}.json", request.id));
    files::guard()
        .write(&file, serde_json::to_vec_pretty(&request)?)
        .with_context(|| format!("{} schreiben", file.display()))?;
    Ok(request)
}

/// The request with this id, if there is one. Case does not matter.
pub fn load(config: &ConfigDir, id: &str) -> Option<FileRequest> {
    let id = id.trim().to_uppercase();
    if !valid(&id) {
        return None;
    }
    let bytes = files::guard()
        .read(dir(config).join(format!("{id}.json")))
        .ok()?;
    serde_json::from_slice::<FileRequest>(&bytes)
        .ok()
        .filter(|request| request.id == id)
}

/// All waiting requests, oldest first; unreadable files are skipped.
pub fn list(config: &ConfigDir) -> Vec<FileRequest> {
    let Ok(paths) = crate::files::files_in(&dir(config)) else {
        return Vec::new();
    };
    let mut requests: Vec<FileRequest> = paths
        .into_iter()
        .filter_map(|path| files::guard().read(path).ok())
        .filter_map(|bytes| serde_json::from_slice::<FileRequest>(&bytes).ok())
        .filter(|request| valid(&request.id))
        .collect();
    requests.sort_by_key(|request| request.created);
    requests
}

/// Removes the request, if it exists.
pub fn remove(config: &ConfigDir, id: &str) {
    if valid(id) {
        let _ = files::guard().delete_file(dir(config).join(format!("{id}.json")));
    }
}

#[cfg(test)]
mod tests;

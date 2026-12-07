//! What the chats last heard about each project's workspace, so a merge in
//! a terminal reaches them without a reply (protocol 13): the device keeps
//! the commit the agent's clone was on, and once the user's folder has it,
//! it reports that nothing is missing any more (wish of the user, 7.12.).
//!
//! Kept in hearth's configuration, so a restart of the computer between the
//! reply and the merge loses nothing; a broken file counts as empty. Only
//! the computer's own git reads the commit, the VM need not run.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

use hearth_core::config::ConfigDir;
use hearth_core::project::ProjectName;
use hearth_core::rescue::Unsaved;
use hearth_core::sync::HostRepo;
use hearth_core::tunnel::DeviceMessage;
use serde::{Deserialize, Serialize};

const FILE: &str = "workspaces.json";

/// The last report of a project to its chats.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
struct Seen {
    /// The commit the clone was on (from the container, checked only by git).
    head: String,
    commits: u32,
    changes: u32,
}

/// The last reports of all projects.
pub struct Workspaces {
    path: PathBuf,
    seen: Mutex<BTreeMap<String, Seen>>,
}

impl Workspaces {
    /// The reports of this configuration.
    pub fn load(config: &ConfigDir) -> Self {
        let path = config.root().join(FILE);
        let seen = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            path,
            seen: Mutex::new(seen),
        }
    }

    /// A chat heard about `project`: its clone was on `head`.
    pub fn reported(&self, project: &ProjectName, head: &str, unsaved: Unsaved) {
        let mut seen = self.lock();
        let entry = Seen {
            head: head.to_owned(),
            commits: unsaved.commits,
            changes: unsaved.changes,
        };
        if seen.get(project.as_str()) != Some(&entry) {
            seen.insert(project.as_str().to_owned(), entry);
            self.save(&seen);
        }
    }

    /// Reports for projects whose missing commits the user's folder has
    /// by now, e.g. after `hearth merge` or a `git merge` in a terminal.
    /// Projects that no longer exist are forgotten.
    pub fn merged(&self, config: &ConfigDir) -> Vec<DeviceMessage> {
        let mut seen = self.lock();
        let mut messages = Vec::new();
        let mut changed = false;
        seen.retain(|name, entry| {
            let Some(project) = ProjectName::new(name)
                .ok()
                .and_then(|name| config.project(&name).ok())
            else {
                changed = true;
                return false;
            };
            if entry.commits > 0
                && HostRepo::open(&project.path)
                    .and_then(|host| host.contains(&entry.head))
                    .unwrap_or(false)
            {
                entry.commits = 0;
                changed = true;
                messages.push(DeviceMessage::Workspace {
                    project: name.clone(),
                    commits: 0,
                    changes: entry.changes,
                });
            }
            true
        });
        if changed {
            self.save(&seen);
        }
        messages
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, Seen>> {
        self.seen
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn save(&self, seen: &BTreeMap<String, Seen>) {
        if let Ok(bytes) = serde_json::to_vec_pretty(seen) {
            let _ = std::fs::write(&self.path, bytes);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::process::Command;

    fn git(repo: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .current_dir(repo)
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
            .args(["-c", "core.autocrlf=false", "-c", "commit.gpgSign=false"])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "git {args:?}: {output:?}");
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    }

    #[test]
    fn a_merge_in_the_terminal_reaches_the_chats_once() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("demo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "--quiet", "--initial-branch=main"]);
        std::fs::write(repo.join("a.txt"), "a\n").unwrap();
        git(&repo, &["add", "a.txt"]);
        git(&repo, &["commit", "--quiet", "-m", "a"]);
        // The agent's work, as the clone has it.
        git(&repo, &["switch", "--quiet", "-c", "agent/demo"]);
        std::fs::write(repo.join("b.txt"), "b\n").unwrap();
        git(&repo, &["add", "b.txt"]);
        git(&repo, &["commit", "--quiet", "-m", "b"]);
        let head = git(&repo, &["rev-parse", "HEAD"]);
        git(&repo, &["switch", "--quiet", "main"]);

        let config = ConfigDir::new(dir.path().join("home"));
        let project = config.create_project(&repo).unwrap();
        let workspaces = Workspaces::load(&config);
        let unsaved = |commits| Unsaved {
            commits,
            changes: 1,
        };
        workspaces.reported(&project.name, &head, unsaved(1));
        assert_eq!(workspaces.merged(&config), []);

        git(&repo, &["merge", "--quiet", "--ff-only", "agent/demo"]);
        // Also after a restart of the computer.
        let workspaces = Workspaces::load(&config);
        assert_eq!(
            workspaces.merged(&config),
            [DeviceMessage::Workspace {
                project: project.name.to_string(),
                commits: 0,
                changes: 1,
            }]
        );
        assert_eq!(workspaces.merged(&config), []);

        // Nothing for heads that are no commit of the folder, and a project
        // that is gone is forgotten.
        workspaces.reported(&project.name, "--all", unsaved(2));
        assert_eq!(workspaces.merged(&config), []);
        config.remove_project(&project.name).unwrap();
        assert_eq!(workspaces.merged(&config), []);
        assert!(workspaces.lock().is_empty());
    }
}

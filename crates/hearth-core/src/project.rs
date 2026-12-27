//! Projects: a git repository on the host that agents work on, plus the names
//! of everything the harness creates for it.

use std::fmt;
use std::path::{Path, PathBuf};

use crate::lang::tr;
use crate::{Error, Result};

/// Validated project name: `[a-z0-9]` followed by `[a-z0-9-]`, at most
/// [`ProjectName::MAX_LEN`] characters.
///
/// Lowercase only because project files live on a case-insensitive
/// filesystem (`Foo.toml` and `foo.toml` are the same file on Windows), and
/// short enough that every derived resource name stays a valid hostname.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ProjectName(String);

impl ProjectName {
    /// Longest allowed name; `hearth-home-<name>` must fit in 63 characters.
    pub const MAX_LEN: usize = 40;

    /// Validates a name.
    pub fn new(name: &str) -> Result<Self> {
        let invalid = |reason| Error::invalid(tr("Projektname", "project name"), name, reason);
        if name.is_empty() || name.len() > Self::MAX_LEN {
            return Err(invalid(tr(
                "muss 1 bis 40 Zeichen lang sein",
                "must be 1 to 40 characters long",
            )));
        }
        if !name.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit()) {
            return Err(invalid(tr(
                "muss mit einem Kleinbuchstaben oder einer Ziffer beginnen",
                "must start with a lowercase letter or a digit",
            )));
        }
        if !name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        {
            return Err(invalid(tr(
                "darf nur Kleinbuchstaben, Ziffern und '-' enthalten",
                "may only contain lowercase letters, digits and '-'",
            )));
        }
        Ok(ProjectName(name.to_owned()))
    }

    /// Derives a name from a folder name, see [`ProjectName::slug`].
    pub fn derive(folder: &Path) -> Self {
        let raw = folder
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        Self::slug(&raw)
    }

    /// Derives a valid name from free text such as a folder name or a name
    /// the user typed: lowercase, German umlauts transliterated, everything
    /// else that is not allowed becomes `-`.
    pub fn slug(raw: &str) -> Self {
        let mut name = String::with_capacity(raw.len());
        for c in raw.chars().flat_map(char::to_lowercase) {
            match c {
                'a'..='z' | '0'..='9' => name.push(c),
                'ä' => name.push_str("ae"),
                'ö' => name.push_str("oe"),
                'ü' => name.push_str("ue"),
                'ß' => name.push_str("ss"),
                _ if !name.ends_with('-') => name.push('-'),
                _ => {}
            }
        }
        Self::shorten(&name, Self::MAX_LEN)
    }

    /// The name with `-<n>` appended, shortened so the result stays valid.
    /// Used when another project already has the derived name.
    pub fn with_suffix(&self, n: u32) -> Self {
        let suffix = format!("-{n}");
        let base = Self::shorten(&self.0, Self::MAX_LEN - suffix.len());
        ProjectName(format!("{}{suffix}", base.0))
    }

    fn shorten(name: &str, max: usize) -> Self {
        let trimmed = name.trim_matches('-');
        let cut = &trimmed[..trimmed.len().min(max)];
        let cut = cut.trim_end_matches('-');
        if cut.is_empty() {
            ProjectName("project".to_owned())
        } else {
            ProjectName(cut.to_owned())
        }
    }

    /// The name as a string.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Container running the agent.
    pub fn instance(&self) -> String {
        format!("hearth-{}", self.0)
    }

    /// Internal network of the instance.
    pub fn network(&self) -> String {
        format!("hearth-net-{}", self.0)
    }

    /// Egress gateway of the project; one per project because each has its
    /// own rules.
    pub fn gateway(&self) -> String {
        format!("hearth-gw-{}", self.0)
    }

    /// Short-lived container that installs harnesses into the tools volume,
    /// using this project's network and gateway.
    pub fn installer(&self) -> String {
        format!("hearth-install-{}", self.0)
    }

    /// Volume holding the agent's clone of the repository (`/workspace`).
    pub fn workspace_volume(&self) -> String {
        format!("hearth-ws-{}", self.0)
    }

    /// Volume holding the agent's home directory (caches, shell history).
    pub fn home_volume(&self) -> String {
        format!("hearth-home-{}", self.0)
    }

    /// Branch the agent commits to and that `hearth sync` brings home.
    pub fn agent_branch(&self) -> String {
        format!("agent/{}", self.0)
    }

    /// Volume holding a harness's own configuration and sessions (`persist`,
    /// pi's `~/.pi`) in this project. One per project: a shared volume let a
    /// hijacked agent read and change the sessions of every other project and
    /// plant extensions that would run there (security review H1, 4.11.).
    /// Every name starts with [`ProjectName::config_prefix`]; a harness name
    /// too long for podman's 63 characters is hashed.
    pub fn config_volume(&self, harness: &str) -> String {
        let plain = format!("{}{harness}", self.config_prefix());
        if plain.len() <= 63 {
            return plain;
        }
        // FNV-1a: stable across builds, enough to tell harnesses apart.
        let hash = harness.bytes().fold(0x811c_9dc5_u32, |hash, byte| {
            (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
        });
        format!("{}{hash:08x}", self.config_prefix())
    }

    /// Start of the names of this project's [`ProjectName::config_volume`]s;
    /// `_` never occurs in project or harness names.
    pub fn config_prefix(&self) -> String {
        format!("hearth-cfg-{}_", self.0)
    }
}

impl fmt::Display for ProjectName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // `pad` instead of `write_str`, so `{:<24}` in listings works.
        f.pad(&self.0)
    }
}

/// The root of the git repository containing `start`, i.e. the nearest
/// ancestor with a `.git` entry (a directory, or a file for worktrees).
pub fn find_repo_root(start: &Path) -> Option<PathBuf> {
    // The repository is not registered with the file guard yet; finding it
    // is what decides which folder will be.
    start
        .ancestors()
        .find(|dir| crate::files::probe(&dir.join(".git")).is_some())
        .map(Path::to_path_buf)
}

#[cfg(test)]
mod tests;

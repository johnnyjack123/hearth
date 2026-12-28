//! Work of an agent that deleting a project's volumes would lose: commits the
//! host never got and changes the agent did not commit. `hearth vmd clean`
//! (data of removed projects) and `hearth project remove` check for it
//! first and save it, with the user's consent, before anything goes.
//!
//! The check runs in a short-lived container of its own that mounts the
//! project's clone and home, so it works without the project's file, its
//! network or its instance.

use std::path::Path;

use crate::image::BASE_IMAGE;
use crate::project::ProjectName;
use crate::provider::{ContainerSpec, ExecSpec, Mount, MountSource, NetworkSpec, Provider};
use crate::sync::{HostRepo, MAX_OUT_BUNDLE_BYTES, WORKSPACE, sanitize};
use crate::{Error, PROJECT_LABEL, Result, tr};

/// Internal network of the check containers; they need no network at all.
const NETWORK: &str = "hearth-rescue";

/// Where the bundle is written: the home volume, `/tmp` is a small tmpfs.
const BUNDLE: &str = "/home/agent/.hearth-rescue.bundle";

/// Runs before each script, in `/workspace`. PATH is pinned because
/// `~/.local/bin` belongs to the agent. The clone's `.git/config` belongs
/// to the agent too: `core.fsmonitor`, filter drivers and hooks there are
/// programs git would start on `status`, `add` and `switch`. `hearth_pin_git`
/// overrides them with `GIT_CONFIG_*` (command-line scope, ahead of every
/// file; set without `eval`, a driver's name may hold `=` or quotes) and
/// runs again after a switch, since `includeIf "onbranch:…"` can add
/// drivers for the new branch (security review of 28.12., finding 1). The
/// system config stays: the image's `/etc/gitconfig` names the committer.
const GUARD: &str = r#"set -eu
export PATH=/usr/bin:/bin GIT_PAGER=cat
cd /workspace
hearth_pin() {
  export "GIT_CONFIG_KEY_$hearth_n=$1" "GIT_CONFIG_VALUE_$hearth_n=$2"
  hearth_n=$((hearth_n + 1))
}
hearth_pin_git() {
  unset GIT_CONFIG_COUNT
  hearth_n=0
  hearth_pin core.fsmonitor false
  hearth_pin core.hooksPath /dev/null
  hearth_pin submodule.recurse false
  hearth_pin diff.ignoreSubmodules dirty
  hearth_pin status.submoduleSummary false
  hearth_pin gc.auto 0
  hearth_pin maintenance.auto false
  hearth_pin commit.gpgSign false
  hearth_drivers="$(git config --name-only --get-regexp '^filter[.]' 2>/dev/null || true)"
  while IFS= read -r hearth_key; do
    [ -n "$hearth_key" ] || continue
    hearth_driver="${hearth_key#filter.}"
    hearth_driver="${hearth_driver%.*}"
    hearth_pin "filter.$hearth_driver.clean" ""
    hearth_pin "filter.$hearth_driver.smudge" ""
    hearth_pin "filter.$hearth_driver.process" ""
    hearth_pin "filter.$hearth_driver.required" false
  done <<HEARTH_EOF
$hearth_drivers
HEARTH_EOF
  export GIT_CONFIG_COUNT=$hearth_n
}
hearth_pin_git
"#;

/// Counts commits on branches (and a detached HEAD) that no `host/*`
/// branch contains, and uncommitted changes.
const CHECK_SCRIPT: &str = r#"if [ ! -e .git ]; then echo "result=no-workspace"; exit 0; fi
echo "commits=$(git rev-list --count --branches HEAD --not --remotes=host)"
echo "changes=$(git status --porcelain=v1 --untracked-files=normal --ignore-submodules=dirty | wc -l)"
echo "head=$(git rev-parse --verify --quiet HEAD || true)"
echo "result=ok"
"#;

/// Commits uncommitted changes (on a new branch if HEAD is detached) and
/// bundles every branch to `$1`, complete, so the bundle can be cloned
/// anywhere. Hooks stay off: they belong to the agent.
const SAVE_SCRIPT: &str = r#"out="$1"
if [ -n "$(git status --porcelain=v1 --untracked-files=normal --ignore-submodules=dirty)" ]; then
  if [ -z "$(git branch --show-current)" ]; then
    git switch --quiet -c hearth-gesichert
    hearth_pin_git
  fi
  git add -A
  git commit --quiet --no-verify \
    -m "Nicht committete Änderungen, gesichert von hearth vor dem Löschen"
fi
rm -f "$out"
git bundle create --quiet "$out" --branches
echo "result=written"
"#;

/// `script` behind [`GUARD`], as it runs in the container.
fn guarded(script: &str) -> String {
    format!("{GUARD}{script}")
}

/// What a project's clone holds that the host does not have.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unsaved {
    /// Commits no branch of the host contains.
    pub commits: u32,
    /// Files changed or added but not committed.
    pub changes: u32,
}

impl Unsaved {
    /// Whether anything would be lost.
    pub fn any(&self) -> bool {
        self.commits > 0 || self.changes > 0
    }
}

/// What the project's clone holds that the host lacks; `None` if it has no
/// clone. Needs the base image.
pub fn unsaved(provider: &dyn Provider, name: &ProjectName) -> Result<Option<Unsaved>> {
    with_container(provider, name, |container| {
        unsaved_in(provider, container, None)
    })
}

/// [`unsaved`] in a container that runs already, such as the project's
/// instance after a reply. Its `host/*` branches show the user's state as of
/// the session's start; with `host`, commits the user's checked-out branch
/// has meanwhile (merged in a terminal) count as saved.
pub fn unsaved_in(
    provider: &dyn Provider,
    container: &str,
    host: Option<&HostRepo>,
) -> Result<Option<Unsaved>> {
    Ok(unsaved_at(provider, container, host)?.map(|(unsaved, _)| unsaved))
}

/// [`unsaved_in`] with the commit the clone's `HEAD` is on (empty without
/// one), to see later whether the user's folder has it by then. It comes
/// from the container: only [`HostRepo::contains`] should read it.
pub fn unsaved_at(
    provider: &dyn Provider,
    container: &str,
    host: Option<&HostRepo>,
) -> Result<Option<(Unsaved, String)>> {
    let output = run(provider, container, CHECK_SCRIPT, &[])?;
    match value(&output, "result") {
        Some("no-workspace") => Ok(None),
        Some("ok") => {
            let count = |key| {
                value(&output, key)
                    .and_then(|n| n.trim().parse().ok())
                    .ok_or_else(|| unexpected(&output))
            };
            let mut commits = count("commits")?;
            let head = value(&output, "head").unwrap_or_default().trim();
            if commits > 0 && host.is_some_and(|host| host.contains(head).unwrap_or(false)) {
                commits = 0;
            }
            let unsaved = Unsaved {
                commits,
                changes: count("changes")?,
            };
            Ok(Some((unsaved, head.to_owned())))
        }
        _ => Err(unexpected(&output)),
    }
}

/// Commits what is uncommitted in the project's clone and writes all its
/// branches as a git bundle to `target` on the host.
pub fn save(provider: &dyn Provider, name: &ProjectName, target: &Path) -> Result<()> {
    with_container(provider, name, |container| {
        let output = run(provider, container, SAVE_SCRIPT, &[BUNDLE])?;
        if value(&output, "result") != Some("written") {
            return Err(unexpected(&output));
        }
        provider.copy_out(container, BUNDLE, target, MAX_OUT_BUNDLE_BYTES)
    })
}

/// Runs `work` with a short-lived container that mounts the project's clone
/// and home, and removes it afterwards. Hardened like an instance, in an
/// internal network with nothing else in it.
fn with_container<T>(
    provider: &dyn Provider,
    name: &ProjectName,
    work: impl FnOnce(&str) -> Result<T>,
) -> Result<T> {
    provider.ensure_network(&NetworkSpec {
        name: NETWORK.to_owned(),
        internal: true,
        ..NetworkSpec::default()
    })?;
    let container = format!("hearth-rescue-{name}");
    provider.remove_container(&container)?;
    let volume = |source: String, target: &str| Mount {
        source: MountSource::Volume(source),
        target: target.to_owned(),
        read_only: false,
    };
    provider.create_container(&ContainerSpec {
        name: container.clone(),
        image: BASE_IMAGE.tag.to_owned(),
        network: NETWORK.to_owned(),
        mounts: vec![
            volume(name.workspace_volume(), WORKSPACE),
            volume(name.home_volume(), crate::config::AGENT_HOME),
        ],
        labels: [(PROJECT_LABEL.to_owned(), name.to_string())].into(),
        workdir: Some(WORKSPACE.to_owned()),
        ..ContainerSpec::default()
    })?;
    let result = provider
        .start_container(&container)
        .and_then(|()| work(&container));
    let removed = provider.remove_container(&container);
    let value = result?;
    removed.map(|()| value)
}

fn run(provider: &dyn Provider, container: &str, script: &str, args: &[&str]) -> Result<String> {
    let mut command = vec![
        "/bin/sh".to_owned(),
        "-c".to_owned(),
        guarded(script),
        "hearth-rescue".to_owned(),
    ];
    command.extend(args.iter().map(|a| (*a).to_owned()));
    let output = provider.exec_output(&ExecSpec {
        container: container.to_owned(),
        command,
        workdir: Some(WORKSPACE.to_owned()),
        // The agent's ~/.gitconfig must not steer git here.
        env: [
            ("GIT_CONFIG_GLOBAL".to_owned(), "/dev/null".to_owned()),
            ("GIT_TERMINAL_PROMPT".to_owned(), "0".to_owned()),
        ]
        .into(),
        ..ExecSpec::default()
    })?;
    if output.code != 0 {
        return Err(Error::Sync(tr!(
            "Git im Container ist fehlgeschlagen (Exit-Code {}): {}",
            "Git in the container failed (exit code {}): {}",
            output.code,
            sanitize(output.stderr.trim())
        )));
    }
    Ok(output.stdout)
}

/// Value of the last `key=value` line; the container's output is untrusted.
fn value<'a>(output: &'a str, key: &str) -> Option<&'a str> {
    output
        .lines()
        .rev()
        .find_map(|line| line.strip_prefix(key)?.strip_prefix('='))
}

fn unexpected(output: &str) -> Error {
    Error::Sync(tr!(
        "Unerwartete Ausgabe aus dem Container: {}",
        "Unexpected output from the container: {}",
        sanitize(output.trim())
    ))
}

#[cfg(test)]
mod tests;

//! `hearth restore`: work of agents that hearth saved as a git bundle before
//! it deleted a sandbox (`hearth project remove`, `hearth vmd clean`,
//! `hearth uninstall`) comes back into a repository through the same check
//! as `hearth merge`. The plain `git fetch` the messages recommended before
//! took the agent's work in unchecked: hooks, build scripts and agent
//! instructions included (review of 1.12., finding 50).

use std::io::IsTerminal as _;
use std::path::Path;

use anyhow::{Context as _, bail};
use hearth_core::config::ConfigDir;
use hearth_core::files;
use hearth_core::lang::tr;
use hearth_core::sync::{BundleHeader, HostRepo, ImportOutcome, sanitize};
use hearth_core::tr;

use crate::{review, run};

/// Where restored branches go: beside the user's own, never over them.
const PREFIX: &str = "gesichert/";

/// What `hearth restore` was asked to do.
pub struct Restore<'a> {
    /// The bundle hearth saved.
    pub bundle: &'a Path,
    /// The bundle's branch to bring back; see [`pick_branch`].
    pub branch: Option<&'a str>,
    /// Take it over despite severe findings.
    pub ignore_findings: bool,
    /// Merge after the check; without, only fetch and check.
    pub merge: bool,
}

/// `hearth restore` in the repository of the current folder.
pub fn restore(config: &ConfigDir, request: &Restore<'_>) -> anyhow::Result<bool> {
    let interactive = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    // fsguard: allow(only the path of the working folder; nothing is read there)
    let cwd = std::env::current_dir().context(tr("Aktueller Ordner", "Current folder"))?;
    let Some(root) = hearth_core::project::find_repo_root(&cwd) else {
        bail!(tr!(
            "{} liegt in keinem Git-Repository. Bitte im Ordner des Projekts aufrufen",
            "{} is in no Git repository. Please run it in the project's folder",
            cwd.display()
        ));
    };
    restore_in(config, &root, request, interactive)
}

/// [`restore`] in the repository at `root`; asks about severe findings
/// only if `interactive`.
fn restore_in(
    config: &ConfigDir,
    root: &Path,
    request: &Restore<'_>,
    interactive: bool,
) -> anyhow::Result<bool> {
    let repo = HostRepo::open(root)?;
    // Absolute, so git never takes the name for an option.
    let bundle = std::path::absolute(request.bundle)
        .with_context(|| tr!("{} lesen", "reading {}", request.bundle.display()))?;
    // The user named the bundle: readable while hearth reads its header.
    let _grant = files::readable(&bundle)
        .map_err(|e| files::error(tr!("{} lesen", "reading {}", bundle.display()), e))?;
    let header = BundleHeader::read(&bundle)?;
    let from = pick_branch(&header, request.branch)?;
    let branch = format!("{PREFIX}{from}");
    let shown = sanitize(&branch);
    match repo.import_bundle_as(&bundle, &from, &branch, true)? {
        ImportOutcome::NeedsFullBundle => bail!(tr(
            "Das Bundle baut auf Commits auf, die diesem Repository fehlen. Ist es das Repository des Projekts?",
            "The bundle builds on commits this repository lacks. Is this the project's repository?"
        )),
        ImportOutcome::Unchanged => println!(
            "{}",
            tr!(
                "{shown} steht schon auf dem Stand des Bundles.",
                "{shown} is at the bundle's state already."
            )
        ),
        ImportOutcome::Updated { commits, .. } => println!(
            "{}",
            tr!(
                "Aus dem Bundle geholt als {shown}, {commits} Commit(s), die sonst kein Branch hat.",
                "Fetched from the bundle as {shown}, {commits} commit(s) no other branch has."
            )
        ),
    }
    let again = format!(
        "hearth restore \"{}\"{}",
        sanitize(&bundle.display().to_string()),
        request
            .branch
            .map(|b| format!(" --branch {}", sanitize(b)))
            .unwrap_or_default()
    );
    if !request.merge {
        let Some(commit) = repo.branch_commit(&branch)? else {
            bail!(tr!("{shown} fehlt", "{shown} is missing"));
        };
        if review::check(config, &repo, &shown, &commit)?.is_none() {
            println!(
                "{}",
                tr(
                    "Das Bundle bringt nichts, was der aktuelle Branch nicht schon hat.",
                    "The bundle brings nothing the current branch lacks."
                )
            );
            return Ok(true);
        }
        println!(
            "{}",
            tr!(
                "Nicht übernommen (--no-merge). Nach eigener Prüfung: {again}",
                "Not taken over (--no-merge). After checking yourself: {again}"
            )
        );
        return Ok(true);
    }
    let Some(commit) = review::approve_on(
        config,
        &repo,
        &branch,
        request.ignore_findings,
        &again,
        interactive,
    )?
    else {
        return Ok(false);
    };
    run::print_merge(&repo, &branch, &commit)
        .map(|_| true)
        .context(tr("Übernehmen", "Taking over"))
}

/// The bundle's branch to bring back: `wanted`, else the only `agent/…`
/// branch (the agent's work), else the only branch. Others need `--branch`.
fn pick_branch(header: &BundleHeader, wanted: Option<&str>) -> anyhow::Result<String> {
    let branches: Vec<&str> = header
        .refs
        .iter()
        .filter_map(|(_, name)| name.strip_prefix("refs/heads/"))
        .collect();
    let list = || {
        branches
            .iter()
            .map(|b| sanitize(b))
            .collect::<Vec<_>>()
            .join(", ")
    };
    if let Some(wanted) = wanted {
        if branches.contains(&wanted) {
            return Ok(wanted.to_owned());
        }
        bail!(tr!(
            "Das Bundle hat keinen Branch {}. Es hat: {}",
            "The bundle has no branch {}. It has: {}",
            sanitize(wanted),
            list()
        ));
    }
    let agents: Vec<&str> = branches
        .iter()
        .copied()
        .filter(|b| b.starts_with("agent/"))
        .collect();
    let chosen = match (agents.as_slice(), branches.as_slice()) {
        ([one], _) | ([], [one]) => *one,
        (_, []) => bail!(tr(
            "Das Bundle enthält keinen Branch",
            "The bundle holds no branch"
        )),
        _ => bail!(tr!(
            "Das Bundle enthält mehrere Branches ({}); bitte einen mit --branch wählen",
            "The bundle holds several branches ({}); please choose one with --branch",
            list()
        )),
    };
    if branches.len() > 1 {
        println!(
            "{}",
            tr!(
                "Branches im Bundle: {}; geholt wird {} (andere mit --branch).",
                "Branches in the bundle: {}; fetching {} (others with --branch).",
                list(),
                sanitize(chosen)
            )
        );
    }
    Ok(chosen.to_owned())
}

#[cfg(test)]
mod tests;

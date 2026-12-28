//! Git operations on the host repository.
//!
//! Everything that arrives from the container is untrusted: the agent controls
//! the bundle contents and every file of the merged tree. Therefore every git
//! call here runs with hooks disabled (a repository whose `core.hooksPath`
//! points into the working tree, e.g. husky, would otherwise run agent-written
//! scripts right after a merge), without fsmonitor and submodule recursion,
//! and with object checks on fetch (ARCHITECTURE.md §3.6).

use std::env;
use std::io::{Read, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use super::bundle::{BundleHeader, valid_branch_name};
use crate::files;
use crate::lang::tr;
use crate::paths::{find_on_path, local_data_dir};
use crate::{Error, Result, tr};

/// A git repository on the host.
#[derive(Debug, Clone)]
pub struct HostRepo {
    path: PathBuf,
    git: PathBuf,
    no_hooks: PathBuf,
}

/// Result of [`HostRepo::import_bundle`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImportOutcome {
    /// The branch was created or moved to the bundle's commit.
    Updated {
        /// Previous commit, `None` if the branch is new.
        from: Option<String>,
        /// New commit.
        to: String,
        /// Commits on the branch that no other local branch has.
        commits: u32,
    },
    /// The branch already pointed at the bundle's commit.
    Unchanged,
    /// The bundle builds on commits the host does not have (e.g. after the
    /// user rewrote history); the container must send a full bundle.
    NeedsFullBundle,
}

/// Result of [`HostRepo::merge`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MergeOutcome {
    /// Everything on the agent branch is already in the current branch.
    UpToDate,
    /// The current branch was fast-forwarded.
    FastForward {
        /// Commits gained.
        commits: u32,
    },
    /// A merge commit was created.
    Merged {
        /// Commits gained from the agent branch.
        commits: u32,
    },
    /// The merge would conflict; nothing was changed.
    Conflict {
        /// Files that would conflict.
        files: Vec<String>,
    },
}

/// Result of [`HostRepo::incoming`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Incoming {
    /// Changed files.
    pub files: Vec<IncomingFile>,
    /// Whether the patch was longer than allowed and cut off.
    pub truncated: bool,
    /// Hook folders the repository's git configuration names
    /// (`core.hooksPath`), lower case with a trailing `/`, relative to the
    /// repository; files there run with git commands.
    pub hook_dirs: Vec<String>,
}

/// A file a merge would change.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IncomingFile {
    /// Path in the repository, `/`-separated.
    pub path: String,
    /// git's status letter: `A`dded, `M`odified, `D`eleted, `T`ype changed.
    pub status: char,
    /// Mode before, e.g. `100644`; `000000` for new files.
    pub old_mode: String,
    /// Mode after: `100755` executable, `120000` symlink, `160000`
    /// submodule; `000000` for deleted files.
    pub new_mode: String,
    /// Whether git treats the content as binary.
    pub binary: bool,
    /// Added lines with their line number in the new file. For a symlink
    /// the one line is its target.
    pub added: Vec<(u32, String)>,
    /// Object id of the old content (zeros for new files).
    pub old_blob: String,
    /// Object id of the new content (zeros for deleted files).
    pub new_blob: String,
    /// Whole old and new text of manifests whose meaning spans lines
    /// (`package.json`), for checks that must not depend on line breaks.
    pub texts: Option<FileTexts>,
}

/// Old and new content of a file, for structured checks.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FileTexts {
    /// Before the merge; `None` for a new file.
    pub old: Option<String>,
    /// After the merge.
    pub new: String,
}

/// Files whose whole text the review reads (see [`IncomingFile::texts`]).
const STRUCTURED_FILES: &[&str] = &["package.json"];

/// Largest file read whole for a structured check.
const MAX_STRUCTURED_BYTES: u64 = 1 << 20;

/// Parses `git diff --raw -z --no-renames`.
fn parse_raw_diff(raw: &str) -> Vec<IncomingFile> {
    let mut files = Vec::new();
    let mut parts = raw.split('\0');
    while let Some(header) = parts.next() {
        let Some(header) = header.strip_prefix(':') else {
            continue;
        };
        let Some(path) = parts.next() else {
            break;
        };
        let fields: Vec<&str> = header.split(' ').collect();
        if fields.len() < 5 {
            continue;
        }
        files.push(IncomingFile {
            path: path.to_owned(),
            status: fields[4].chars().next().unwrap_or('M'),
            old_mode: fields[0].to_owned(),
            new_mode: fields[1].to_owned(),
            old_blob: fields[2].to_owned(),
            new_blob: fields[3].to_owned(),
            ..IncomingFile::default()
        });
    }
    files
}

/// Undoes git's C-style quoting of unusual paths (`"a\tb"`).
fn unquote(path: &str) -> String {
    let Some(inner) = path.strip_prefix('"').and_then(|p| p.strip_suffix('"')) else {
        return path.to_owned();
    };
    let mut bytes = Vec::new();
    let mut chars = inner.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            let mut buffer = [0u8; 4];
            bytes.extend_from_slice(c.encode_utf8(&mut buffer).as_bytes());
            continue;
        }
        match chars.next() {
            Some('n') => bytes.push(b'\n'),
            Some('t') => bytes.push(b'\t'),
            Some(d @ '0'..='7') => {
                let mut value = d.to_digit(8).unwrap_or(0);
                for _ in 0..2 {
                    if let Some(next) = chars.peek().and_then(|c| c.to_digit(8)) {
                        value = value * 8 + next;
                        chars.next();
                    }
                }
                bytes.push(value as u8);
            }
            Some(other) => {
                let mut buffer = [0u8; 4];
                bytes.extend_from_slice(other.encode_utf8(&mut buffer).as_bytes());
            }
            None => {}
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Marks the files `git diff --numstat -z` reports as binary (`-\t-\t`).
/// Read from there, not from "Binary files a/x and b/y differ" in the
/// patch: a file named `p and b/Makefile` made that line name the wrong file
/// (review of 1.12., finding 2).
fn apply_numstat(files: &mut [IncomingFile], numstat: &str) {
    for record in numstat.split('\0') {
        let mut fields = record.splitn(3, '\t');
        let (Some(added), Some(removed), Some(path)) =
            (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        if added == "-"
            && removed == "-"
            && let Some(file) = files.iter_mut().find(|file| file.path == path)
        {
            file.binary = true;
        }
    }
}

/// Line counts of a hunk header `@@ -a,b +c,d @@`: where the new lines
/// start, how many lines go and how many come. A missing count is 1.
fn hunk_range(header: &str) -> Option<(u32, u32, u32)> {
    let mut parts = header.split(' ');
    let old = parts.next()?.strip_prefix('-')?;
    let new = parts.next()?.strip_prefix('+')?;
    let count = |range: &str| -> Option<(u32, u32)> {
        match range.split_once(',') {
            Some((start, count)) => Some((start.parse().ok()?, count.parse().ok()?)),
            None => Some((range.parse().ok()?, 1)),
        }
    };
    let (_, removed) = count(old)?;
    let (start, added) = count(new)?;
    Some((start, removed, added))
}

/// Adds the added lines of a `-U0` patch to `files`. Inside a hunk every
/// line is content, however it looks: the hunk header says how many lines
/// follow. An added line `++ b/x` reads as `+++ b/x` and used to switch the
/// rest of the file off (review of 1.12., finding 2).
fn apply_patch(files: &mut [IncomingFile], patch: &str) {
    let mut current: Option<usize> = None;
    let mut line_no = 0u32;
    let mut removed_left = 0u32;
    let mut added_left = 0u32;
    let find = |files: &[IncomingFile], path: &str| files.iter().position(|f| f.path == path);
    for line in patch.lines() {
        if removed_left > 0 || added_left > 0 {
            if added_left > 0
                && let Some(text) = line.strip_prefix('+')
            {
                added_left -= 1;
                if let Some(index) = current {
                    files[index].added.push((line_no, text.to_owned()));
                }
                line_no += 1;
                continue;
            }
            if removed_left > 0 && line.starts_with('-') {
                removed_left -= 1;
                continue;
            }
            if line.starts_with('\\') {
                // "\ No newline at end of file"
                continue;
            }
            // Not what the header announced: the patch is cut off or odd.
            removed_left = 0;
            added_left = 0;
        }
        if line.starts_with("diff --git ") {
            current = None;
        } else if let Some(path) = line.strip_prefix("+++ ") {
            // git appends a tab when the name contains a space.
            let path = unquote(path.trim_end_matches('\t'));
            current = path.strip_prefix("b/").and_then(|p| find(files, p));
        } else if let Some(hunk) = line.strip_prefix("@@ ") {
            match hunk_range(hunk) {
                Some((start, removed, added)) => {
                    line_no = start;
                    removed_left = removed;
                    added_left = added;
                }
                None => current = None,
            }
        }
    }
}

/// Whether `rev` is a full object id. Checks and merges name commits this
/// way, never by branch: a branch can move between the two.
fn is_object_id(rev: &str) -> bool {
    matches!(rev.len(), 40 | 64) && rev.bytes().all(|b| b.is_ascii_hexdigit())
}

impl HostRepo {
    /// Opens the repository at `path` using git from `HEARTH_GIT` or `PATH`.
    pub fn open(path: &Path) -> Result<Self> {
        let git = find_git()?;
        let no_hooks = local_data_dir()?.join("git-no-hooks");
        files::ensure_dir(&no_hooks)
            .map_err(|e| files::error(tr!("{} anlegen", "creating {}", no_hooks.display()), e))?;
        let repo = HostRepo {
            path: path.to_owned(),
            git,
            no_hooks,
        };
        if !repo.output(&["rev-parse", "--git-dir"])?.status.success() {
            return Err(Error::Sync(tr!(
                "{} ist kein Git-Repository",
                "{} is not a Git repository",
                path.display()
            )));
        }
        Ok(repo)
    }

    /// Root of the repository.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Tracked files with changes nobody committed, as their paths
    /// (sanitized for display). The agent only ever gets commits, so it works
    /// without these, and a merge refuses to run over them.
    pub fn uncommitted(&self) -> Result<Vec<String>> {
        let status = self.run("status", &["status", "--porcelain", "--untracked-files=no"])?;
        Ok(status
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| super::sanitize(line.get(3..).unwrap_or(line)))
            .collect())
    }

    /// Writes what the agent works on into a bundle for the container: `HEAD`
    /// with its branch, `agent_branch` if it exists (a new clone continues
    /// it) and the tags in `HEAD`'s history (`git describe` in builds).
    /// Other branches, tags elsewhere, remote-tracking refs and the stash
    /// stay on the host: whoever steers the agent, a web chat too, must not
    /// read work the user keeps apart (client review of 10.11., finding 2).
    pub fn export_bundle(&self, target: &Path, agent_branch: &str) -> Result<()> {
        if self.rev_parse("HEAD")?.is_none() {
            return Err(Error::Sync(tr!(
                "{} hat noch keine Commits. Der Agent braucht mindestens einen Commit als Ausgangspunkt",
                "{} has no commits yet. The agent needs at least one commit to start from",
                self.path.display()
            )));
        }
        let mut refs = vec!["HEAD".to_owned()];
        refs.extend(
            self.current_branch()?
                .map(|branch| format!("refs/heads/{branch}")),
        );
        let agent = format!("refs/heads/{agent_branch}");
        if self.rev_parse(&agent)?.is_some() && !refs.contains(&agent) {
            refs.push(agent);
        }
        let tags = self.run(
            "tag --merged",
            &[
                "for-each-ref",
                "--merged=HEAD",
                "--format=%(refname)",
                "refs/tags",
            ],
        )?;
        refs.extend(
            tags.lines()
                .filter(|line| !line.is_empty())
                .map(str::to_owned),
        );
        // Through stdin: a repository may have more tags than a Windows
        // command line takes.
        let mut input = refs.join("\n");
        input.push('\n');
        let target = target.to_string_lossy();
        self.run_with_input(
            "bundle create",
            &["bundle", "create", "--quiet", &target, "--stdin"],
            &input,
        )?;
        Ok(())
    }

    /// Moves `refs/heads/<branch>` to the commit in the bundle.
    ///
    /// Only fast-forwards unless `force` is set, and never while the branch is
    /// checked out, because the working tree would silently go stale. The
    /// update is a compare-and-swap against the value read before the fetch.
    pub fn import_bundle(&self, bundle: &Path, branch: &str, force: bool) -> Result<ImportOutcome> {
        self.import_bundle_as(bundle, branch, branch, force)
    }

    /// Like [`HostRepo::import_bundle`], but the bundle's branch `from`
    /// lands as the local branch `branch`: work hearth saved from a sandbox
    /// comes back beside the user's branches, never over them (`hearth
    /// restore`).
    ///
    /// The bundle comes from the agent. No name in it reaches git: the fetch
    /// asks for the object id alone, so it only adds objects, and `branch`
    /// is the one ref that moves (security review of 28.12., finding 1).
    pub fn import_bundle_as(
        &self,
        bundle: &Path,
        from: &str,
        branch: &str,
        force: bool,
    ) -> Result<ImportOutcome> {
        for name in [from, branch] {
            if !valid_branch_name(name) {
                return Err(Error::Sync(tr!(
                    "Ungültiger Branch-Name {}",
                    "Invalid branch name {}",
                    super::sanitize(name)
                )));
            }
        }
        let header = BundleHeader::read(bundle)?;
        if !self.missing_objects(&header.prerequisites)?.is_empty() {
            return Ok(ImportOutcome::NeedsFullBundle);
        }
        let new = header
            .branch(from)
            .ok_or_else(|| {
                Error::Sync(tr!(
                    "Das Bundle enthält den Branch {} nicht",
                    "The bundle does not contain the branch {}",
                    super::sanitize(from)
                ))
            })?
            .to_owned();
        let reference = format!("refs/heads/{branch}");
        let old = self.rev_parse(&reference)?;
        if old.as_deref() == Some(new.as_str()) {
            return Ok(ImportOutcome::Unchanged);
        }
        if self.checked_out(&reference)? {
            return Err(Error::Sync(tr!(
                "{branch} ist auf dem Host ausgecheckt. Bitte erst auf einen anderen Branch wechseln",
                "{branch} is checked out on the host. Please switch to another branch first"
            )));
        }

        // Objects only, asked for by their id: a refspec from the bundle's
        // names could move any ref of the user's (`x:refs/heads/main`).
        // The ref is updated below after the checks.
        let bundle_path = bundle.to_string_lossy();
        self.run(
            "fetch",
            &[
                "fetch",
                "--quiet",
                "--no-tags",
                "--no-write-fetch-head",
                "--end-of-options",
                &bundle_path,
                &new,
            ],
        )?;
        if let Some(old) = &old
            && !force
            && !self.is_ancestor(old, &new)?
        {
            return Err(Error::Sync(tr!(
                "{branch} wurde im Container umgeschrieben (kein Fast-Forward von {} auf {}). \
                 `hearth sync --force` übernimmt den Stand des Containers",
                "{branch} was rewritten in the container (no fast-forward from {} to {}). \
                 `hearth sync --force` takes over the container's state",
                short(old),
                short(&new)
            )));
        }
        self.run(
            "update-ref",
            &[
                "update-ref",
                "-m",
                "hearth sync",
                &reference,
                &new,
                old.as_deref().unwrap_or(""),
            ],
        )?;
        // With --branches, --exclude takes the name without refs/heads/.
        let others = format!("--exclude={branch}");
        let commits = self.count(&[&reference, "--not", &others, "--branches"])?;
        Ok(ImportOutcome::Updated {
            from: old,
            to: new,
            commits,
        })
    }

    /// Merges `commit`, the state of `branch` that was checked, into the
    /// current branch. Whatever reached `branch` after the check stays out:
    /// merging the branch by name took in commits nobody checked (review of
    /// 1.12., finding 4).
    ///
    /// Refuses (with [`Error::Sync`]) on a detached HEAD, a merge or rebase in
    /// progress, or uncommitted changes to tracked files; the user's work is
    /// never touched. Conflicts are detected with a dry run (`merge-tree`)
    /// first, so a conflicting merge leaves the repository as it was.
    pub fn merge(&self, branch: &str, commit: &str) -> Result<MergeOutcome> {
        if !is_object_id(commit) {
            return Err(Error::Sync(tr!(
                "Ungültiger Commit für den Merge: {}",
                "Invalid commit for the merge: {}",
                super::sanitize(commit)
            )));
        }
        let current = self
            .run(
                "symbolic-ref",
                &["symbolic-ref", "--quiet", "--short", "HEAD"],
            )
            .map_err(|_| {
                Error::Sync(
                    tr(
                        "HEAD ist kein Branch (detached). Bitte einen Branch auschecken",
                        "HEAD is not a branch (detached). Please check out a branch",
                    )
                    .to_owned(),
                )
            })?
            .trim()
            .to_owned();
        if current == branch {
            return Err(Error::Sync(tr!(
                "{branch} ist selbst ausgecheckt. Bitte den Ziel-Branch auschecken",
                "{branch} itself is checked out. Please check out the target branch"
            )));
        }
        let reference = format!("refs/heads/{branch}");
        if self.rev_parse(&reference)?.is_none() {
            return Err(Error::Sync(tr!(
                "{branch} existiert noch nicht. Erst `hearth sync` ausführen",
                "{branch} does not exist yet. Run `hearth sync` first"
            )));
        }
        if !self.is_ancestor(commit, &reference)? {
            return Err(Error::Sync(tr!(
                "Der geprüfte Stand gehört nicht mehr zu {branch}. Bitte erneut prüfen",
                "The checked state is no longer part of {branch}. Please check again"
            )));
        }
        for pending in ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"] {
            if self.rev_parse(pending)?.is_some() {
                return Err(Error::Sync(tr!(
                    "Im Repository läuft noch eine Operation ({pending}). Bitte erst abschließen",
                    "An operation is still in progress in the repository ({pending}). Please finish it first"
                )));
            }
        }
        for dir in ["rebase-merge", "rebase-apply"] {
            let path = self.run("rev-parse", &["rev-parse", "--git-path", dir])?;
            // The repository is the user's, not a folder hearth registers;
            // this only looks whether git left the folder there.
            if files::probe(&self.path.join(path.trim())).is_some() {
                return Err(Error::Sync(
                    tr(
                        "Im Repository läuft noch ein Rebase. Bitte erst abschließen",
                        "A rebase is still in progress in the repository. Please finish it first",
                    )
                    .to_owned(),
                ));
            }
        }
        let dirty = self.uncommitted()?;
        if !dirty.is_empty() {
            // Says where: the folder on this computer, not the agent's copy,
            // which was taken for the culprit (4.11., changes left there for months).
            let count = dirty.len();
            let files = file_list(&dirty, 3);
            return Err(Error::Sync(tr!(
                "Uncommittete Änderungen an {count} Datei(en) im Projektordner auf diesem Rechner \
                 ({path}): {files}. Bitte dort erst committen oder stashen, die Harness fasst sie \
                 nicht an",
                "Uncommitted changes to {count} file(s) in the project folder on this computer \
                 ({path}): {files}. Please commit or stash them there first, hearth does not \
                 touch them",
                path = self.path.display()
            )));
        }

        if self.is_ancestor(commit, "HEAD")? {
            return Ok(MergeOutcome::UpToDate);
        }
        let commits = self.count(&[&format!("HEAD..{commit}")])?;
        if self.is_ancestor("HEAD", commit)? {
            self.run_unfiltered("merge", &["merge", "--quiet", "--ff-only", commit])?;
            return Ok(MergeOutcome::FastForward { commits });
        }

        let dry_run = self.output(&[
            "merge-tree",
            "--write-tree",
            "--name-only",
            "--no-messages",
            "HEAD",
            commit,
        ])?;
        match dry_run.status.code() {
            Some(0) => {
                let message = format!("Merge branch '{branch}'");
                self.run_unfiltered(
                    "merge",
                    &["merge", "--quiet", "--no-edit", "-m", &message, commit],
                )?;
                Ok(MergeOutcome::Merged { commits })
            }
            // Exit code 1: conflicts. Line 1 is the tree id, then file names.
            Some(1) => Ok(MergeOutcome::Conflict {
                files: String::from_utf8_lossy(&dry_run.stdout)
                    .lines()
                    .skip(1)
                    .filter(|line| !line.is_empty())
                    .map(str::to_owned)
                    .collect(),
            }),
            _ => Err(git_error("merge-tree", &dry_run)),
        }
    }

    /// Whether the local branch exists.
    pub fn branch_exists(&self, branch: &str) -> Result<bool> {
        Ok(self.rev_parse(&format!("refs/heads/{branch}"))?.is_some())
    }

    /// Commit the local branch points at, if it exists.
    pub fn branch_commit(&self, branch: &str) -> Result<Option<String>> {
        self.rev_parse(&format!("refs/heads/{branch}"))
    }

    /// Commit of `HEAD`, if there is one.
    pub fn head_commit(&self) -> Result<Option<String>> {
        self.rev_parse("HEAD")
    }

    /// Whether the checked-out branch contains `commit` (a full hex id; it
    /// comes from the container, so anything else is simply not contained).
    pub fn contains(&self, commit: &str) -> Result<bool> {
        let id = matches!(commit.len(), 40 | 64) && commit.bytes().all(|b| b.is_ascii_hexdigit());
        if !id {
            return Ok(false);
        }
        let output = self.output(&["merge-base", "--is-ancestor", commit, "HEAD"])?;
        Ok(output.status.success())
    }

    /// Commits on `branch` that the checked-out branch does not have.
    pub fn commits_ahead(&self, branch: &str) -> Result<u32> {
        self.count(&[&format!("HEAD..refs/heads/{branch}")])
    }

    /// Name of the checked-out branch; `None` on a detached HEAD.
    pub fn current_branch(&self) -> Result<Option<String>> {
        let output = self.output(&["symbolic-ref", "--quiet", "--short", "HEAD"])?;
        Ok(output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned()))
    }

    /// Moves `refs/heads/<branch>` from `expected` to `new`, e.g. the agent
    /// branch to the merged state. Fails if the branch moved meanwhile or is
    /// checked out.
    pub fn set_branch(&self, branch: &str, new: &str, expected: &str) -> Result<()> {
        let reference = format!("refs/heads/{branch}");
        if self.checked_out(&reference)? {
            return Err(Error::Sync(tr!(
                "{branch} ist auf dem Host ausgecheckt und bleibt deshalb, wie er ist",
                "{branch} is checked out on the host and therefore stays as it is"
            )));
        }
        self.run(
            "update-ref",
            &["update-ref", "-m", "hearth", &reference, new, expected],
        )?;
        Ok(())
    }

    /// What merging `commit` would bring in: everything changed in it since
    /// its merge base with HEAD, with the added lines of text files. At most
    /// `max_patch_bytes` of patch are read. Diff drivers and textconv stay
    /// off, so a `.gitattributes` from the agent cannot choose programs to
    /// run here. Attributes come from the empty tree: an agent's
    /// `* -diff`, once merged, made every later diff "binary" and the
    /// review blind (security review H2). Prefixes are fixed: the user's
    /// `diff.noprefix` left every added line unassigned (review of 1.12.,
    /// finding 20).
    ///
    /// `commit` is a full object id, the one a merge takes afterwards.
    pub fn incoming(&self, commit: &str, max_patch_bytes: usize) -> Result<Incoming> {
        if !is_object_id(commit) {
            return Err(Error::Sync(tr!(
                "Ungültiger Commit für die Prüfung: {}",
                "Invalid commit for the check: {}",
                super::sanitize(commit)
            )));
        }
        let range = format!("HEAD...{commit}");
        let common = [
            "--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904",
            "-c",
            "core.quotePath=false",
            "-c",
            "diff.noprefix=false",
            "-c",
            "diff.mnemonicPrefix=false",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--no-relative",
            "--src-prefix=a/",
            "--dst-prefix=b/",
        ];
        let mut raw_args = common.to_vec();
        raw_args.extend(["--raw", "-z", "--abbrev=40", &range]);
        let raw = self.run("diff --raw", &raw_args)?;
        let mut files = parse_raw_diff(&raw);
        let mut numstat_args = common.to_vec();
        numstat_args.extend(["--numstat", "-z", &range]);
        apply_numstat(&mut files, &self.run("diff --numstat", &numstat_args)?);
        for file in &mut files {
            let name = file.path.rsplit('/').next().unwrap_or(&file.path);
            if file.status == 'D'
                || file.binary
                || !STRUCTURED_FILES
                    .iter()
                    .any(|known| name.eq_ignore_ascii_case(known))
            {
                continue;
            }
            let Some(new) = self.blob_text(&file.new_blob) else {
                continue;
            };
            let old = self.blob_text(&file.old_blob);
            file.texts = Some(FileTexts { old, new });
        }

        let mut patch_args = common.to_vec();
        patch_args.extend(["-U0", &range]);
        let mut child = self
            .command()
            .args(&patch_args)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|source| Error::Spawn {
                program: self.git.clone(),
                source,
            })?;
        let mut patch = Vec::new();
        if let Some(stdout) = child.stdout.take() {
            let _ = stdout
                .take(max_patch_bytes as u64 + 1)
                .read_to_end(&mut patch);
        }
        let truncated = patch.len() > max_patch_bytes;
        if truncated {
            let _ = child.kill();
            patch.truncate(max_patch_bytes);
        }
        let _ = child.wait();
        apply_patch(&mut files, &String::from_utf8_lossy(&patch));
        Ok(Incoming {
            files,
            truncated,
            hook_dirs: self.hook_dirs(),
        })
    }

    /// The text of a blob up to [`MAX_STRUCTURED_BYTES`]; `None` for the
    /// empty id of a new file, a larger blob or one that cannot be read.
    fn blob_text(&self, blob: &str) -> Option<String> {
        if !is_object_id(blob) || blob.bytes().all(|b| b == b'0') {
            return None;
        }
        let size = self.run("cat-file", &["cat-file", "-s", blob]).ok()?;
        if size.trim().parse::<u64>().ok()? > MAX_STRUCTURED_BYTES {
            return None;
        }
        self.run("cat-file", &["cat-file", "blob", blob]).ok()
    }

    /// The repository's own hook folders inside it (`core.hooksPath` from
    /// the user's configuration, not the empty folder hearth sets).
    fn hook_dirs(&self) -> Vec<String> {
        let Ok(output) = self.output(&["config", "--show-scope", "--get-all", "core.hooksPath"])
        else {
            return Vec::new();
        };
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| line.split_once('\t'))
            .filter(|(scope, _)| *scope != "command")
            .filter_map(|(_, dir)| {
                let dir = dir.trim().replace('\\', "/");
                let dir = dir.trim_start_matches("./").trim_end_matches('/');
                // Absolute folders lie outside the repository.
                let inside = !dir.is_empty()
                    && !dir.starts_with('/')
                    && !dir.starts_with('~')
                    && dir.chars().nth(1) != Some(':')
                    && !dir.split('/').any(|part| part == "..");
                inside.then(|| format!("{}/", dir.to_ascii_lowercase()))
            })
            .collect()
    }

    /// Git with every filter driver of the user's configuration switched
    /// off, for merges: a `filter=lfs` (or any other driver the user set up)
    /// would otherwise run its program on what the agent wrote, and Git LFS
    /// download from where the agent's `.lfsconfig` says (security review
    /// M3). LFS files stay pointers; `git lfs pull` fetches them afterwards.
    fn unfiltered(&self) -> Command {
        let mut drivers: Vec<String> = self
            .output(&["config", "--name-only", "--get-regexp", "^filter[.]"])
            .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
            .unwrap_or_default()
            .lines()
            .filter_map(|key| {
                let rest = key.strip_prefix("filter.")?;
                rest.rsplit_once('.').map(|(driver, _)| driver.to_owned())
            })
            .collect();
        drivers.sort();
        drivers.dedup();
        let mut cmd = self.command();
        for driver in &drivers {
            // Empty commands are no filter to git; `required` would fail.
            for (key, value) in [
                ("clean", ""),
                ("smudge", ""),
                ("process", ""),
                ("required", "false"),
            ] {
                cmd.arg("-c").arg(format!("filter.{driver}.{key}={value}"));
            }
        }
        cmd.env("GIT_LFS_SKIP_SMUDGE", "1");
        cmd
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(&self.git);
        cmd.arg("-C")
            .arg(&self.path)
            .arg("-c")
            .arg(format!("core.hooksPath={}", self.no_hooks.display()))
            .args([
                "-c",
                "core.fsmonitor=false",
                "-c",
                "submodule.recurse=false",
                "-c",
                "fetch.fsckObjects=true",
                "-c",
                "transfer.fsckObjects=true",
            ])
            .env("GIT_TERMINAL_PROMPT", "0")
            // These would redirect git to another repository or index.
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_OBJECT_DIRECTORY")
            .env_remove("GIT_ALTERNATE_OBJECT_DIRECTORIES")
            .stdin(Stdio::null());
        cmd
    }

    fn output(&self, args: &[&str]) -> Result<Output> {
        self.command()
            .args(args)
            .output()
            .map_err(|source| Error::Spawn {
                program: self.git.clone(),
                source,
            })
    }

    /// [`HostRepo::run`] with filters off, see [`HostRepo::unfiltered`].
    fn run_unfiltered(&self, action: &str, args: &[&str]) -> Result<String> {
        let output = self
            .unfiltered()
            .args(args)
            .output()
            .map_err(|source| Error::Spawn {
                program: self.git.clone(),
                source,
            })?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(git_error(action, &output))
        }
    }

    /// [`HostRepo::run`] with `input` on stdin.
    fn run_with_input(&self, action: &str, args: &[&str], input: &str) -> Result<String> {
        let spawn_error = |source| Error::Spawn {
            program: self.git.clone(),
            source,
        };
        let mut child = self
            .command()
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(spawn_error)?;
        // git reads all of stdin before it writes much; a failed write shows
        // up in its exit status.
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(input.as_bytes());
        }
        let output = child.wait_with_output().map_err(spawn_error)?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(git_error(action, &output))
        }
    }

    /// Runs git and returns stdout; a non-zero exit is an error.
    fn run(&self, action: &str, args: &[&str]) -> Result<String> {
        let output = self.output(args)?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(git_error(action, &output))
        }
    }

    fn rev_parse(&self, rev: &str) -> Result<Option<String>> {
        let spec = format!("{rev}^{{commit}}");
        let output = self.output(&["rev-parse", "--verify", "--quiet", &spec])?;
        match output.status.code() {
            Some(0) => Ok(Some(
                String::from_utf8_lossy(&output.stdout).trim().to_owned(),
            )),
            Some(1) => Ok(None),
            _ => Err(git_error("rev-parse", &output)),
        }
    }

    fn is_ancestor(&self, ancestor: &str, descendant: &str) -> Result<bool> {
        let output = self.output(&["merge-base", "--is-ancestor", ancestor, descendant])?;
        match output.status.code() {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => Err(git_error("merge-base", &output)),
        }
    }

    fn count(&self, revs: &[&str]) -> Result<u32> {
        let mut args = vec!["rev-list", "--count"];
        args.extend_from_slice(revs);
        let text = self.run("rev-list", &args)?;
        text.trim().parse().map_err(|_| {
            Error::Sync(tr!(
                "Unerwartete Ausgabe von git rev-list: {text}",
                "Unexpected output of git rev-list: {text}"
            ))
        })
    }

    fn checked_out(&self, reference: &str) -> Result<bool> {
        let list = self.run("worktree list", &["worktree", "list", "--porcelain"])?;
        let wanted = format!("branch {reference}");
        Ok(list.lines().any(|line| line == wanted))
    }

    /// Object ids from `oids` that the repository does not have.
    fn missing_objects(&self, oids: &[String]) -> Result<Vec<String>> {
        let mut missing = Vec::new();
        for oid in oids {
            let spec = format!("{oid}^{{commit}}");
            if !self.output(&["cat-file", "-e", &spec])?.status.success() {
                missing.push(oid.clone());
            }
        }
        Ok(missing)
    }
}

/// Locates `git`: `HEARTH_GIT`, then `PATH`.
pub fn find_git() -> Result<PathBuf> {
    if let Some(path) = env::var_os("HEARTH_GIT") {
        return Ok(PathBuf::from(path));
    }
    let exe = if cfg!(windows) { "git.exe" } else { "git" };
    find_on_path(exe).ok_or_else(|| {
        Error::Unsupported(
            tr(
                "git nicht gefunden. Pfad über HEARTH_GIT setzen",
                "git not found. Set its path in HEARTH_GIT",
            )
            .to_owned(),
        )
    })
}

fn git_error(action: &str, output: &Output) -> Error {
    Error::Git {
        action: action.to_owned(),
        code: output.status.code(),
        stderr: String::from_utf8_lossy(&output.stderr).trim().to_owned(),
    }
}

fn short(oid: &str) -> &str {
    &oid[..oid.len().min(10)]
}

/// The first `shown` paths, joined, with "…" when there are more.
pub fn file_list(paths: &[String], shown: usize) -> String {
    let mut list = paths
        .iter()
        .take(shown)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    if paths.len() > shown {
        list.push_str(", …");
    }
    list
}

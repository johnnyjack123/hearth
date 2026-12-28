//! The direct mode's proxy: the model, through the server, asks for tool
//! calls; hearth checks each against the project's rules, asks the user
//! where they say so, and runs it on this computer
//! (`docs/security/concept.md`).
//!
//! The split: [`Session::plan`] decides (free, ask, refuse) without side
//! effects, the caller gets the user's answer through a surface it trusts
//! (never the model, and the browser only where the project allows it),
//! then [`Session::execute`] runs the call.

pub mod audit;
pub mod inbox;
pub mod policy;
pub mod shell;
pub mod tools;

#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use fsguard::{Code, Guard as FileGuard, Kind, Op, Perms, RootOptions};
use serde::{Deserialize, Serialize};

pub use policy::{Access, Policy, Reason, Resolved, Verdict};
pub use shell::Shell;
pub use tools::Replacement;

use crate::lang::tr;
use crate::tr;

/// Default time limit of a command.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);
/// Longest time limit a command may ask for.
pub const MAX_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// A failed tool call; the text goes to the model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolError(pub String);

impl ToolError {
    /// An error with this text for the model.
    pub fn new(text: impl Into<String>) -> Self {
        ToolError(text.into())
    }

    /// A file system error about `shown`.
    pub fn io(shown: &str, error: &std::io::Error) -> Self {
        let what = match error.kind() {
            std::io::ErrorKind::NotFound => "does not exist".to_owned(),
            std::io::ErrorKind::PermissionDenied => {
                "is not accessible (permission denied)".to_owned()
            }
            _ => format!("failed: {error}"),
        };
        ToolError(format!("{shown} {what}."))
    }

    /// A refusal or failure of the session's file guard about `shown`.
    pub fn guard(shown: &str, error: &fsguard::Error) -> Self {
        let what = match error.code() {
            Code::NotFound => "does not exist".to_owned(),
            Code::IsADirectory => "is a folder".to_owned(),
            Code::NotADirectory => "is not a folder".to_owned(),
            Code::OutsideRoots | Code::PermissionMissing => {
                "is outside what this call may touch".to_owned()
            }
            Code::DeniedByPattern => {
                "is closed to the tools (version control, hearth's or the system's folders); use git commands for .git".to_owned()
            }
            Code::LinkInPath => "is a link, which the tools do not follow".to_owned(),
            _ => format!("failed: {error}"),
        };
        ToolError(format!("{shown} {what}."))
    }
}

impl std::fmt::Display for ToolError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// One tool call of the model, as the server sends it (`tool` plus
/// `input`, field names as in JavaScript).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "tool", content = "input", rename_all = "lowercase")]
pub enum ToolCall {
    /// Read a text file, from line `offset` (1-based), at most `limit` lines.
    Read {
        /// The file.
        path: String,
        /// First line, 1-based.
        #[serde(default)]
        offset: Option<usize>,
        /// Lines at most.
        #[serde(default)]
        limit: Option<usize>,
    },
    /// Create or replace a file.
    Write {
        /// The file.
        path: String,
        /// Its new content.
        content: String,
    },
    /// Replace exact passages of a file.
    Edit {
        /// The file.
        path: String,
        /// The replacements.
        edits: Vec<Replacement>,
    },
    /// List a folder.
    List {
        /// The folder; the project folder without.
        #[serde(default)]
        path: Option<String>,
    },
    /// Find files by glob.
    Find {
        /// Glob, e.g. `**/*.rs`.
        pattern: String,
        /// Folder to search; the project folder without.
        #[serde(default)]
        path: Option<String>,
    },
    /// Search file contents.
    Grep {
        /// Regular expression (or text with `literal`).
        pattern: String,
        /// Folder or file; the project folder without.
        #[serde(default)]
        path: Option<String>,
        /// Only files matching this glob.
        #[serde(default)]
        glob: Option<String>,
        /// Ignore case.
        #[serde(default, rename = "ignoreCase")]
        ignore_case: bool,
        /// Plain text instead of a regular expression.
        #[serde(default)]
        literal: bool,
    },
    /// Run a command; always asks.
    Shell {
        /// The command text for the shell.
        command: String,
        /// Time limit in seconds.
        #[serde(default)]
        timeout: Option<u64>,
    },
}

impl ToolCall {
    /// The tool's name.
    pub fn name(&self) -> &'static str {
        match self {
            ToolCall::Read { .. } => "read",
            ToolCall::Write { .. } => "write",
            ToolCall::Edit { .. } => "edit",
            ToolCall::List { .. } => "list",
            ToolCall::Find { .. } => "find",
            ToolCall::Grep { .. } => "grep",
            ToolCall::Shell { .. } => "shell",
        }
    }

    /// What a write puts into its file, for the question to the user: the
    /// whole content, or each replacement of an edit as `- ` and `+ `
    /// lines. Cut to [`PREVIEW_LINES`] lines and [`PREVIEW_CHARS`]
    /// characters, control and hidden characters made visible. `None` for
    /// other tools. Without it a question for `.git/config` showed only the
    /// path, and "once" allowed any content (review of 1.12., finding 48).
    pub fn preview(&self) -> Option<String> {
        let text = match self {
            ToolCall::Write { content, .. } => content.clone(),
            ToolCall::Edit { edits, .. } => edits
                .iter()
                .map(|edit| {
                    let old = edit.old_text.lines().map(|line| format!("- {line}"));
                    let new = edit.new_text.lines().map(|line| format!("+ {line}"));
                    old.chain(new).collect::<Vec<_>>().join("\n")
                })
                .collect::<Vec<_>>()
                .join("\n\n"),
            _ => return None,
        };
        Some(cut_preview(&crate::sync::sanitize(
            &text.replace("\r\n", "\n"),
        )))
    }

    /// The path the call works on and how; `None` for commands.
    fn target(&self) -> Option<(Option<&str>, Access)> {
        match self {
            ToolCall::Read { path, .. } => Some((Some(path), Access::Read)),
            ToolCall::Write { path, .. } | ToolCall::Edit { path, .. } => {
                Some((Some(path), Access::Write))
            }
            ToolCall::List { path } | ToolCall::Find { path, .. } | ToolCall::Grep { path, .. } => {
                Some((path.as_deref(), Access::Read))
            }
            ToolCall::Shell { .. } => None,
        }
    }
}

/// Lines of a write the question shows at most.
pub const PREVIEW_LINES: usize = 40;
/// Characters of a write the question shows at most.
pub const PREVIEW_CHARS: usize = 4000;

/// The start of `text` within [`PREVIEW_LINES`] and [`PREVIEW_CHARS`], with
/// a last line saying how much is left out.
fn cut_preview(text: &str) -> String {
    let total = text.lines().count();
    let mut out = String::new();
    let mut shown = 0;
    for line in text.lines().take(PREVIEW_LINES) {
        let room = PREVIEW_CHARS.saturating_sub(out.chars().count());
        if room == 0 {
            break;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.extend(line.chars().take(room));
        shown += 1;
    }
    if shown < total || out.chars().count() >= PREVIEW_CHARS {
        let rest = total - shown;
        out.push('\n');
        out.push_str(&if rest > 0 {
            tr!(
                "… gekürzt, {rest} weitere Zeilen",
                "… cut, {rest} more lines"
            )
        } else {
            tr("… gekürzt", "… cut").to_owned()
        });
    }
    out
}

/// What a tool call needs before it may run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    /// Run it.
    Run,
    /// Ask the user first.
    Ask(Request),
    /// Refuse it with this text for the model.
    Refuse(String),
}

/// What the user is asked to allow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Request {
    /// Run a command.
    Command {
        /// The command text.
        command: String,
        /// The shell that runs it.
        shell: String,
        /// Where it runs.
        cwd: String,
    },
    /// Read a file or a folder (list, find, grep).
    Read {
        /// The resolved path.
        path: String,
        /// Why it asks: `outside` or `secret`.
        reason: String,
        /// Whether it is a folder.
        folder: bool,
    },
    /// Write a file.
    Write {
        /// The resolved path.
        path: String,
        /// Why it asks: `outside`, `protected` or `writes`.
        reason: String,
    },
}

impl Request {
    /// One line for the user, in the UI language.
    pub fn summary(&self) -> String {
        match self {
            Request::Command { command, .. } => {
                let first = command.lines().next().unwrap_or("");
                let more = if command.lines().count() > 1 {
                    " …"
                } else {
                    ""
                };
                tr!(
                    "Befehl ausführen: {first}{more}",
                    "Run command: {first}{more}"
                )
            }
            Request::Read {
                path, folder: true, ..
            } => tr!("Ordner lesen: {path}", "Read folder: {path}"),
            Request::Read { path, .. } => tr!("Datei lesen: {path}", "Read file: {path}"),
            Request::Write { path, .. } => tr!("Datei schreiben: {path}", "Write file: {path}"),
        }
    }

    /// Why it asks, for the user.
    pub fn why(&self) -> String {
        let reason = match self {
            Request::Command { .. } => {
                return tr(
                    "Befehle laufen mit allen deinen Rechten auf diesem Rechner. Build- und Testbefehle führen auch Code aus, den der Agent geschrieben haben kann.",
                    "Commands run with all your rights on this computer. Build and test commands also run code the agent may have written.",
                )
                .to_owned();
            }
            Request::Read { reason, .. } | Request::Write { reason, .. } => reason.as_str(),
        };
        match reason {
            "outside" => tr("liegt außerhalb des Projektordners", "is outside the project folder"),
            "secret" => tr(
                "würde ein Geheimnis schreiben oder überschreiben (.env, Schlüssel); lesen kann der Agent es nicht",
                "would write or replace a secret (.env, keys); the agent cannot read it",
            ),
            "protected" => tr(
                "kann später ohne dein Zutun Code ausführen oder Rechte vergeben (Git-Hooks, Editor- und Agent-Einstellungen)",
                "can later run code or grant rights without you doing anything (git hooks, editor and agent settings)",
            ),
            _ => tr(
                "in diesem Projekt fragt jedes Schreiben",
                "every write asks in this project",
            ),
        }
        .to_owned()
    }

    /// Whether "for this chat" is offered: commands (that exact text) and
    /// reads; every write outside the free area asks on its own.
    pub fn chat_wide(&self) -> bool {
        match self {
            Request::Write { .. } => false,
            // The home folder or above for the whole chat would open every
            // secret no rule names (review of 1.12., finding 16).
            Request::Read {
                path, folder: true, ..
            } => !crate::paths::home_dir()
                .is_ok_and(|home| home.starts_with(path) || Path::new(path).parent().is_none()),
            _ => true,
        }
    }
}

/// The tools' guard for the project of `policy`: reading, creating and
/// changing files in the project. No tool deletes or moves anything
/// (commands do, with the user's approval), and `.git` stays out: the model
/// has git for that, and a hook written there would run on the next
/// commit. hearth's own folders and the system's stay out too, where the
/// project holds them (a project in the home folder holds `~/.hearth`).
fn project_guard(policy: &Policy) -> std::result::Result<FileGuard, String> {
    let root = policy.root();
    let guard = FileGuard::new();
    let options = RootOptions::new(Perms::READ | Perms::CREATE | Perms::MODIFY)
        .deny([".git".to_owned()])
        .deny(policy.closed_below(root));
    guard
        .add_root_with(root, options)
        .map(|_| guard)
        .map_err(|error| {
            format!(
                "The project folder {} cannot be used: {error}",
                root.display()
            )
        })
}

/// A path outside the project the tools' guard reaches for one call;
/// taken out of the guard again when dropped.
struct Reach {
    guard: FileGuard,
    name: String,
}

impl Drop for Reach {
    fn drop(&mut self) {
        let _ = self.guard.remove_root(&self.name);
    }
}

/// Lets the tools' guard reach `resolved` for one call. The project folder
/// is in it already; a path outside it, which the rules allowed or the user
/// approved before `execute` runs, is added until the returned [`Reach`]
/// drops: the file or folder itself to read, an existing file to change,
/// else its nearest existing folder to create it (with missing folders) in.
///
/// hearth's own folders and the system's below that path stay out (deny
/// patterns): allowing `~` once let `grep` and `find` walk into
/// `~/.hearth` (security review 28.12., finding 3). The guard resolves the
/// path itself; if a link swapped in meanwhile put it where the rules say
/// no, or where other folders would need closing, the call fails.
fn reach(
    guard: &FileGuard,
    policy: &Policy,
    resolved: &Resolved,
    access: Access,
) -> Result<Option<Reach>, ToolError> {
    let path = &resolved.path;
    let op = match access {
        Access::Read => Op::Read,
        Access::Write => Op::Write,
    };
    match guard.check(op, path, None) {
        Ok(_) => return Ok(None),
        Err(error) if error.code() != Code::OutsideRoots => {
            return Err(ToolError::guard(&resolved.display(), &error));
        }
        Err(_) => {}
    }
    let shown = resolved.display();
    let target = match access {
        Access::Read => path.clone(),
        Access::Write => path
            .ancestors()
            .find(|part| crate::files::probe(part).is_some())
            .map(Path::to_path_buf)
            .ok_or_else(|| ToolError::new(format!("{shown} has no existing folder above it.")))?,
    };
    let perms = match access {
        Access::Read => Perms::READ,
        Access::Write if &target == path => Perms::READ | Perms::MODIFY,
        Access::Write => Perms::READ | Perms::CREATE,
    };
    let closed = policy.closed_below(&target);
    let options = RootOptions::new(perms).deny(closed.clone());
    let name = guard
        .add_root_with(&target, options)
        .map_err(|error| ToolError::guard(&shown, &error))?;
    let reach = Reach {
        guard: guard.clone(),
        name,
    };
    let root = guard
        .roots()
        .into_iter()
        .find(|(name, ..)| *name == reach.name)
        .map(|(_, root, _)| root);
    match root {
        Some(root) if !policy.refuses_read(&root) && policy.closed_below(&root) == closed => {
            Ok(Some(reach))
        }
        _ => Err(ToolError::new(format!(
            "{shown} changed while hearth checked it; call again."
        ))),
    }
}

/// Whether `call` writes install scripts or git hook settings into the
/// `package.json` at `path`; the error is the answer to the model for edits
/// that do not apply to the file.
fn package_hooks(
    guard: Option<&FileGuard>,
    call: &ToolCall,
    path: &Path,
    shown: &str,
) -> Result<bool, String> {
    let is_package = path
        .file_name()
        .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("package.json"));
    if !is_package {
        return Ok(false);
    }
    // Unreadable counts as new: any install script then asks.
    let old = guard.and_then(|guard| guard.read_to_string(path).ok());
    match call {
        ToolCall::Write { content, .. } => Ok(crate::review::package_json_runs_code(
            old.as_deref(),
            content,
        )),
        // Judged by what the file becomes, not by the new text: `husky`
        // to `husky && …` changes `prepare` without naming it, and so does
        // a key renamed by a few letters (security review 28.12., finding
        // 4). An unreadable file asks; edits that do not apply fail now as
        // they would when run.
        ToolCall::Edit { edits, .. } => {
            let Some(old) = old else {
                return Ok(true);
            };
            let (new, _) = tools::apply(&old, edits, shown).map_err(|error| error.0)?;
            Ok(crate::review::package_json_runs_code(Some(&old), &new))
        }
        _ => Ok(false),
    }
}

/// Danger from which a command counts as high risk: "for this chat" is not
/// offered then.
pub const HIGH_DANGER_PERCENT: u8 = 75;

/// Jev's rating of a command, as the server sent it with the call. Advice
/// only: it can take options away (see [`HIGH_DANGER_PERCENT`]), never
/// allow anything.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Assessment {
    /// Potential for harm, 0 to 100.
    pub percent: u8,
    /// Jev's model.
    pub model: String,
}

impl Assessment {
    /// From the server's numbers: danger from 0 to 1 and the model; `None`
    /// for anything out of range.
    pub fn from_wire(danger: f64, model: &str) -> Option<Self> {
        if !danger.is_finite() || !(0.0..=1.0).contains(&danger) {
            return None;
        }
        let model: String = model
            .chars()
            .filter(|c| !c.is_control())
            .take(100)
            .collect();
        Some(Assessment {
            percent: (danger * 100.0).round() as u8,
            model,
        })
    }

    /// Whether the command counts as high risk.
    pub fn high(&self) -> bool {
        self.percent >= HIGH_DANGER_PERCENT
    }

    /// The level in words, in the UI language.
    pub fn level(&self) -> &'static str {
        match self.percent {
            75.. => tr("hoch", "high"),
            50.. => tr("mittel", "medium"),
            25.. => tr("gering", "low"),
            _ => tr("sehr gering", "very low"),
        }
    }

    /// One line for the user.
    pub fn text(&self) -> String {
        tr!(
            "Jev: Schadenspotenzial {} ({} %)",
            "Jev: potential for harm {} ({} %)",
            self.level(),
            self.percent
        )
    }
}

/// The user's answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    /// Allow this call.
    Once,
    /// Allow this call and the same again in this chat (see [`Request::chat_wide`]).
    Chat,
    /// Refuse.
    Deny,
}

/// The outcome of a tool call, for the model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Output {
    /// What the model reads.
    pub text: String,
    /// Whether the call failed.
    #[serde(rename = "isError")]
    pub is_error: bool,
    /// Exit code of a command, if it ended by itself.
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "exitCode")]
    pub exit_code: Option<i32>,
}

impl Output {
    fn ok(text: String) -> Self {
        Output {
            text,
            is_error: false,
            exit_code: None,
        }
    }

    /// A failed call with this text for the model.
    pub fn error(text: impl Into<String>) -> Self {
        Output {
            text: text.into(),
            is_error: true,
            exit_code: None,
        }
    }
}

/// What a "for this chat" answer allowed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GrantKind {
    /// Running exactly this command text.
    Command,
    /// Reading below this folder.
    Folder,
    /// Reading this file.
    File,
}

/// One "for this chat" answer; the user can take it back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Grant {
    /// Id to take it back with (like an approval id).
    pub id: String,
    /// What it allows.
    pub kind: GrantKind,
    /// The command text or the resolved path.
    pub target: String,
}

/// One chat's work in one project: the rules, the shell and what the user
/// allowed for the chat.
#[derive(Debug, Clone)]
pub struct Session {
    policy: Policy,
    shell: Shell,
    grants: Vec<Grant>,
    /// A file guard for the project folder alone, apart from the
    /// program's own, for [`Session::plan`] to read with. Calls get a
    /// guard of their own ([`project_guard`]), with a path outside the
    /// project for that call alone ([`reach`]): a guard shared by the calls
    /// of a chat let one call use what another was allowed. hearth's own
    /// folders and the system's are never in any of them, also when the
    /// program around them may reach those; so the rules are not the only
    /// thing between the model and those files.
    files: std::result::Result<FileGuard, String>,
}

impl Session {
    /// A session with these rules and this shell.
    pub fn new(policy: Policy, shell: Shell) -> Self {
        let files = project_guard(&policy);
        Session {
            policy,
            shell,
            grants: Vec::new(),
            files,
        }
    }

    /// What the user allowed for the chat so far, oldest first.
    pub fn grants(&self) -> &[Grant] {
        &self.grants
    }

    /// Takes a "for this chat" answer back; whether there was one.
    pub fn revoke(&mut self, id: &str) -> bool {
        let before = self.grants.len();
        self.grants.retain(|grant| grant.id != id);
        self.grants.len() != before
    }

    /// The rules.
    pub fn policy(&self) -> &Policy {
        &self.policy
    }

    /// The shell commands run with.
    pub fn shell(&self) -> &Shell {
        &self.shell
    }

    fn granted_read(&self, path: &Path) -> bool {
        self.grants.iter().any(|grant| match grant.kind {
            GrantKind::File => path == Path::new(&grant.target),
            GrantKind::Folder => path.starts_with(&grant.target),
            GrantKind::Command => false,
        })
    }

    /// The model wrote in the project: commands allowed for the chat would
    /// now run what it just wrote (`npm test` after a new `postinstall`),
    /// so they ask again (review of 1.12., finding 15). Whether any went.
    pub fn wrote(&mut self) -> bool {
        let before = self.grants.len();
        self.grants.retain(|grant| grant.kind != GrantKind::Command);
        self.grants.len() != before
    }

    fn granted_command(&self, command: &str) -> bool {
        self.grants
            .iter()
            .any(|grant| grant.kind == GrantKind::Command && grant.target == command)
    }

    /// What `call` needs before it may run. Changes nothing.
    pub fn plan(&self, call: &ToolCall) -> Plan {
        if let ToolCall::Shell { command, .. } = call {
            if command.trim().is_empty() {
                return Plan::Refuse("The command is empty.".to_owned());
            }
            let secrets = policy::secret_mentions(command);
            if !secrets.is_empty() {
                return Plan::Refuse(format!(
                    "The command names secret files ({}); hearth never lets the model read secrets, so it refuses such commands without asking. If the task needs them, ask the user to run the command themselves.",
                    secrets.join(", ")
                ));
            }
            if self.granted_command(command) {
                return Plan::Run;
            }
            return Plan::Ask(Request::Command {
                command: command.clone(),
                shell: self.shell.name.clone(),
                cwd: self.policy.root().display().to_string(),
            });
        }
        let Some((path, access)) = call.target() else {
            return Plan::Run;
        };
        let resolved = match path {
            Some(path) => match self.policy.resolve(path) {
                Ok(resolved) => resolved,
                Err(error) => return Plan::Refuse(error.0),
            },
            None => Resolved {
                path: self.policy.root().to_owned(),
                relative: Some(String::new()),
            },
        };
        match self.policy.check(&resolved, access) {
            // `package.json` is the model's to write, but not its scripts
            // that npm runs by itself or its git hook settings (review of
            // 3.12., finding 11).
            Verdict::Free if access == Access::Write => {
                let files = self.files.as_ref().ok();
                match package_hooks(files, call, &resolved.path, &resolved.display()) {
                    Ok(true) => Plan::Ask(Request::Write {
                        path: resolved.path.display().to_string(),
                        reason: "protected".to_owned(),
                    }),
                    Ok(false) => Plan::Run,
                    Err(text) => Plan::Refuse(text),
                }
            }
            Verdict::Free => Plan::Run,
            Verdict::Deny(reason) => Plan::Refuse(refusal(&resolved.display(), &reason)),
            Verdict::Ask(reason) => {
                let reason = match reason {
                    Reason::Outside => "outside",
                    Reason::Secret => "secret",
                    Reason::Protected => "protected",
                    Reason::WritesAsk | Reason::Hearth | Reason::System | Reason::Startup => {
                        "writes"
                    }
                };
                match access {
                    Access::Read if self.granted_read(&resolved.path) => Plan::Run,
                    Access::Read => Plan::Ask(Request::Read {
                        path: resolved.path.display().to_string(),
                        reason: reason.to_owned(),
                        folder: !matches!(call, ToolCall::Read { .. })
                            && crate::files::probe(&resolved.path) != Some(Kind::File),
                    }),
                    Access::Write => Plan::Ask(Request::Write {
                        path: resolved.path.display().to_string(),
                        reason: reason.to_owned(),
                    }),
                }
            }
        }
    }

    /// Remembers a "for this chat" answer to `request`; whether that added
    /// a grant.
    pub fn grant(&mut self, request: &Request, decision: Decision) -> bool {
        if decision != Decision::Chat {
            return false;
        }
        if !request.chat_wide() {
            return false;
        }
        let (kind, target) = match request {
            Request::Command { command, .. } => (GrantKind::Command, command.clone()),
            Request::Read {
                path, folder: true, ..
            } => (GrantKind::Folder, path.clone()),
            Request::Read { path, .. } => (GrantKind::File, path.clone()),
            Request::Write { .. } => return false,
        };
        if self
            .grants
            .iter()
            .any(|grant| grant.kind == kind && grant.target == target)
        {
            return false;
        }
        let id = loop {
            let id = inbox::new_id();
            if !self.grants.iter().any(|grant| grant.id == id) {
                break id;
            }
        };
        self.grants.push(Grant { id, kind, target });
        true
    }

    /// Runs `call`, which [`Session::plan`] allowed or the user approved.
    /// `cancel` ends a running command.
    pub fn execute(&self, call: &ToolCall, cancel: &AtomicBool) -> Output {
        if let ToolCall::Shell { command, timeout } = call {
            return self.run_command(command, *timeout, cancel);
        }
        let guard = match project_guard(&self.policy) {
            Ok(guard) => guard,
            Err(error) => return Output::error(error),
        };
        let guard = &guard;
        let result = match call {
            ToolCall::Shell { .. } => unreachable!("handled above"),
            ToolCall::Read {
                path,
                offset,
                limit,
            } => self.resolved(path).and_then(|r| {
                let _call = reach(guard, &self.policy, &r, Access::Read)?;
                tools::read(guard, &r.path, &r.display(), *offset, *limit)
            }),
            ToolCall::Write { path, content } => self.checked(path, Access::Write).and_then(|r| {
                let _call = reach(guard, &self.policy, &r, Access::Write)?;
                tools::write(guard, &r.path, &r.display(), content)
            }),
            ToolCall::Edit { path, edits } => self.checked(path, Access::Write).and_then(|r| {
                let _call = reach(guard, &self.policy, &r, Access::Write)?;
                tools::edit(guard, &r.path, &r.display(), edits)
            }),
            ToolCall::List { path } => self.folder(path.as_deref()).and_then(|r| {
                let _call = reach(guard, &self.policy, &r, Access::Read)?;
                tools::list(guard, &r.path, &r.display())
            }),
            ToolCall::Find { pattern, path } => self.folder(path.as_deref()).and_then(|r| {
                let _call = reach(guard, &self.policy, &r, Access::Read)?;
                tools::find(guard, &self.policy, &r.path, pattern)
            }),
            ToolCall::Grep {
                pattern,
                path,
                glob,
                ignore_case,
                literal,
            } => self.folder(path.as_deref()).and_then(|r| {
                let _call = reach(guard, &self.policy, &r, Access::Read)?;
                let options = tools::GrepOptions {
                    glob: glob.clone(),
                    ignore_case: *ignore_case,
                    literal: *literal,
                };
                tools::grep(guard, &self.policy, &r.path, pattern, &options)
            }),
        };
        match result {
            Ok(text) => Output::ok(text),
            Err(error) => Output::error(error.0),
        }
    }

    fn resolved(&self, path: &str) -> Result<Resolved, ToolError> {
        self.checked(path, Access::Read)
    }

    /// Resolves `path` again and refuses what the rules never allow: the
    /// files may have changed since the call was planned or approved (a
    /// link put in place meanwhile; review of 1.12., note 62).
    fn checked(&self, path: &str, access: Access) -> Result<Resolved, ToolError> {
        let resolved = self.policy.resolve(path)?;
        match self.policy.check(&resolved, access) {
            Verdict::Deny(reason) => Err(ToolError::new(refusal(&resolved.display(), &reason))),
            _ => Ok(resolved),
        }
    }

    /// The folder of `list`, `find` and `grep`, checked again like
    /// [`Session::checked`].
    fn folder(&self, path: Option<&str>) -> Result<Resolved, ToolError> {
        match path {
            Some(path) => self.checked(path, Access::Read),
            None => Ok(Resolved {
                path: self.policy.root().to_owned(),
                relative: Some(String::new()),
            }),
        }
    }

    fn run_command(&self, command: &str, timeout: Option<u64>, cancel: &AtomicBool) -> Output {
        let timeout = timeout
            .map_or(DEFAULT_TIMEOUT, Duration::from_secs)
            .clamp(Duration::from_secs(1), MAX_TIMEOUT);
        match shell::run(&self.shell, command, self.policy.root(), timeout, cancel) {
            Err(error) => Output::error(format!(
                "The shell ({}) could not start: {error}",
                self.shell.name
            )),
            Ok(outcome) => {
                let mut text = outcome.output;
                if !text.is_empty() && !text.ends_with('\n') {
                    text.push('\n');
                }
                let ending = if outcome.cancelled {
                    "[Cancelled by the user.]".to_owned()
                } else if outcome.timed_out {
                    format!(
                        "[Ended after the time limit of {} s; pass a larger timeout (seconds) if it needs longer.]",
                        timeout.as_secs()
                    )
                } else {
                    match outcome.code {
                        Some(0) if text.is_empty() => "[Exit code 0, no output.]".to_owned(),
                        Some(0) => String::new(),
                        Some(code) => format!("[Exit code {code}]"),
                        None => "[Ended by a signal.]".to_owned(),
                    }
                };
                text.push_str(&ending);
                Output {
                    text,
                    is_error: outcome.cancelled || outcome.timed_out || outcome.code != Some(0),
                    exit_code: outcome.code,
                }
            }
        }
    }
}

/// What the agent of a project in the direct mode may do, for people, in
/// the UI language (the web app has the same lists in its own texts).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rights {
    /// Without asking.
    pub free: Vec<String>,
    /// Only with the user's approval.
    pub ask: Vec<String>,
    /// Never, not even with approval.
    pub never: Vec<String>,
}

/// The rights of a project's agent; `writes_ask` as `[host] writes = "ask"`.
pub fn rights(writes_ask: bool) -> Rights {
    let mut free = vec![
        tr(
            "Dateien im Projektordner lesen, auflisten und durchsuchen",
            "Read, list and search files in the project folder",
        )
        .to_owned(),
    ];
    let mut ask = vec![
        tr(
            "Jeden Befehl (läuft mit deinen Rechten)",
            "Every command (runs with your rights)",
        )
        .to_owned(),
        tr(
            "Lesen und Schreiben außerhalb des Projektordners",
            "Reading and writing outside the project folder",
        )
        .to_owned(),
        tr(
            "Schreiben von Git-Hooks, Editor- und Agent-Einstellungen (.git, .vscode, .claude …) und von .env-Dateien im Ordner",
            "Writing git hooks, editor and agent settings (.git, .vscode, .claude …) and .env files in the folder",
        )
        .to_owned(),
    ];
    if writes_ask {
        ask.insert(
            1,
            tr(
                "Jedes Schreiben im Projektordner",
                "Every write in the project folder",
            )
            .to_owned(),
        );
    } else {
        free.push(
            tr(
                "Dateien im Projektordner anlegen und ändern",
                "Create and change files in the project folder",
            )
            .to_owned(),
        );
    }
    let never = vec![
        tr(
            "Geheimnisse lesen: .env, Schlüssel und Zertifikate, Zugangsdaten (~/.ssh, ~/.aws, .npmrc …), Browser-Profile; auch kein Befehl, der sie beim Namen nennt",
            "Reading secrets: .env, keys and certificates, credentials (~/.ssh, ~/.aws, .npmrc …), browser profiles; nor any command that names them",
        )
        .to_owned(),
        tr(
            "Systemordner (Windows, Programme, ProgramData; /usr, /etc …)",
            "System folders (Windows, Program Files, ProgramData; /usr, /etc …)",
        )
        .to_owned(),
        tr("hearths eigene Ordner", "hearth's own folders").to_owned(),
        tr(
            "Startdateien schreiben: Shell-Profile, Autostart, Git-Einstellungen",
            "Writing startup files: shell profiles, autostart, git settings",
        )
        .to_owned(),
    ];
    Rights { free, ask, never }
}

/// What the model reads when the rules refuse a path.
fn refusal(shown: &str, reason: &Reason) -> String {
    match reason {
        Reason::Hearth => {
            format!("{shown} belongs to hearth itself; no tool may read or write there.")
        }
        Reason::System => format!(
            "{shown} is in a folder of the operating system; no tool may read or write there."
        ),
        Reason::Secret => format!(
            "{shown} looks like a secret (keys, tokens, .env, credential stores, browser profiles); hearth never lets the model read it, nor write it outside the project. If you need a value from it, ask the user."
        ),
        Reason::Startup => format!(
            "{shown} runs when the user logs in, opens a shell or uses git; no tool may write it."
        ),
        Reason::Outside | Reason::Protected | Reason::WritesAsk => {
            format!("{shown} is not allowed.")
        }
    }
}

/// hearth's own folders, which no tool reads or writes: its configuration
/// and data, and the folder of the running program.
pub fn hearth_folders(config_root: &Path) -> Vec<PathBuf> {
    let mut folders = vec![config_root.to_owned()];
    if let Ok(data) = crate::paths::local_data_dir() {
        folders.push(data);
    }
    if cfg!(windows)
        && let Some(program_data) = std::env::var_os("ProgramData")
    {
        folders.push(PathBuf::from(program_data).join("hearth"));
    }
    if let Some(dir) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(Path::to_owned))
    {
        folders.push(dir);
    }
    folders
}

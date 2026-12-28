//! The direct mode on this computer: takes the server's tool calls
//! (`host.call`), checks them with the project's rules, asks the user where
//! the rules say so and runs them (`hearth_core::host`).
//!
//! Questions wait in `host-approvals.json` for the desktop app, the tray
//! icon or `hearth host`; their answers come back as files. The chat may
//! answer only where the project allows it (`[host] browser_approvals`),
//! read fresh from the project file for every answer.
//!
//! "For this chat" answers are listed in `host-grants.json` and sent to the
//! server (`host.grants`); the app, `hearth host revoke` and the chat can
//! take them back, since that only takes rights away.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use hearth_core::config::{ConfigDir, HostConfig, HostWrites, valid_chat_id};
use hearth_core::host::{
    self, Decision, Plan, Policy, Request, Session, Shell, ToolCall, audit, inbox,
};
use hearth_core::project::ProjectName;
use hearth_core::tr;
use hearth_core::tunnel::{
    ApprovalState, DeviceMessage, HostApprovalInfo, HostCall, HostInfo, MAX_TOOL_OUTPUT, truncate,
};

use crate::connect::{Mode, say};

/// A question is denied after this long without an answer.
const ANSWER_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// How often answers left on this computer are looked for.
const INBOX_POLL: Duration = Duration::from_millis(250);

/// Calls of one chat at a time, running or waiting for an answer. Models
/// send a handful in parallel; a hostile server or model sending hundreds
/// must not start a thread and a question for each (review of 1.12.,
/// finding 46).
const CHAT_CALLS: usize = 8;

/// Calls of all chats at a time.
const ALL_CALLS: usize = 32;

/// Questions of one chat waiting at a time: more would bury the others
/// and the notifications would never stop.
const CHAT_QUESTIONS: usize = 3;

/// Questions of all chats waiting at a time.
const ALL_QUESTIONS: usize = 12;

/// Who answered a question.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum By {
    Computer,
    Browser,
    Timeout,
}

impl By {
    fn wire(self) -> &'static str {
        match self {
            By::Computer => "computer",
            By::Browser => "browser",
            By::Timeout => "timeout",
        }
    }
}

/// One chat's session with the rules it was made with.
struct Chat {
    project: String,
    title: Option<String>,
    host: HostConfig,
    session: Session,
}

/// A question waiting for its answer.
struct Waiting {
    session: String,
    call: String,
    answer: Sender<(Decision, By)>,
    info: inbox::Pending,
}

/// What a connection needs for the direct mode.
pub struct Broker {
    config: ConfigDir,
    mode: Mode,
    out: Sender<DeviceMessage>,
    chats: Mutex<HashMap<String, Chat>>,
    waiting: Mutex<HashMap<String, Waiting>>,
    running: Mutex<HashMap<(String, String), Arc<AtomicBool>>>,
    stopped: Arc<AtomicBool>,
    /// Writes of the model and commands allowed for a chat, per project:
    /// such a command must not run what a write changes before or while it
    /// runs (review of 3.12., finding 6; security review 28.12., finding 5).
    writes: Mutex<HashMap<String, ProjectWrites>>,
    /// One write at a time per project, held from checking a write again
    /// to its end: two writes the rules let through alone could together
    /// put an install script into `package.json`.
    write_order: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Calls per chat that run or wait, see [`CHAT_CALLS`].
    calls: Mutex<HashMap<String, usize>>,
    /// No desktop notifications (`HEARTH_TRAY_QUIET`, tests).
    quiet: bool,
    /// One writer at a time per file the broker keeps (waiting approvals,
    /// chat grants, records): calls asking in parallel lost questions and
    /// records to fsguard, which refuses a write when the file changed
    /// between its check and the write.
    files: [Mutex<()>; 3],
}

/// What [`Broker::writes`] counts for one project.
#[derive(Debug, Default)]
struct ProjectWrites {
    /// Writes started so far, counted from their start.
    started: u64,
    /// Writes under way.
    writing: usize,
    /// Commands under way that the user allowed for the whole chat.
    commands: usize,
}

/// A write, or a command allowed for the chat, under way in a project;
/// counted in [`Broker::writes`] until dropped.
struct Underway<'a> {
    broker: &'a Broker,
    project: String,
    write: bool,
}

impl Drop for Underway<'_> {
    fn drop(&mut self) {
        let mut writes = lock(&self.broker.writes);
        if let Some(state) = writes.get_mut(&self.project) {
            if self.write {
                state.writing -= 1;
            } else {
                state.commands -= 1;
            }
        }
    }
}

/// Index into [`Broker::files`].
const APPROVALS_FILE: usize = 0;
const GRANTS_FILE: usize = 1;
const RECORD_FILE: usize = 2;

/// A call's place among [`CHAT_CALLS`]; given back when the call ends,
/// also if it panics.
struct Slot {
    broker: Arc<Broker>,
    session: String,
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut calls = lock(&self.broker.calls);
        if let Some(count) = calls.get_mut(&self.session) {
            *count -= 1;
            if *count == 0 {
                calls.remove(&self.session);
            }
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_secs())
}

/// The computer's system, as the server's chat model is told.
pub fn os_name() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

/// What a project in the direct mode tells the server.
pub fn info(config: &ConfigDir, name: &ProjectName, host: &HostConfig) -> Option<HostInfo> {
    let project = config.project(name).ok()?;
    Some(HostInfo {
        root: project.path.display().to_string(),
        os: os_name().to_owned(),
        shell: Shell::detect().name,
        browser_approvals: host.browser_approvals,
        writes: Some(
            match host.writes {
                HostWrites::Ask => "ask",
                HostWrites::Free => "free",
            }
            .to_owned(),
        ),
    })
}

impl Broker {
    /// A broker that sends to the server through `out`; it watches for
    /// answers on this computer until it is dropped.
    pub fn start(config: ConfigDir, mode: Mode, out: Sender<DeviceMessage>) -> Arc<Broker> {
        let quiet = std::env::var_os("HEARTH_TRAY_QUIET").is_some();
        Broker::launch(config, mode, out, quiet)
    }

    fn launch(
        config: ConfigDir,
        mode: Mode,
        out: Sender<DeviceMessage>,
        quiet: bool,
    ) -> Arc<Broker> {
        // Answers of an earlier run wait for nobody.
        inbox::clear(config.root());
        let broker = Arc::new(Broker {
            config,
            mode,
            out,
            chats: Mutex::new(HashMap::new()),
            waiting: Mutex::new(HashMap::new()),
            running: Mutex::new(HashMap::new()),
            stopped: Arc::new(AtomicBool::new(false)),
            writes: Mutex::new(HashMap::new()),
            write_order: Mutex::new(HashMap::new()),
            calls: Mutex::new(HashMap::new()),
            quiet,
            files: Default::default(),
        });
        let watcher = Arc::downgrade(&broker);
        let stopped = Arc::clone(&broker.stopped);
        thread::spawn(move || {
            while !stopped.load(Ordering::Relaxed) {
                thread::sleep(INBOX_POLL);
                let Some(broker) = watcher.upgrade() else {
                    return;
                };
                broker.take_answers_here();
                for id in inbox::take_revocations(broker.config.root()) {
                    broker.revoke(None, &id);
                }
            }
        });
        broker
    }

    /// Ends everything: waiting questions are denied, running commands end.
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Relaxed);
        for waiting in lock(&self.waiting).values() {
            let _ = waiting.answer.send((Decision::Deny, By::Timeout));
        }
        for cancel in lock(&self.running).values() {
            cancel.store(true, Ordering::Relaxed);
        }
        inbox::clear(self.config.root());
    }

    fn take_answers_here(&self) {
        let waiting = lock(&self.waiting);
        for (id, entry) in waiting.iter() {
            if let Some(decision) = inbox::take(self.config.root(), id) {
                let _ = entry.answer.send((decision, By::Computer));
            }
        }
    }

    /// Writes started in `project` so far.
    fn writes_so_far(&self, project: &str) -> u64 {
        lock(&self.writes)
            .get(project)
            .map_or(0, |state| state.started)
    }

    /// The lock that keeps writes of `project` one at a time.
    fn write_order(&self, project: &str) -> Arc<Mutex<()>> {
        Arc::clone(
            lock(&self.write_order)
                .entry(project.to_owned())
                .or_default(),
        )
    }

    /// Counts a write of `project` from now on and takes the commands
    /// allowed for its chats back; the error is the answer to the model
    /// while such a command runs, which would run what the write changes.
    /// Also gives the chats whose grants went.
    fn begin_write(&self, project: &str) -> Result<(Underway<'_>, Vec<String>), String> {
        let mut writes = lock(&self.writes);
        let state = writes.entry(project.to_owned()).or_default();
        if state.commands > 0 {
            return Err(
                "A command the user allowed for the whole chat runs in this project now, and it would run what this write changes. Wait for its result, then write again.".to_owned(),
            );
        }
        state.started += 1;
        state.writing += 1;
        // Under the same lock as the count: a command that reads the count
        // after this finds its grant gone, one that read it before finds
        // the count changed. Every chat of the project: they all run the
        // same files.
        let dropped = lock(&self.chats)
            .iter_mut()
            .filter(|(_, chat)| chat.project == project)
            .filter_map(|(id, chat)| chat.session.wrote().then(|| id.clone()))
            .collect();
        let underway = Underway {
            broker: self,
            project: project.to_owned(),
            write: true,
        };
        Ok((underway, dropped))
    }

    /// Counts a command allowed for the chat as running in `project`,
    /// unless a write started since `planned` (the count before its plan)
    /// or one is under way; the error is the answer to the model.
    fn begin_command(&self, project: &str, planned: u64) -> Result<Underway<'_>, String> {
        let mut writes = lock(&self.writes);
        let state = writes.entry(project.to_owned()).or_default();
        if state.started != planned || state.writing > 0 {
            return Err(
                "Files in the project changed while this command was planned; call it again."
                    .to_owned(),
            );
        }
        state.commands += 1;
        Ok(Underway {
            broker: self,
            project: project.to_owned(),
            write: false,
        })
    }

    fn publish(&self) {
        // Held from the snapshot to the write, so the last snapshot wins.
        let _file = lock(&self.files[APPROVALS_FILE]);
        let mut pending: Vec<inbox::Pending> = lock(&self.waiting)
            .values()
            .map(|waiting| waiting.info.clone())
            .collect();
        // Oldest first, always the same order: cards that jumped under the
        // pointer let a click answer another question (review of 1.12.,
        // finding 46).
        pending.sort_by(|a, b| (a.since, &a.id).cmp(&(b.since, &b.id)));
        if let Err(error) = inbox::write_pending(self.config.root(), &pending) {
            say(
                self.mode,
                &tr!(
                    "Offene Freigaben nicht gespeichert: {error}",
                    "Waiting approvals not saved: {error}"
                ),
            );
        }
    }

    /// A tool call from the server; answered on its own thread, or at once
    /// with an error when too many calls run or wait already.
    pub fn call(self: &Arc<Self>, call: HostCall) {
        let slot = match self.reserve(&call.session) {
            Ok(slot) => slot,
            Err(text) => {
                self.answer(&call, &host::Output::error(text));
                return;
            }
        };
        let broker = Arc::clone(self);
        let ids = (call.session.clone(), call.call.clone());
        let spawned = thread::Builder::new().spawn(move || {
            let _slot = slot;
            let output = broker.handle(&call);
            broker.answer(&call, &output);
        });
        if let Err(error) = spawned {
            say(
                self.mode,
                &tr!(
                    "Werkzeugaufruf nicht gestartet: {error}",
                    "Tool call not started: {error}"
                ),
            );
            let _ = self.out.send(DeviceMessage::HostResult {
                session: ids.0,
                call: ids.1,
                output: "The computer could not start this call; try again later.".to_owned(),
                is_error: true,
                exit_code: None,
            });
        }
    }

    fn answer(&self, call: &HostCall, output: &host::Output) {
        let _ = self.out.send(DeviceMessage::HostResult {
            session: call.session.clone(),
            call: call.call.clone(),
            output: truncate(&output.text, MAX_TOOL_OUTPUT),
            is_error: output.is_error,
            exit_code: output.exit_code,
        });
    }

    /// A place for one more call of `session`, see [`CHAT_CALLS`] and
    /// [`ALL_CALLS`]; the error is the answer to the model.
    fn reserve(self: &Arc<Self>, session: &str) -> Result<Slot, String> {
        let mut calls = lock(&self.calls);
        if calls.get(session).copied().unwrap_or(0) >= CHAT_CALLS {
            return Err(format!(
                "Too many tool calls of this chat run or wait for approval at once (at most {CHAT_CALLS}); wait for their results, then call again."
            ));
        }
        if calls.values().sum::<usize>() >= ALL_CALLS {
            return Err(format!(
                "Too many tool calls run on this computer at once (at most {ALL_CALLS}); wait for the results, then call again."
            ));
        }
        *calls.entry(session.to_owned()).or_default() += 1;
        Ok(Slot {
            broker: Arc::clone(self),
            session: session.to_owned(),
        })
    }

    /// Ends a call: a waiting question counts as denied, a running command
    /// ends.
    pub fn cancel(&self, session: &str, call: &str) {
        for waiting in lock(&self.waiting).values() {
            if waiting.session == session && waiting.call == call {
                let _ = waiting.answer.send((Decision::Deny, By::Timeout));
            }
        }
        if let Some(cancel) = lock(&self.running).get(&(session.to_owned(), call.to_owned())) {
            cancel.store(true, Ordering::Relaxed);
        }
    }

    /// The chat's answer; taken only where the project allows answers from
    /// the chat, read fresh from its file.
    pub fn decide_from_browser(&self, session: &str, approval: &str, decision: Decision) {
        let waiting = lock(&self.waiting);
        let Some(entry) = waiting
            .get(approval)
            .filter(|entry| entry.session == session)
        else {
            return;
        };
        let allowed = ProjectName::new(&entry.info.project)
            .ok()
            .and_then(|name| self.config.project_config(&name).ok())
            .is_some_and(|project| project.host.enabled && project.host.browser_approvals);
        if allowed {
            let _ = entry.answer.send((decision, By::Browser));
        } else {
            say(
                self.mode,
                &tr!(
                    "Antwort aus dem Browser auf {approval} ignoriert: Das Projekt erlaubt Freigaben nur an diesem Rechner.",
                    "Answer from the browser to {approval} ignored: the project allows approvals on this computer only."
                ),
            );
        }
    }

    /// Forgets a chat's "for this chat" answers (chat unlinked or deleted).
    pub fn close(&self, session: &str) {
        let had = lock(&self.chats)
            .remove(session)
            .is_some_and(|chat| !chat.session.grants().is_empty());
        if had {
            self.publish_grants(session);
        }
    }

    /// The chat's request to take a "for this chat" answer back; taken
    /// always, since it only takes a right away.
    pub fn revoke_from_browser(&self, session: &str, grant: &str) {
        self.revoke(Some(session), grant);
    }

    /// Takes a "for this chat" answer back, in `session` or in any chat.
    fn revoke(&self, session: Option<&str>, grant: &str) {
        let revoked = {
            let mut chats = lock(&self.chats);
            chats
                .iter_mut()
                .filter(|(id, _)| session.is_none_or(|session| session == id.as_str()))
                .find_map(|(id, chat)| chat.session.revoke(grant).then(|| id.clone()))
        };
        if let Some(session) = revoked {
            say(
                self.mode,
                &tr!(
                    "Freigabe {grant} für den Chat zurückgenommen.",
                    "Approval {grant} for the chat taken back."
                ),
            );
            self.publish_grants(&session);
        }
    }

    /// Lists every chat's "for this chat" answers for this computer and
    /// tells the server those of `session`.
    fn publish_grants(&self, session: &str) {
        let _file = lock(&self.files[GRANTS_FILE]);
        let (all, current) = {
            let chats = lock(&self.chats);
            let all: Vec<inbox::ChatGrants> = chats
                .iter()
                .filter(|(_, chat)| !chat.session.grants().is_empty())
                .map(|(id, chat)| inbox::ChatGrants {
                    project: chat.project.clone(),
                    chat: id.clone(),
                    title: chat.title.clone(),
                    grants: chat.session.grants().to_vec(),
                })
                .collect();
            let current = chats
                .get(session)
                .map(|chat| chat.session.grants().to_vec())
                .unwrap_or_default();
            (all, current)
        };
        if let Err(error) = inbox::write_grants(self.config.root(), &all) {
            say(
                self.mode,
                &tr!(
                    "Freigaben der Chats nicht gespeichert: {error}",
                    "Approvals of the chats not saved: {error}"
                ),
            );
        }
        let _ = self.out.send(DeviceMessage::HostGrants {
            session: session.to_owned(),
            grants: current,
        });
    }

    fn record(&self, project: &str, entry: &audit::Entry) {
        let _file = lock(&self.files[RECORD_FILE]);
        if let Err(error) = audit::record(self.config.root(), project, entry) {
            say(
                self.mode,
                &tr!(
                    "Protokoll nicht geschrieben: {error}",
                    "Record not written: {error}"
                ),
            );
        }
    }

    /// The project's direct mode, if it may run: offered to web chats and
    /// switched on here.
    fn host_config(&self, project: &str) -> Result<(ProjectName, HostConfig), String> {
        let name = ProjectName::new(project).map_err(|error| error.to_string())?;
        let raw = self
            .config
            .project_config(&name)
            .map_err(|error| error.to_string())?;
        if !raw.remote.enabled || !raw.host.enabled {
            return Err(format!(
                "The direct mode is off for project {project} on the computer; tools cannot run."
            ));
        }
        Ok((name, raw.host))
    }

    /// A copy of the chat's session to plan or run with; made anew when the
    /// project's rules changed (its "for this chat" answers go with it).
    fn session_for(
        &self,
        call: &HostCall,
        name: &ProjectName,
        host: &HostConfig,
    ) -> Result<Session, String> {
        let mut chats = lock(&self.chats);
        if let Some(chat) = chats.get_mut(&call.session)
            && chat.project == call.project
            && chat.host == *host
        {
            chat.title.clone_from(&call.conversation.title);
            return Ok(chat.session.clone());
        }
        let project = self
            .config
            .project(name)
            .map_err(|error| error.to_string())?;
        let policy = Policy::new(
            &project.path,
            &host::hearth_folders(self.config.root()),
            host.writes == HostWrites::Ask,
        )
        .map_err(|error| error.0)?;
        let session = Session::new(policy, Shell::detect());
        let replaced = chats.insert(
            call.session.clone(),
            Chat {
                project: call.project.clone(),
                title: call.conversation.title.clone(),
                host: host.clone(),
                session: session.clone(),
            },
        );
        drop(chats);
        // Changed rules start over without the chat's earlier answers.
        if replaced.is_some_and(|chat| !chat.session.grants().is_empty()) {
            self.publish_grants(&call.session);
        }
        Ok(session)
    }

    fn handle(&self, call: &HostCall) -> host::Output {
        if !valid_chat_id(&call.session) {
            return host::Output::error("Invalid chat id.");
        }
        let (name, config) = match self.host_config(&call.project) {
            Ok(found) => found,
            Err(text) => return host::Output::error(text),
        };
        let Some(tool) = call.parse() else {
            return host::Output::error("Unknown tool or invalid input.");
        };
        // Read before the copy of the session: a write that starts after
        // this changes the count, one that started before took the chat's
        // command grants out of what the copy holds.
        let written = self.writes_so_far(&call.project);
        let session = match self.session_for(call, &name, &config) {
            Ok(session) => session,
            Err(text) => return host::Output::error(text),
        };
        let target = describe(&tool);
        let (decision, by) = match session.plan(&tool) {
            Plan::Run => ("free", "rules"),
            Plan::Refuse(text) => {
                self.record(
                    &call.project,
                    &audit::Entry::now(&call.session, tool.name(), &target, "refused", "rules"),
                );
                return host::Output::error(text);
            }
            Plan::Ask(request) => match self.ask(call, &config, &request, tool.preview()) {
                None => {
                    self.record(
                        &call.project,
                        &audit::Entry::now(&call.session, tool.name(), &target, "refused", "limit"),
                    );
                    return host::Output::error(format!(
                        "Too many approvals wait for the user already (at most {CHAT_QUESTIONS} per chat, {ALL_QUESTIONS} in all); wait for the answers, then call again."
                    ));
                }
                Some((Decision::Deny, by)) => {
                    self.record(
                        &call.project,
                        &audit::Entry::now(&call.session, tool.name(), &target, "deny", by.wire()),
                    );
                    return host::Output::error(match by {
                        By::Timeout => {
                            "Nobody answered the approval in time; the call did not run."
                        }
                        _ => {
                            "The user denied this. Do not retry it; ask the user what to do instead."
                        }
                    });
                }
                Some((decision, by)) => {
                    let added = lock(&self.chats)
                        .get_mut(&call.session)
                        .is_some_and(|chat| chat.session.grant(&request, decision));
                    if added {
                        self.publish_grants(&call.session);
                    }
                    (
                        if decision == Decision::Chat {
                            "chat"
                        } else {
                            "once"
                        },
                        by.wire(),
                    )
                }
            },
        };
        // Refused for what other calls do meanwhile, recorded like a refusal
        // of the rules.
        let busy = |text: String| {
            self.record(
                &call.project,
                &audit::Entry::now(&call.session, tool.name(), &target, "refused", "busy"),
            );
            host::Output::error(text)
        };
        let writes = matches!(tool, ToolCall::Write { .. } | ToolCall::Edit { .. });
        let order = writes.then(|| self.write_order(&call.project));
        let _order = order.as_deref().map(lock);
        // A write the rules let through is checked again in its turn: a
        // write before it may have changed the file it edits (`package.json`).
        if writes && decision == "free" && session.plan(&tool) != Plan::Run {
            return busy(
                "The file changed while this write waited for its turn; read it again, then call again."
                    .to_owned(),
            );
        }
        let _underway = if writes {
            match self.begin_write(&call.project) {
                Ok((underway, dropped)) => {
                    for chat in dropped {
                        self.publish_grants(&chat);
                    }
                    Some(underway)
                }
                Err(text) => return busy(text),
            }
        } else if matches!(tool, ToolCall::Shell { .. }) && matches!(decision, "free" | "chat") {
            // Allowed for the chat, so nobody looks at it now: it must not
            // run what a write changed since it was planned, nor while it
            // runs (security review 28.12., finding 5). One the user just
            // allowed for the chat ran past their eyes; it counts from now.
            let planned = if decision == "free" {
                written
            } else {
                self.writes_so_far(&call.project)
            };
            match self.begin_command(&call.project, planned) {
                Ok(underway) => Some(underway),
                Err(text) => return busy(text),
            }
        } else {
            None
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let key = (call.session.clone(), call.call.clone());
        lock(&self.running).insert(key.clone(), Arc::clone(&cancel));
        let output = session.execute(&tool, &cancel);
        lock(&self.running).remove(&key);
        let mut entry = audit::Entry::now(&call.session, tool.name(), &target, decision, by);
        entry.exit = output.exit_code;
        entry.error = output.is_error;
        self.record(&call.project, &entry);
        if matches!(tool, ToolCall::Shell { .. }) {
            say(
                self.mode,
                &tr!(
                    "{}: Befehl ausgeführt ({by}): {}",
                    "{}: command run ({by}): {}",
                    call.project,
                    truncate(&target, 200)
                ),
            );
        }
        output
    }

    /// Asks the user and waits for the answer; `None` without asking when
    /// too many questions wait already ([`CHAT_QUESTIONS`],
    /// [`ALL_QUESTIONS`]).
    fn ask(
        &self,
        call: &HostCall,
        config: &HostConfig,
        request: &Request,
        preview: Option<String>,
    ) -> Option<(Decision, By)> {
        // Jev's rating only for commands; a high one takes "for this chat"
        // away, so such a command is looked at every time.
        let assessment = matches!(request, Request::Command { .. })
            .then(|| call.assessment())
            .flatten();
        let (answer, answers) = mpsc::channel();
        // Counted and added under one lock, so parallel calls cannot all
        // pass the limit.
        let mut waiting = lock(&self.waiting);
        let of_chat = waiting
            .values()
            .filter(|entry| entry.session == call.session)
            .count();
        if of_chat >= CHAT_QUESTIONS || waiting.len() >= ALL_QUESTIONS {
            return None;
        }
        let id = loop {
            let id = inbox::new_id();
            if !waiting.contains_key(&id) {
                break id;
            }
        };
        let info = inbox::Pending {
            id: id.clone(),
            project: call.project.clone(),
            chat: call.session.clone(),
            title: call.conversation.title.clone(),
            request: request.clone(),
            summary: request.summary(),
            why: request.why(),
            chat_wide: request.chat_wide() && !assessment.as_ref().is_some_and(|a| a.high()),
            browser: config.browser_approvals,
            since: now_secs(),
            assessment,
            preview,
        };
        waiting.insert(
            id.clone(),
            Waiting {
                session: call.session.clone(),
                call: call.call.clone(),
                answer,
                info: info.clone(),
            },
        );
        drop(waiting);
        self.publish();
        if !self.quiet {
            notify_desktop(&info);
        }
        let _ = self
            .out
            .send(approval_message(call, &info, ApprovalState::Pending, None));
        say(
            self.mode,
            &tr!(
                "{}: Freigabe {id} wartet: {}",
                "{}: approval {id} waits: {}",
                call.project,
                truncate(&info.summary, 200)
            ),
        );

        let started = Instant::now();
        let (decision, by) = loop {
            match answers.recv_timeout(Duration::from_millis(500)) {
                Ok(answer) => break answer,
                Err(RecvTimeoutError::Disconnected) => break (Decision::Deny, By::Timeout),
                Err(RecvTimeoutError::Timeout) if started.elapsed() >= ANSWER_TIMEOUT => {
                    break (Decision::Deny, By::Timeout);
                }
                Err(RecvTimeoutError::Timeout) => {}
            }
        };
        // "For this chat" only where it is offered.
        let decision = if decision == Decision::Chat && !info.chat_wide {
            Decision::Once
        } else {
            decision
        };
        lock(&self.waiting).remove(&id);
        self.publish();
        let _ = self.out.send(approval_message(
            call,
            &info,
            ApprovalState::Resolved,
            Some((decision, by)),
        ));
        Some((decision, by))
    }
}

impl Drop for Broker {
    fn drop(&mut self) {
        self.stop();
    }
}

fn approval_message(
    call: &HostCall,
    info: &inbox::Pending,
    state: ApprovalState,
    answer: Option<(Decision, By)>,
) -> DeviceMessage {
    DeviceMessage::HostApproval {
        session: call.session.clone(),
        info: HostApprovalInfo {
            approval: info.id.clone(),
            call: call.call.clone(),
            state,
            request: info.request.clone(),
            summary: truncate(&info.summary, 480),
            why: truncate(&info.why, 980),
            chat_wide: info.chat_wide,
            browser: info.browser,
            decision: answer.map(|(decision, _)| decision),
            by: answer.map(|(_, by)| by.wire().to_owned()),
        },
    }
}

/// Tells the user on the desktop that a question waits. On Windows the
/// tray icon does that (it reads `host-approvals.json`); elsewhere there is
/// no tray yet, so the service itself asks the desktop: `notify-send` with
/// an "Open" action that starts the app (Linux), or a notification through
/// `osascript` (macOS). Best effort: without them the app and `hearth
/// host` still show the question.
fn notify_desktop(info: &inbox::Pending) {
    if cfg!(windows) {
        return;
    }
    let title = "Hearth";
    let mut body = tr!(
        "{}: {} – wartet auf deine Freigabe",
        "{}: {} – waits for your approval",
        info.project,
        info.summary
    );
    if let Some(assessment) = &info.assessment {
        body.push_str(&format!(" ({})", assessment.text()));
    }
    let app = std::env::current_exe()
        .ok()
        .map(|exe| exe.with_file_name("hearth-app"));
    thread::spawn(move || {
        if cfg!(target_os = "macos") {
            let quote = |text: &str| text.replace('\\', "\\\\").replace('"', "\\\"");
            let _ = std::process::Command::new("osascript")
                .arg("-e")
                .arg(format!(
                    "display notification \"{}\" with title \"{title}\"",
                    quote(&body)
                ))
                .output();
            return;
        }
        let open = hearth_core::lang::tr("Öffnen", "Open");
        // --wait and --action need libnotify 0.8; older ones fail on them,
        // then the plain notification follows.
        let answered = std::process::Command::new("notify-send")
            .args(["--app-name=Hearth", "--urgency=critical", "--wait"])
            .arg(format!("--action=open={open}"))
            .args([title, &body])
            .output();
        match answered {
            Ok(output) if output.status.success() => {
                if String::from_utf8_lossy(&output.stdout).trim() == "open"
                    && let Some(app) = app.filter(|app| {
                        hearth_core::files::probe(app) == Some(hearth_core::files::Kind::File)
                    })
                {
                    let _ = std::process::Command::new(app)
                        .args(["--page", "approvals"])
                        .spawn();
                }
            }
            _ => {
                let _ = std::process::Command::new("notify-send")
                    .args(["--app-name=Hearth", "--urgency=critical", title, &body])
                    .output();
            }
        }
    });
}

/// The path or command of a call, for the record.
fn describe(tool: &ToolCall) -> String {
    match tool {
        ToolCall::Read { path, .. }
        | ToolCall::Write { path, .. }
        | ToolCall::Edit { path, .. } => path.clone(),
        ToolCall::List { path } => path.clone().unwrap_or_else(|| ".".to_owned()),
        ToolCall::Find { pattern, path } | ToolCall::Grep { pattern, path, .. } => {
            format!("{} in {}", pattern, path.as_deref().unwrap_or("."))
        }
        ToolCall::Shell { command, .. } => command.clone(),
    }
}

#[cfg(test)]
mod tests;

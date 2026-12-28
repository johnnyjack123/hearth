#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use std::path::Path;
use std::sync::mpsc::Receiver;

use hearth_core::config::{HostChange, RemoteChange};
use serde_json::json;

use super::*;

/// A configuration with one project in the direct mode, offered to web
/// chats, as after `hearth init`.
fn direct_project(dir: &Path) -> (ConfigDir, String) {
    let repo = dir.join("demo");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    let config = ConfigDir::new(dir.join("home"));
    let project = config.create_project(&repo).unwrap();
    let remote = RemoteChange {
        enabled: Some(true),
        ..Default::default()
    };
    config.set_remote(&project.name, remote).unwrap();
    let host = HostChange {
        enabled: Some(true),
        ..Default::default()
    };
    config.set_host(&project.name, host).unwrap();
    (config, project.name.to_string())
}

/// A command, which always waits for the user.
fn shell(project: &str, chat: &str, n: usize) -> HostCall {
    serde_json::from_value(serde_json::json!({
        "session": chat, "project": project,
        "conversation": { "id": chat, "title": null },
        "call": format!("call-{n}"), "tool": "shell",
        "input": { "command": format!("echo {n}") }
    }))
    .unwrap()
}

/// The next `count` results the broker sent: whether each was an error,
/// and its text.
fn results(messages: &Receiver<DeviceMessage>, count: usize) -> Vec<(bool, String)> {
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut found = Vec::new();
    while found.len() < count {
        let left = deadline.saturating_duration_since(Instant::now());
        match messages.recv_timeout(left) {
            Ok(DeviceMessage::HostResult {
                is_error, output, ..
            }) => found.push((is_error, output)),
            Ok(_) => {}
            Err(_) => panic!("only {} of {count} results arrived", found.len()),
        }
    }
    found
}

/// A tool call of `chat` in `project`.
fn tool(project: &str, chat: &str, call: &str, tool: &str, input: serde_json::Value) -> HostCall {
    serde_json::from_value(json!({
        "session": chat, "project": project,
        "conversation": { "id": chat, "title": null },
        "call": call, "tool": tool, "input": input
    }))
    .unwrap()
}

/// The results of `calls`, by call id: whether each was an error, and its
/// text.
fn results_of(
    messages: &Receiver<DeviceMessage>,
    calls: &[&str],
) -> HashMap<String, (bool, String)> {
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut found = HashMap::new();
    while calls.iter().any(|call| !found.contains_key(*call)) {
        let left = deadline.saturating_duration_since(Instant::now());
        match messages.recv_timeout(left) {
            Ok(DeviceMessage::HostResult {
                call,
                is_error,
                output,
                ..
            }) => {
                found.insert(call, (is_error, output));
            }
            Ok(_) => {}
            Err(_) => panic!("results of {calls:?} missing, got {found:?}"),
        }
    }
    found
}

/// Lets `chat` run `command` without asking, as "for this chat" does.
fn allow_for_chat(broker: &Broker, config: &ConfigDir, project: &str, chat: &str, command: &str) {
    let call = tool(
        project,
        chat,
        "setup",
        "shell",
        json!({ "command": command }),
    );
    let name = ProjectName::new(project).unwrap();
    let host = config.project_config(&name).unwrap().host;
    let session = broker.session_for(&call, &name, &host).unwrap();
    let Plan::Ask(request) = session.plan(&call.parse().unwrap()) else {
        panic!("a command asks first");
    };
    let mut chats = lock(&broker.chats);
    assert!(
        chats
            .get_mut(chat)
            .unwrap()
            .session
            .grant(&request, Decision::Chat)
    );
}

/// Waits for the first question on the computer.
fn first_question(config: &ConfigDir) -> inbox::Pending {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(question) = inbox::read_pending(config.root()).into_iter().next() {
            return question;
        }
        assert!(Instant::now() < deadline, "no question came");
        thread::sleep(Duration::from_millis(20));
    }
}

/// Waits until `expected` questions wait on the computer, then a moment
/// more for any beyond them, and returns them. The broker writes them one
/// after another; on a slow runner that took over a second, and waiting
/// only for the count to hold still returned 4 of 12.
fn questions_up_to(config: &ConfigDir, expected: usize) -> Vec<inbox::Pending> {
    let deadline = Instant::now() + Duration::from_secs(20);
    while inbox::read_pending(config.root()).len() < expected && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(50));
    }
    thread::sleep(Duration::from_millis(500));
    inbox::read_pending(config.root())
}

#[test]
fn a_flood_of_calls_leaves_few_threads_and_questions() {
    let dir = tempfile::tempdir().unwrap();
    hearth_core::files::allow(dir.path(), hearth_core::files::ALL).unwrap();
    let (config, project) = direct_project(dir.path());
    let (out, messages) = mpsc::channel();
    let broker = Broker::launch(config.clone(), Mode::Foreground, out, true);

    for n in 0..100 {
        broker.call(shell(&project, "chat-1", n));
        assert!(lock(&broker.calls).get("chat-1").copied().unwrap_or(0) <= CHAT_CALLS);
    }
    // Everything beyond the questions that may wait is answered at once.
    let refused = results(&messages, 100 - CHAT_QUESTIONS);
    assert!(refused.iter().all(|(error, _)| *error));
    assert!(
        refused
            .iter()
            .any(|(_, text)| text.contains("Too many tool calls"))
    );
    assert!(
        refused
            .iter()
            .any(|(_, text)| text.contains("Too many approvals"))
    );
    let open = questions_up_to(&config, CHAT_QUESTIONS);
    assert_eq!(open.len(), CHAT_QUESTIONS, "{open:?}");
    assert_eq!(lock(&broker.calls).get("chat-1"), Some(&CHAT_QUESTIONS));

    // Other chats still get their questions, up to the limit for all.
    for chat in 2..=10 {
        for n in 0..2 {
            broker.call(shell(&project, &format!("chat-{chat}"), n));
        }
    }
    let refused = results(&messages, 3 + 9 * 2 - ALL_QUESTIONS);
    assert!(
        refused
            .iter()
            .all(|(error, text)| *error && text.contains("Too many approvals"))
    );
    assert_eq!(questions_up_to(&config, ALL_QUESTIONS).len(), ALL_QUESTIONS);

    // Stopping denies what waits and gives every place back.
    broker.stop();
    let denied = results(&messages, ALL_QUESTIONS);
    assert!(denied.iter().all(|(error, _)| *error));
    let deadline = Instant::now() + Duration::from_secs(10);
    while !lock(&broker.calls).is_empty() {
        assert!(Instant::now() < deadline, "calls still counted");
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_command_allowed_for_the_chat_never_runs_what_a_write_changes() {
    // Security review 28.12., finding 5.
    let dir = tempfile::tempdir().unwrap();
    hearth_core::files::allow(dir.path(), hearth_core::files::ALL).unwrap();
    let (config, project) = direct_project(dir.path());
    let notes = dir.path().join("demo").join("notes.txt");
    std::fs::write(&notes, "before").unwrap();
    let (out, messages) = mpsc::channel();
    let broker = Broker::launch(config.clone(), Mode::Foreground, out, true);
    // `sleep` and `cat` are in bash and in PowerShell alike.
    let command = "sleep 4; cat notes.txt";
    allow_for_chat(&broker, &config, &project, "chat-1", command);
    let run = |call: &str| {
        let input = json!({ "command": command });
        tool(&project, "chat-1", call, "shell", input)
    };
    let write = |call: &str, chat: &str| {
        let input = json!({ "path": "notes.txt", "content": "after" });
        tool(&project, chat, call, "write", input)
    };

    // While the command runs, writes of this chat and of others are
    // refused, and it runs the file as it was.
    broker.call(run("run-1"));
    let deadline = Instant::now() + Duration::from_secs(20);
    while lock(&broker.writes)
        .get(&project)
        .is_none_or(|state| state.commands == 0)
    {
        assert!(Instant::now() < deadline, "the command never started");
        thread::sleep(Duration::from_millis(10));
    }
    broker.call(write("write-1", "chat-1"));
    broker.call(write("write-2", "chat-2"));
    let found = results_of(&messages, &["run-1", "write-1", "write-2"]);
    let (error, text) = &found["run-1"];
    assert!(!error && text.contains("before"), "{text}");
    for id in ["write-1", "write-2"] {
        let (error, text) = &found[id];
        assert!(
            *error && text.contains("allowed for the whole chat"),
            "{text}"
        );
    }
    assert_eq!(std::fs::read_to_string(&notes).unwrap(), "before");

    // A write first takes the grant back, also from another chat: the
    // command asks again.
    broker.call(write("write-3", "chat-2"));
    let found = results_of(&messages, &["write-3"]);
    let (error, text) = &found["write-3"];
    assert!(!error, "{text}");
    assert_eq!(std::fs::read_to_string(&notes).unwrap(), "after");
    broker.call(run("run-2"));
    let question = first_question(&config);
    assert_eq!(question.chat, "chat-1");
    inbox::submit(config.root(), &question.id, Decision::Deny).unwrap();
    let found = results_of(&messages, &["run-2"]);
    let (error, text) = &found["run-2"];
    assert!(*error && text.contains("denied"), "{text}");

    // A write that starts between the plan of such a command and its run,
    // or that runs then, stops it as well; one that ended before its plan
    // does not.
    let planned = broker.writes_so_far(&project);
    let (writing, _) = broker.begin_write(&project).unwrap();
    assert!(broker.begin_command(&project, planned).is_err());
    drop(writing);
    assert!(broker.begin_command(&project, planned).is_err());
    let running = broker
        .begin_command(&project, broker.writes_so_far(&project))
        .unwrap();
    assert!(broker.begin_write(&project).is_err());
    drop(running);
    assert!(broker.begin_write(&project).is_ok());
    broker.stop();
}

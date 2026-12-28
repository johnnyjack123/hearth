#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use std::path::Path;
use std::sync::mpsc::Receiver;

use hearth_core::config::{HostChange, RemoteChange};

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

/// Waits until the questions on the computer settle, then returns them.
fn settled_questions(config: &ConfigDir) -> Vec<inbox::Pending> {
    let mut last = usize::MAX;
    for _ in 0..40 {
        thread::sleep(Duration::from_millis(100));
        let now = inbox::read_pending(config.root()).len();
        if now == last {
            break;
        }
        last = now;
    }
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
    let open = settled_questions(&config);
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
    assert_eq!(settled_questions(&config).len(), ALL_QUESTIONS);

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

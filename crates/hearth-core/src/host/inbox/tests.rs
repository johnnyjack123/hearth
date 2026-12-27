#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;

#[test]
fn answers_go_through_files() {
    let tmp = crate::files::testing::test_dir();
    let id = new_id();
    assert!(valid_id(&id), "{id}");
    assert_eq!(take(tmp.path(), &id), None);
    submit(tmp.path(), &id, Decision::Chat).unwrap();
    assert_eq!(take(tmp.path(), &id), Some(Decision::Chat));
    // Taken once.
    assert_eq!(take(tmp.path(), &id), None);
    assert!(submit(tmp.path(), "../x", Decision::Once).is_err());
    assert!(!valid_id("ABCDE0"));
}

#[test]
fn the_list_of_waiting_questions_round_trips() {
    let tmp = crate::files::testing::test_dir();
    let pending = Pending {
        id: "ABC234".to_owned(),
        project: "demo".to_owned(),
        chat: "chat-1".to_owned(),
        title: Some("Build".to_owned()),
        request: Request::Command {
            command: "cargo test".to_owned(),
            shell: "bash".to_owned(),
            cwd: "/x".to_owned(),
        },
        summary: "Run command: cargo test".to_owned(),
        why: "…".to_owned(),
        chat_wide: true,
        browser: false,
        since: 1,
        assessment: Assessment::from_wire(0.8, "jev"),
        preview: Some("[core]".to_owned()),
    };
    write_pending(tmp.path(), std::slice::from_ref(&pending)).unwrap();
    assert_eq!(read_pending(tmp.path()), vec![pending]);
    write_pending(tmp.path(), &[]).unwrap();
    assert!(read_pending(tmp.path()).is_empty());
}

#[test]
fn grants_are_listed_and_taken_back_through_files() {
    let tmp = crate::files::testing::test_dir();
    let chats = vec![ChatGrants {
        project: "demo".to_owned(),
        chat: "chat-1".to_owned(),
        title: None,
        grants: vec![Grant {
            id: "ABC234".to_owned(),
            kind: super::super::GrantKind::Command,
            target: "cargo test".to_owned(),
        }],
    }];
    write_grants(tmp.path(), &chats).unwrap();
    assert_eq!(read_grants(tmp.path()), chats);
    request_revoke(tmp.path(), "ABC234").unwrap();
    assert!(request_revoke(tmp.path(), "../x").is_err());
    assert_eq!(take_revocations(tmp.path()), vec!["ABC234".to_owned()]);
    assert!(take_revocations(tmp.path()).is_empty());
    clear(tmp.path());
    assert!(read_grants(tmp.path()).is_empty());
}

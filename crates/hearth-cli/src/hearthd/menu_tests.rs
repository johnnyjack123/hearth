#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use std::fs;

use serde_json::json;

use super::*;

const DE: Language = Language { german: true };
const EN: Language = Language { german: false };

fn view(status: Value) -> View {
    View {
        status: Some(status),
        held: Vec::new(),
        files: Vec::new(),
        approvals: Vec::new(),
        quitting: false,
    }
}

fn actions(entries: &[Entry]) -> Vec<(String, Option<Action>)> {
    entries
        .iter()
        .filter_map(|e| match e {
            Entry::Item(label, action) => Some((label.clone(), action.clone())),
            Entry::Separator => None,
        })
        .collect()
}

#[test]
fn hearth_lang_overrides_windows() {
    assert!(!Language::select(Some("en"), || true).german);
    assert!(!Language::select(Some("EN-us"), || true).german);
    assert!(Language::select(Some("de"), || false).german);
    assert!(Language::select(Some(" de_AT "), || false).german);
    // Nothing or something unknown: Windows decides.
    assert!(!Language::select(None, || false).german);
    assert!(Language::select(None, || true).german);
    assert!(!Language::select(Some("fr"), || false).german);
    // Tests read German unless HEARTH_LANG says otherwise.
    let set = std::env::var("HEARTH_LANG").ok();
    let expected = Language::select(set.as_deref(), || true).german;
    assert_eq!(Language::current(|| false).german, expected);
}

#[test]
fn connected_with_a_question_and_a_held_merge() {
    let mut view = view(json!({
        "pid": 7, "connection": "connected", "server": "http://pi:8085", "error": null,
        "vm": "running", "replies": 0, "terminals": 0, "stopAt": 1_000 + 12 * 60,
        "questions": [
            { "session": "c1", "id": 3, "host": "example.com" },
            // Not a chat id: never part of a URL handed to Windows.
            { "session": "../x?y=1", "id": 4, "host": "example.org" }
        ]
    }));
    assert_eq!(view.questions().len(), 1);
    view.held.push(("demo".into(), "K7QF2M".into()));
    assert!(view.connected() && view.attention());
    let menu = actions(&DE.menu(&view, Path::new("C:/h/daemon.log"), 1_000));
    assert_eq!(menu[0], ("Verbunden mit pi:8085".into(), None));
    assert_eq!(
        menu[1],
        ("VM läuft · stoppt im Leerlauf in 12 min".into(), None)
    );
    // Before the server says its version: hearth's alone.
    assert_eq!(
        menu[2],
        (format!("hearth {}", env!("CARGO_PKG_VERSION")), None)
    );
    assert_eq!(menu[3].1, Some(Action::Open("http://pi:8085/c/c1".into())));
    assert_eq!(
        menu[4].1,
        Some(Action::Copy("hearth merge --approve K7QF2M".into()))
    );
    assert_eq!(menu[5].1, Some(Action::OpenApp(None)));
    assert_eq!(menu[6].1, Some(Action::Open("http://pi:8085".into())));
    assert_eq!(menu[7].1, Some(Action::StopVm));
    assert_eq!(menu[8].1, Some(Action::Open("C:/h/daemon.log".into())));
    assert_eq!(menu[9].1, Some(Action::Quit));
    let notices = DE.notices(&view);
    assert_eq!(notices.len(), 2);
    assert_eq!(notices[0].target.as_deref(), Some("http://pi:8085/c/c1"));
    assert!(notices[1].warning && notices[1].text.contains("K7QF2M"));
}

#[test]
fn questions_of_the_direct_mode_lead_to_the_app() {
    let temp = tempfile::tempdir().unwrap();
    crate::allow_config(temp.path()).unwrap();
    fs::write(
        temp.path().join("host-approvals.json"),
        r#"[{"id": "W7KD3P", "project": "werkstatt", "summary": "Befehl ausführen: cargo test"}]"#,
    )
    .unwrap();
    let view = View::read(temp.path(), 0);
    assert!(view.attention());
    let menu = actions(&DE.menu(&view, Path::new("log"), 0));
    assert_eq!(
        menu[3],
        (
            "Freigabe: Befehl ausführen: cargo test".into(),
            Some(Action::OpenApp(Some("approvals".into())))
        )
    );
    let notices = DE.notices(&view);
    assert_eq!(notices[0].key, "a:W7KD3P");
    assert_eq!(notices[0].target.as_deref(), Some(APP_APPROVALS));
    assert!(notices[0].text.contains("cargo test"));
}

#[test]
fn offline_or_unknown_offers_less() {
    let offline = view(json!({
        "pid": 7, "connection": "offline", "server": "http://pi:8085",
        "error": "Verbindungsaufbau", "vm": "stopped", "questions": []
    }));
    let menu = actions(&EN.menu(&offline, Path::new("log"), 0));
    assert_eq!(menu[0].0, "Not connected: Verbindungsaufbau");
    assert_eq!(menu[1].0, "VM off, starts when needed");
    // The VM is off: nothing to stop.
    assert_eq!(menu[5], ("Stop VM".into(), None));
    assert!(!offline.connected() && !offline.attention());

    let starting = View::default();
    let menu = actions(&DE.menu(&starting, Path::new("log"), 0));
    assert_eq!(menu[0].0, "Dienst startet …");
    assert_eq!(
        menu[3],
        ("Hearth öffnen".into(), Some(Action::OpenApp(None)))
    );
    assert_eq!(menu[4], ("Web-App öffnen".into(), None));
    let quitting = View {
        quitting: true,
        ..View::default()
    };
    let menu = actions(&DE.menu(&quitting, Path::new("log"), 0));
    assert_eq!(menu[0].0, "Wird beendet …");
    assert_eq!(menu.last().unwrap().1, None);
}

#[test]
fn status_files_of_other_runs_are_ignored() {
    let temp = tempfile::tempdir().unwrap();
    crate::allow_config(temp.path()).unwrap();
    fs::write(
        temp.path().join("daemon-status.json"),
        r#"{"pid": 42, "connection": "connected"}"#,
    )
    .unwrap();
    fs::create_dir(temp.path().join("merge-requests")).unwrap();
    fs::write(
        temp.path().join("merge-requests/K7QF2M.json"),
        r#"{"id": "K7QF2M", "project": "demo"}"#,
    )
    .unwrap();
    assert!(View::read(temp.path(), 42).connected());
    let other = View::read(temp.path(), 43);
    assert!(other.status.is_none());
    assert_eq!(other.held, [("demo".to_owned(), "K7QF2M".to_owned())]);
}

#[test]
fn program_files_wait_for_a_click() {
    let temp = tempfile::tempdir().unwrap();
    crate::allow_config(temp.path()).unwrap();
    fs::create_dir(temp.path().join("app-requests")).unwrap();
    fs::write(
        temp.path().join("app-requests/H3PX7Q.json"),
        r#"{"id": "H3PX7Q", "name": "tool", "title": "Mein Tool",
            "path": "C:\\Tools\\tool.zip", "kind": "Archiv (zip)", "size": 3145728,
            "created": 1}"#,
    )
    .unwrap();
    let view = View::read(temp.path(), 0);
    assert!(view.attention());
    let menu = actions(&DE.menu(&view, Path::new("log"), 0));
    assert_eq!(
        menu[3],
        (
            "Programm „Mein Tool“ freigeben …".into(),
            Some(Action::ApproveFile("H3PX7Q".into()))
        )
    );
    let notices = DE.notices(&view);
    assert_eq!(notices[0].file.as_deref(), Some("H3PX7Q"));
    let question = DE.approval_question(&view.files[0]);
    assert!(question.contains("C:\\Tools\\tool.zip"), "{question}");
    assert!(question.contains("Archiv (zip), 3.0 MB"), "{question}");
    // Since 0.5 a request says nothing about the file until approval.
    fs::write(
        temp.path().join("app-requests/H3PX7Q.json"),
        r#"{"id": "H3PX7Q", "name": "tool", "title": "Mein Tool",
            "path": "C:\\Tools\\tool.zip", "created": 1}"#,
    )
    .unwrap();
    let view = View::read(temp.path(), 0);
    let question = DE.approval_question(&view.files[0]);
    assert!(
        question.contains("prüft hearth beim Freigeben"),
        "{question}"
    );
}
#[test]
fn a_request_cannot_fake_lines_or_reorder_the_question() {
    // Security review of 28.12., finding 14.
    let temp = tempfile::tempdir().unwrap();
    crate::allow_config(temp.path()).unwrap();
    fs::create_dir(temp.path().join("app-requests")).unwrap();
    let request = json!({
        "id": "H3PX7Q", "name": "tool", "title": "Tool\u{202E}piz.exe",
        "path": "C:\\Tools\\tool.zip\n\nApp: harmless\u{200B}", "created": 1
    });
    fs::write(
        temp.path().join("app-requests/H3PX7Q.json"),
        request.to_string(),
    )
    .unwrap();
    let view = View::read(temp.path(), 0);
    let question = DE.approval_question(&view.files[0]);
    assert!(
        question.contains("C:\\Tools\\tool.zip<U+000A><U+000A>App: harmless<U+200B>"),
        "{question}"
    );
    assert!(question.contains("Tool<U+202E>piz.exe"), "{question}");
    assert!(!question.contains('\u{202E}') && !question.contains('\u{200B}'));
    let menu = actions(&DE.menu(&view, Path::new("log"), 0));
    assert!(
        menu.iter()
            .any(|(text, _)| text.contains("Tool<U+202E>piz.exe"))
    );
}

#[test]
fn the_tray_hides_what_sanitize_hides() {
    // Re-check 28.12., hint 6: the tray had a shorter list than
    // `sanitize`, and tags, U+00AD, U+180E, U+3164 or U+FFA0 in a path
    // from the browser went unseen into the approval dialog.
    for (hidden, shown) in [
        ("\u{E0041}\u{E0042}", "<U+E0041><U+E0042>"),
        ("\u{00AD}", "<U+00AD>"),
        ("\u{180E}", "<U+180E>"),
        ("\u{3164}", "<U+3164>"),
        ("\u{FFA0}", "<U+FFA0>"),
        ("\u{FC}\u{FE0F}", "\u{FC}<U+FE0F>"),
    ] {
        assert_eq!(
            visible(&format!("C:\\Tools\\a{hidden}.zip")),
            format!("C:\\Tools\\a{shown}.zip")
        );
    }
    let plain = "C:\\Tools\\K\u{F6}ln \u{65E5}\u{672C} \u{2764}\u{FE0F} 1\u{FE0F}\u{20E3}.zip";
    assert_eq!(visible(plain), plain);

    // Every character, alone and after a letter or a symbol with an emoji
    // look. Line breaks and tabs are the exception: `sanitize` keeps
    // them for the terminal, a dialog must not get lines it did not have.
    for c in (0..=0x10_FFFF).filter_map(char::from_u32) {
        if matches!(c, '\n' | '\t') {
            continue;
        }
        for previous in [None, Some('a'), Some('\u{2764}')] {
            let text: String = previous.into_iter().chain([c]).collect();
            assert_eq!(
                visible(&text) != text,
                hearth_core::sync::sanitize(&text) != text,
                "U+{:04X} after {previous:?}",
                u32::from(c)
            );
        }
    }
}

#[test]
fn versions_say_which_side_to_update() {
    use std::cmp::Ordering;
    assert_eq!(version_order("0.1.14", "0.1.15"), Some(Ordering::Less));
    assert_eq!(
        version_order("0.1.15+abc1234", "0.1.15"),
        Some(Ordering::Equal)
    );
    assert_eq!(version_order("0.2", "0.1.15"), Some(Ordering::Greater));
    assert_eq!(version_order("dev", "0.1.15"), None);

    let de = Language { german: true };
    let older = view(
        json!({ "pid": 1, "connection": "connected", "version": "0.1.15", "serverVersion": "0.1.14" }),
    );
    let (label, action) = de.versions(&older);
    assert!(
        label.starts_with("Server 0.1.14 älter als hearth 0.1.15"),
        "{label}"
    );
    assert_eq!(action, Some(Action::Copy(SERVER_UPDATE.to_owned())));
    assert!(
        de.notices(&older)
            .iter()
            .any(|notice| notice.key == "v:0.1.14:0.1.15" && notice.warning)
    );

    let same = view(
        json!({ "pid": 1, "connection": "connected", "version": "0.1.15", "serverVersion": "0.1.15" }),
    );
    assert_eq!(
        de.versions(&same),
        ("hearth 0.1.15 · Server 0.1.15".to_owned(), None)
    );
    assert!(de.notices(&same).is_empty());
    let newer = view(
        json!({ "pid": 1, "connection": "connected", "version": "0.1.14", "serverVersion": "0.1.15" }),
    );
    assert!(de.versions(&newer).0.contains("neues Einrichtungsprogramm"));
    let unknown = view(json!({ "pid": 1, "connection": "connected", "version": "0.1.15" }));
    assert_eq!(de.versions(&unknown).0, "hearth 0.1.15");
}

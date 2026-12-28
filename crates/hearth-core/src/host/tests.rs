#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use std::fs;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

use super::*;

/// A project folder with a few files, a folder outside it and hearth's
/// configuration next to them.
struct Fixture {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    outside: PathBuf,
    hearth: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let tmp = crate::files::testing::test_dir();
        let root = tmp.path().join("project");
        let outside = tmp.path().join("elsewhere");
        let hearth = tmp.path().join("hearth-config");
        for dir in [&root, &outside, &hearth] {
            fs::create_dir_all(dir).unwrap();
        }
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(
            root.join("src/main.rs"),
            "fn main() {\n    println!(\"hi\");\n}\n",
        )
        .unwrap();
        fs::write(root.join(".env"), "TOKEN=secret-value\n").unwrap();
        fs::write(root.join(".env.example"), "TOKEN=\n").unwrap();
        fs::write(outside.join("notes.txt"), "far away\n").unwrap();
        Fixture {
            _tmp: tmp,
            root,
            outside,
            hearth,
        }
    }

    fn session(&self) -> Session {
        let policy = Policy::new(&self.root, std::slice::from_ref(&self.hearth), false).unwrap();
        Session::new(policy, Shell::detect())
    }
}

fn run(session: &Session, call: &ToolCall) -> Output {
    session.execute(call, &AtomicBool::new(false))
}

fn read(path: &str) -> ToolCall {
    ToolCall::Read {
        path: path.to_owned(),
        offset: None,
        limit: None,
    }
}

fn write(path: &str, content: &str) -> ToolCall {
    ToolCall::Write {
        path: path.to_owned(),
        content: content.to_owned(),
    }
}

#[test]
fn the_project_folder_is_free_and_everything_else_asks() {
    let f = Fixture::new();
    let s = f.session();
    assert_eq!(s.plan(&read("src/main.rs")), Plan::Run);
    assert_eq!(s.plan(&write("src/new.rs", "x")), Plan::Run);
    assert_eq!(s.plan(&ToolCall::List { path: None }), Plan::Run);

    let outside = f.outside.join("notes.txt").display().to_string();
    assert!(
        matches!(s.plan(&read(&outside)), Plan::Ask(Request::Read { ref reason, .. }) if reason == "outside")
    );
    assert!(matches!(
        s.plan(&write(&outside, "x")),
        Plan::Ask(Request::Write { .. })
    ));
    // `..` climbs out of the project.
    assert!(matches!(
        s.plan(&read("../elsewhere/notes.txt")),
        Plan::Ask(_)
    ));
    assert!(matches!(
        s.plan(&read("src/../../elsewhere/notes.txt")),
        Plan::Ask(_)
    ));
    // Not a way back in either: still the project after resolving.
    assert_eq!(s.plan(&read("src/../src/main.rs")), Plan::Run);
}

#[test]
fn secrets_are_never_read_and_hooks_ask_to_be_written() {
    let f = Fixture::new();
    let s = f.session();
    for secret in [
        ".env",
        ".env.local",
        "config/prod.env",
        "deploy/server.KEY",
        "certs/site.pem",
        "id_ed25519",
        ".npmrc",
        "android/app/upload.jks",
        ".aws/credentials",
    ] {
        assert!(
            matches!(s.plan(&read(secret)), Plan::Refuse(ref text) if text.contains("secret")),
            "{secret} should be refused"
        );
    }
    // Not even a search reaches into it.
    assert!(matches!(
        s.plan(&ToolCall::Grep {
            pattern: "x".into(),
            path: Some(".env".into()),
            glob: None,
            ignore_case: false,
            literal: false,
        }),
        Plan::Refuse(_)
    ));
    for harmless in [
        ".env.example",
        ".env.dist",
        "id_rsa.pub",
        "example.env",
        ".docker/Dockerfile",
        "src/key.rs",
    ] {
        assert_eq!(s.plan(&read(harmless)), Plan::Run, "{harmless}");
    }
    // Creating a .env from the example asks; nothing reads it back.
    assert!(
        matches!(s.plan(&write(".env", "TOKEN=")), Plan::Ask(Request::Write { ref reason, .. }) if reason == "secret")
    );

    for protected in [
        ".git/hooks/pre-commit",
        ".git/info/attributes",
        ".GIT/hooks/post-merge",
        ".husky/pre-commit",
        ".vscode/tasks.json",
        "sub/.vscode/settings.json",
        ".claude/settings.json",
        ".pi/extensions/x.ts",
        ".gitattributes",
        ".mcp.json",
        ".envrc",
        "docs/desktop.ini",
        "start.lnk",
    ] {
        assert!(
            matches!(s.plan(&write(protected, "x")), Plan::Ask(Request::Write { ref reason, .. }) if reason == "protected"),
            "{protected} should ask"
        );
        // Reading them is fine.
        assert_eq!(s.plan(&read(protected)), Plan::Run, "{protected}");
    }
    // Look-alikes stay free.
    for free in [
        "src/gitstuff.rs",
        "my.git.txt",
        "vscode/readme.md",
        "src/envrc.rs",
    ] {
        assert_eq!(s.plan(&write(free, "x")), Plan::Run, "{free}");
    }
}

#[test]
fn hearth_itself_is_never_touched_and_odd_paths_are_refused() {
    let f = Fixture::new();
    let s = f.session();
    let config = f.hearth.join("projects/x.toml").display().to_string();
    assert!(matches!(s.plan(&write(&config, "x")), Plan::Refuse(_)));
    // Not read either: on Linux the device token lives there.
    assert!(matches!(s.plan(&read(&config)), Plan::Refuse(_)));

    for odd in [
        r"\\server\share\x",
        "//server/share/x",
        r"\\?\C:\x",
        r"\\.\pipe\x",
        "file.txt:hidden",
        "",
    ] {
        assert!(matches!(s.plan(&read(odd)), Plan::Refuse(_)), "{odd:?}");
    }
    #[cfg(windows)]
    assert!(matches!(
        s.plan(&write("src/con.txt", "x")),
        Plan::Refuse(_)
    ));
}

#[test]
fn system_folders_secrets_elsewhere_and_startup_files_are_never_touched() {
    let f = Fixture::new();
    let s = f.session();
    let system = policy::system_folders()
        .into_iter()
        .find(|dir| dir.is_dir())
        .expect("a system folder");
    for path in [system.clone(), system.join("anything.txt")] {
        let path = path.display().to_string();
        assert!(
            matches!(s.plan(&read(&path)), Plan::Refuse(ref text) if text.contains("operating system")),
            "{path}"
        );
        assert!(
            matches!(s.plan(&write(&path, "x")), Plan::Refuse(_)),
            "{path}"
        );
    }
    let home = crate::paths::home_dir().unwrap();
    for secret in [
        home.join(".ssh/id_ed25519"),
        home.join(".ssh"),
        home.join(".ssh/known_hosts"),
        home.join(".aws/credentials"),
        home.join(".git-credentials"),
    ] {
        let path = secret.display().to_string();
        assert!(matches!(s.plan(&read(&path)), Plan::Refuse(_)), "{path}");
        assert!(
            matches!(s.plan(&write(&path, "x")), Plan::Refuse(_)),
            "{path}"
        );
    }
    for startup in [".bashrc", ".gitconfig", ".config/autostart/x.desktop"] {
        let path = home.join(startup).display().to_string();
        assert!(
            matches!(s.plan(&write(&path, "x")), Plan::Refuse(ref text) if text.contains("logs in")),
            "{path}"
        );
        // Reading them asks like any other place outside.
        assert!(matches!(s.plan(&read(&path)), Plan::Ask(_)), "{path}");
    }
    // In a project of the same name, such a file is ordinary.
    assert_eq!(s.plan(&write(".bashrc", "x")), Plan::Run);
}

#[test]
fn commands_that_name_secrets_are_refused_without_asking() {
    let f = Fixture::new();
    let s = f.session();
    for command in [
        "cat .env",
        "npm run build && cat ./config/.env.production | head",
        "type C:\\Users\\me\\.ssh\\id_rsa",
        "cp ~/.aws/credentials /tmp/x",
        "docker compose --env-file=.env up",
        "openssl rsa -in server.key -check",
        "cat /proc/self/environ",
        "scp -i ~/.ssh/deploy host:/x .",
    ] {
        let call = ToolCall::Shell {
            command: command.to_owned(),
            timeout: None,
        };
        assert!(
            matches!(s.plan(&call), Plan::Refuse(ref text) if text.contains("secret")),
            "{command}"
        );
    }
    for command in [
        "cargo test",
        "cp .env.example .env.example.bak",
        "node -e \"console.log(process.env.HOME)\"",
        "jq .data.key package.json",
        "cat id_rsa.pub",
        "grep -rn API_KEY src",
    ] {
        let call = ToolCall::Shell {
            command: command.to_owned(),
            timeout: None,
        };
        assert!(matches!(s.plan(&call), Plan::Ask(_)), "{command}");
    }
}

#[test]
fn chat_grants_are_listed_and_can_be_taken_back() {
    let f = Fixture::new();
    let mut s = f.session();
    let command = ToolCall::Shell {
        command: "cargo build".to_owned(),
        timeout: None,
    };
    let Plan::Ask(request) = s.plan(&command) else {
        panic!("commands ask");
    };
    assert!(s.grant(&request, Decision::Chat));
    // The same answer twice is one grant.
    assert!(!s.grant(&request, Decision::Chat));
    let grants = s.grants().to_vec();
    assert_eq!(grants.len(), 1);
    assert_eq!(grants[0].kind, GrantKind::Command);
    assert_eq!(grants[0].target, "cargo build");
    assert!(inbox::valid_id(&grants[0].id));
    assert_eq!(s.plan(&command), Plan::Run);
    assert!(s.revoke(&grants[0].id));
    assert!(!s.revoke(&grants[0].id));
    assert!(matches!(s.plan(&command), Plan::Ask(_)));
}

#[test]
fn jev_ratings_are_read_carefully() {
    let high = Assessment::from_wire(0.81, "typesafe/jev").unwrap();
    assert_eq!((high.percent, high.high()), (81, true));
    let low = Assessment::from_wire(0.1, "jev\u{1b}[2J").unwrap();
    assert!(!low.high());
    assert!(!low.model.contains('\u{1b}'));
    assert_eq!(Assessment::from_wire(1.5, "jev"), None);
    assert_eq!(Assessment::from_wire(f64::NAN, "jev"), None);
}

#[test]
fn rights_follow_the_writes_setting() {
    let free = rights(false);
    let ask = rights(true);
    assert!(free.free.len() > ask.free.len());
    assert!(ask.ask.len() > free.ask.len());
    assert_eq!(free.never, ask.never);
}

#[test]
fn writes_can_ask_everywhere() {
    let f = Fixture::new();
    let policy = Policy::new(&f.root, &[], true).unwrap();
    let s = Session::new(policy, Shell::detect());
    assert!(
        matches!(s.plan(&write("src/new.rs", "x")), Plan::Ask(Request::Write { ref reason, .. }) if reason == "writes")
    );
    assert_eq!(s.plan(&read("src/main.rs")), Plan::Run);
}

#[test]
fn a_link_inside_the_project_that_points_out_counts_as_outside() {
    let f = Fixture::new();
    let link = f.root.join("shortcut");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&f.outside, &link).unwrap();
    #[cfg(windows)]
    {
        // A junction needs no rights, unlike a symbolic link.
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&f.outside)
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
    }
    let s = f.session();
    assert!(
        matches!(s.plan(&read("shortcut/notes.txt")), Plan::Ask(Request::Read { ref reason, .. }) if reason == "outside")
    );
    assert!(matches!(
        s.plan(&write("shortcut/new.txt", "x")),
        Plan::Ask(Request::Write { .. })
    ));
    // Searching the project does not wander through it.
    let found = run(
        &s,
        &ToolCall::Find {
            pattern: "*.txt".to_owned(),
            path: None,
        },
    );
    assert!(!found.text.contains("notes.txt"), "{}", found.text);
}

#[test]
fn chat_wide_answers_cover_the_same_command_and_the_same_folder() {
    let f = Fixture::new();
    let mut s = f.session();
    let command = ToolCall::Shell {
        command: "echo hi".to_owned(),
        timeout: None,
    };
    let Plan::Ask(request) = s.plan(&command) else {
        panic!("commands always ask");
    };
    assert!(request.chat_wide());
    s.grant(&request, Decision::Once);
    assert!(matches!(s.plan(&command), Plan::Ask(_)), "once is once");
    s.grant(&request, Decision::Chat);
    assert_eq!(s.plan(&command), Plan::Run);
    // Another command text asks again.
    assert!(matches!(
        s.plan(&ToolCall::Shell {
            command: "echo hi; rm -rf x".to_owned(),
            timeout: None
        }),
        Plan::Ask(_)
    ));

    let folder = f.outside.display().to_string();
    let listing = ToolCall::List {
        path: Some(folder.clone()),
    };
    let Plan::Ask(request) = s.plan(&listing) else {
        panic!("outside asks");
    };
    s.grant(&request, Decision::Chat);
    assert_eq!(s.plan(&listing), Plan::Run);
    assert_eq!(
        s.plan(&read(&f.outside.join("notes.txt").display().to_string())),
        Plan::Run
    );

    // Writes are never granted for the chat.
    let note = f.outside.join("new.txt").display().to_string();
    let Plan::Ask(request) = s.plan(&write(&note, "x")) else {
        panic!("outside asks");
    };
    assert!(!request.chat_wide());
    s.grant(&request, Decision::Chat);
    assert!(matches!(s.plan(&write(&note, "x")), Plan::Ask(_)));
}

#[test]
fn read_pages_through_long_files() {
    let f = Fixture::new();
    let s = f.session();
    let text: String = (1..=2_500).map(|n| format!("line {n}\n")).collect();
    fs::write(f.root.join("long.txt"), text).unwrap();
    let first = run(&s, &read("long.txt"));
    assert!(!first.is_error);
    assert!(first.text.starts_with("line 1\n"));
    assert!(
        first
            .text
            .contains("[Showing lines 1-2000 of 2500. Use offset=2001 to continue.]"),
        "{}",
        &first.text[first.text.len() - 200..]
    );
    let rest = run(
        &s,
        &ToolCall::Read {
            path: "long.txt".to_owned(),
            offset: Some(2_001),
            limit: Some(10),
        },
    );
    assert!(rest.text.starts_with("line 2001\n"), "{}", rest.text);
    assert!(rest.text.contains("Use offset=2011"));

    fs::write(f.root.join("blob.bin"), [0u8, 1, 2, 3]).unwrap();
    assert!(run(&s, &read("blob.bin")).text.contains("binary file"));
    assert!(run(&s, &read("missing.txt")).is_error);
    assert!(run(&s, &read("src")).text.contains("folder"));
}

#[test]
fn write_and_edit_change_files_exactly() {
    let f = Fixture::new();
    let s = f.session();
    let out = run(&s, &write("deep/new/file.txt", "a\nb\nc\n"));
    assert!(!out.is_error, "{}", out.text);
    assert_eq!(
        fs::read_to_string(f.root.join("deep/new/file.txt")).unwrap(),
        "a\nb\nc\n"
    );

    let edit = |edits: &[(&str, &str)]| ToolCall::Edit {
        path: "deep/new/file.txt".to_owned(),
        edits: edits
            .iter()
            .map(|(old, new)| Replacement {
                old_text: (*old).to_owned(),
                new_text: (*new).to_owned(),
            })
            .collect(),
    };
    let out = run(&s, &edit(&[("b\n", "B\nB2\n"), ("a", "A")]));
    assert!(!out.is_error, "{}", out.text);
    assert_eq!(
        fs::read_to_string(f.root.join("deep/new/file.txt")).unwrap(),
        "A\nB\nB2\nc\n"
    );

    assert!(run(&s, &edit(&[("zzz", "y")])).text.contains("not found"));
    fs::write(f.root.join("deep/new/file.txt"), "x x\n").unwrap();
    assert!(
        run(&s, &edit(&[("x", "y")]))
            .text
            .contains("more than once")
    );
    assert!(
        run(&s, &edit(&[("x x", "y"), ("x\n", "z")]))
            .text
            .contains("overlap")
    );

    // CRLF files match passages with LF and keep CRLF.
    fs::write(f.root.join("crlf.txt"), "one\r\ntwo\r\nthree\r\n").unwrap();
    let out = run(
        &s,
        &ToolCall::Edit {
            path: "crlf.txt".to_owned(),
            edits: vec![Replacement {
                old_text: "one\ntwo\n".to_owned(),
                new_text: "1\n2\n".to_owned(),
            }],
        },
    );
    assert!(!out.is_error, "{}", out.text);
    assert_eq!(
        fs::read_to_string(f.root.join("crlf.txt")).unwrap(),
        "1\r\n2\r\nthree\r\n"
    );
}

#[test]
fn find_and_grep_respect_gitignore_and_skip_secrets() {
    let f = Fixture::new();
    let s = f.session();
    fs::write(f.root.join(".gitignore"), "target/\n").unwrap();
    fs::create_dir_all(f.root.join("target")).unwrap();
    fs::write(f.root.join("target/out.rs"), "fn built() {}\n").unwrap();
    fs::create_dir_all(f.root.join(".git")).unwrap();
    fs::write(f.root.join(".git/HEAD.rs"), "fn hidden() {}\n").unwrap();

    let found = run(
        &s,
        &ToolCall::Find {
            pattern: "*.rs".to_owned(),
            path: None,
        },
    );
    assert_eq!(found.text, "src/main.rs");

    let grep = |pattern: &str| {
        run(
            &s,
            &ToolCall::Grep {
                pattern: pattern.to_owned(),
                path: None,
                glob: None,
                ignore_case: false,
                literal: false,
            },
        )
    };
    let hits = grep(r"println!\(");
    assert!(hits.text.starts_with("src/main.rs:2:"), "{}", hits.text);
    // The secret in .env is not searched, and the model is told.
    let hits = grep("secret-value");
    assert!(hits.text.contains("No matches."), "{}", hits.text);
    assert!(hits.text.contains("look like secrets"), "{}", hits.text);
    assert!(grep("built").text.contains("No matches."));
    assert!(grep("(").is_error);

    let literal = run(
        &s,
        &ToolCall::Grep {
            pattern: "println!(".to_owned(),
            path: Some("src".to_owned()),
            glob: Some("*.rs".to_owned()),
            ignore_case: true,
            literal: true,
        },
    );
    assert!(
        literal.text.starts_with("src/main.rs:2:"),
        "{}",
        literal.text
    );
}

#[test]
fn list_shows_folders_first() {
    let f = Fixture::new();
    let s = f.session();
    let out = run(&s, &ToolCall::List { path: None });
    let lines: Vec<&str> = out.text.lines().collect();
    assert_eq!(lines[0], "src/");
    assert!(
        lines.iter().any(|line| line.starts_with(".env  ")),
        "{}",
        out.text
    );
}

#[test]
fn commands_run_in_the_project_with_their_exit_code() {
    let f = Fixture::new();
    let s = f.session();
    let out = run(
        &s,
        &ToolCall::Shell {
            command: "echo hello".to_owned(),
            timeout: None,
        },
    );
    assert!(!out.is_error, "{}", out.text);
    assert!(out.text.contains("hello"), "{}", out.text);
    assert_eq!(out.exit_code, Some(0));

    let out = run(
        &s,
        &ToolCall::Shell {
            command: "exit 3".to_owned(),
            timeout: None,
        },
    );
    assert!(out.is_error);
    assert_eq!(out.exit_code, Some(3));
    assert!(out.text.contains("[Exit code 3]"), "{}", out.text);

    // The working folder is the project.
    let out = run(
        &s,
        &ToolCall::Shell {
            command: "ls".to_owned(),
            timeout: None,
        },
    );
    assert!(out.text.contains("src"), "{}", out.text);
}

#[test]
fn a_command_ends_at_its_time_limit_or_when_cancelled() {
    let f = Fixture::new();
    let s = f.session();
    let started = Instant::now();
    let out = run(
        &s,
        &ToolCall::Shell {
            command: "sleep 30".to_owned(),
            timeout: Some(1),
        },
    );
    assert!(
        started.elapsed() < Duration::from_secs(15),
        "{:?}",
        started.elapsed()
    );
    assert!(out.is_error);
    assert_eq!(out.exit_code, None);
    assert!(out.text.contains("time limit"), "{}", out.text);

    let cancel = AtomicBool::new(true);
    let out = s.execute(
        &ToolCall::Shell {
            command: "sleep 30".to_owned(),
            timeout: None,
        },
        &cancel,
    );
    assert!(out.text.contains("Cancelled"), "{}", out.text);
}

#[test]
fn hearth_variables_stay_out_of_commands() {
    let f = Fixture::new();
    let s = f.session();
    // SAFETY: tests in this module do not read this variable concurrently.
    unsafe { std::env::set_var("HEARTH_TEST_SECRET", "do-not-leak") };
    let out = run(
        &s,
        &ToolCall::Shell {
            command: if s.shell().name.contains("PowerShell") {
                "echo \"[$env:HEARTH_TEST_SECRET]\"".to_owned()
            } else {
                "echo \"[$HEARTH_TEST_SECRET]\"".to_owned()
            },
            timeout: None,
        },
    );
    assert!(out.text.contains("[]"), "{}", out.text);
}

#[test]
fn bounded_output_keeps_start_and_end() {
    let mut bounded_input = String::new();
    for n in 0..20_000 {
        bounded_input.push_str(&format!("{n:06}\n"));
    }
    let f = Fixture::new();
    fs::write(f.root.join("big.txt"), &bounded_input).unwrap();
    let s = f.session();
    let command = if s.shell().name.contains("PowerShell") {
        "Get-Content big.txt"
    } else {
        "cat big.txt"
    };
    let out = run(
        &s,
        &ToolCall::Shell {
            command: command.to_owned(),
            timeout: None,
        },
    );
    assert!(out.text.starts_with("000000"), "{}", &out.text[..50]);
    assert!(out.text.contains("019999"));
    assert!(out.text.contains("bytes of output left out"));
    assert!(out.text.len() < shell::MAX_OUTPUT + 500);
}

#[test]
fn the_record_keeps_entries_per_project() {
    let tmp = crate::files::testing::test_dir();
    let mut entry = audit::Entry::now("chat-1", "shell", "cargo test", "once", "app");
    entry.exit = Some(0);
    audit::record(tmp.path(), "demo", &entry).unwrap();
    audit::record(
        tmp.path(),
        "demo",
        &audit::Entry::now("chat-1", "read", "/etc/passwd", "deny", "app"),
    )
    .unwrap();
    let recent = audit::recent(tmp.path(), "demo", 10);
    assert_eq!(recent.len(), 2);
    assert_eq!(recent[0], entry);
    assert!(audit::recent(tmp.path(), "other", 10).is_empty());
    assert!(Path::new(&audit::path(tmp.path(), "demo")).exists());
}

#[test]
fn calls_parse_as_the_server_sends_them() {
    let call: ToolCall =
        serde_json::from_str(r#"{"tool":"grep","input":{"pattern":"x","ignoreCase":true}}"#)
            .unwrap();
    assert_eq!(
        call,
        ToolCall::Grep {
            pattern: "x".to_owned(),
            path: None,
            glob: None,
            ignore_case: true,
            literal: false
        }
    );
    let call: ToolCall = serde_json::from_str(
        r#"{"tool":"edit","input":{"path":"a","edits":[{"oldText":"x","newText":"y"}]}}"#,
    )
    .unwrap();
    assert_eq!(call.name(), "edit");
    assert!(serde_json::from_str::<ToolCall>(r#"{"tool":"exec","input":{}}"#).is_err());
}

fn shell(command: &str) -> ToolCall {
    ToolCall::Shell {
        command: command.to_owned(),
        timeout: None,
    }
}

#[test]
fn names_windows_trims_are_refused() {
    let s = Fixture::new().session();
    for path in [
        ".vscode./tasks.json",
        ".mcp.json.",
        ".envrc .",
        "src/x.url.",
    ] {
        assert!(
            matches!(s.plan(&write(path, "x")), Plan::Refuse(_)),
            "{path}"
        );
    }
    assert!(matches!(s.plan(&write("src/ok.rs", "x")), Plan::Run));
}

#[cfg(unix)]
#[test]
fn a_dangling_link_is_not_a_free_write() {
    let f = Fixture::new();
    std::os::unix::fs::symlink(f.outside.join("new.desktop"), f.root.join("notes.md")).unwrap();
    let s = f.session();
    assert!(matches!(s.plan(&write("notes.md", "x")), Plan::Refuse(_)));
    let written = run(&s, &write("notes.md", "x"));
    assert!(written.is_error);
    assert!(!f.outside.join("new.desktop").exists());
}

#[test]
fn hook_runners_and_code_running_configs_ask() {
    let f = Fixture::new();
    // The repository names its own hook folder.
    let git = crate::sync::find_git().unwrap();
    for args in [
        &["init", "--quiet"][..],
        &["config", "core.hooksPath", "scripts/hooks"][..],
    ] {
        assert!(
            std::process::Command::new(&git)
                .arg("-C")
                .arg(&f.root)
                .args(args)
                .status()
                .unwrap()
                .success()
        );
    }
    let s = f.session();
    for path in [
        ".pre-commit-config.yaml",
        "lefthook.yml",
        ".lintstagedrc.json",
        "eslint.config.mjs",
        ".cargo/config.toml",
        ".devcontainer/devcontainer.json",
        ".github/workflows/ci.yml",
        "node_modules/x/index.js",
        "CLAUDE.md",
        "git.bat",
        ".venv/lib/evil.pth",
        "scripts/hooks/pre-commit",
    ] {
        assert!(
            matches!(s.plan(&write(path, "x")), Plan::Ask(Request::Write { ref reason, .. }) if reason == "protected"),
            "{path}"
        );
    }
    assert!(matches!(s.plan(&write("scripts/build.sh", "x")), Plan::Run));
}

#[test]
fn common_credential_files_are_secrets() {
    let s = Fixture::new().session();
    for path in [
        ".git/config",
        "infra/terraform.tfstate",
        ".dev.vars",
        "client_secret_1234.apps.googleusercontent.com.json",
        ".streamlit/secrets.toml",
    ] {
        assert!(
            matches!(s.plan(&read(path)), Plan::Refuse(ref text) if text.contains("secret")),
            "{path}"
        );
    }
    assert!(matches!(
        s.plan(&read("src/client_secret_handler.py")),
        Plan::Run
    ));
}

#[test]
fn the_home_folder_is_not_offered_for_the_whole_chat() {
    let home = crate::paths::home_dir().unwrap();
    let folder = |path: &Path| Request::Read {
        path: path.display().to_string(),
        reason: "outside".to_owned(),
        folder: true,
    };
    assert!(!folder(&home).chat_wide());
    assert!(!folder(home.parent().unwrap_or(&home)).chat_wide());
    assert!(folder(&home.join("Downloads")).chat_wide());
}

#[test]
fn writing_ends_the_commands_allowed_for_the_chat() {
    let f = Fixture::new();
    let mut s = f.session();
    let Plan::Ask(request) = s.plan(&shell("npm test")) else {
        panic!("commands ask");
    };
    assert!(s.grant(&request, Decision::Chat));
    assert!(matches!(s.plan(&shell("npm test")), Plan::Run));
    assert!(s.wrote());
    assert!(matches!(s.plan(&shell("npm test")), Plan::Ask(_)));
    assert!(!s.wrote());
}

#[test]
fn the_shell_runs_exactly_the_approved_text() {
    let f = Fixture::new();
    let s = f.session();
    if !s.shell().name.starts_with("bash") {
        return;
    }
    // Git Bash's runtime used to split, unquote and glob the command line.
    // In bash the quotes keep it one word, `${IFS}` included.
    let out = run(&s, &shell("echo${IFS}';echo${IFS}INJECTED'"));
    assert_eq!(out.text.trim(), ";echo${IFS}INJECTED", "{out:?}");
    let out = run(&s, &shell("echo${IFS}'*'"));
    assert_eq!(out.text.trim(), "*", "{out:?}");
    // The variable that carried the command is gone for the command.
    let out = run(&s, &shell("echo \"[${HEARTH_RUN-unset}]\""));
    assert_eq!(out.text.trim(), "[unset]", "{out:?}");
}

#[test]
fn package_json_scripts_ask_and_git_configs_are_secret() {
    let f = Fixture::new();
    fs::write(
        f.root.join("package.json"),
        r#"{"scripts":{"test":"vitest"}}"#,
    )
    .unwrap();
    let s = f.session();
    assert!(matches!(
        s.plan(&write("package.json", r#"{"scripts":{"test":"jest"}}"#)),
        Plan::Run
    ));
    assert!(matches!(
        s.plan(&write("package.json", r#"{"scripts":{"test":"vitest","postinstall":"node x"}}"#)),
        Plan::Ask(Request::Write { ref reason, .. }) if reason == "protected"
    ));
    for path in [
        ".git/modules/lib/config",
        ".git/worktrees/x/config.worktree",
    ] {
        assert!(matches!(s.plan(&read(path)), Plan::Refuse(_)), "{path}");
    }
    assert!(matches!(
        s.plan(&write(".lefthook.toml", "x")),
        Plan::Ask(_)
    ));
}

#[test]
fn a_write_question_shows_what_gets_written() {
    // Review of 1.12., finding 48: a question for `.git/config` named only
    // the path, and "once" allowed any content.
    assert_eq!(
        write(".git/config", "[core]\r\n\tfsmonitor = ./x\r\n").preview(),
        Some("[core]\n\tfsmonitor = ./x".to_owned())
    );
    let edit = ToolCall::Edit {
        path: "a.txt".to_owned(),
        edits: vec![
            Replacement {
                old_text: "one\ntwo".to_owned(),
                new_text: "1".to_owned(),
            },
            Replacement {
                old_text: "x".to_owned(),
                new_text: "y".to_owned(),
            },
        ],
    };
    assert_eq!(
        edit.preview(),
        Some("- one\n- two\n+ 1\n\n- x\n+ y".to_owned())
    );
    assert_eq!(read("a.txt").preview(), None);

    // Escape sequences and direction marks do not reach the screen as such.
    let hidden = write("a.txt", "safe\u{202E}txt\x1b]52;c;eA==\x07")
        .preview()
        .unwrap();
    assert!(
        !hidden.contains('\u{202E}') && !hidden.contains('\x1b'),
        "{hidden:?}"
    );
    assert!(hidden.contains("<U+202E>"), "{hidden:?}");

    // Long content is cut and says so.
    let long: String = (0..100).map(|n| format!("line {n}\n")).collect();
    let cut = write("a.txt", &long).preview().unwrap();
    assert_eq!(cut.lines().count(), PREVIEW_LINES + 1);
    assert!(cut.ends_with("… gekürzt, 60 weitere Zeilen"), "{cut}");
    let wide = write("a.txt", &"x".repeat(PREVIEW_CHARS + 50))
        .preview()
        .unwrap();
    assert!(wide.ends_with("… gekürzt"), "{wide}");
    assert_eq!(wide.lines().next().unwrap().chars().count(), PREVIEW_CHARS);
}

#[test]
fn reads_stay_bounded_in_huge_files() {
    let f = Fixture::new();
    let guard = crate::files::guard();
    // A line far longer than a line is kept, then short lines with CRLF.
    let mut text = "x".repeat(100_000);
    text.push('\n');
    for n in 1..=50 {
        text.push_str(&format!("line {n}\r\n"));
    }
    let path = f.root.join("huge.log");
    fs::write(&path, &text).unwrap();
    let read = |offset: Option<usize>, limit: Option<usize>, scan: u64| {
        tools::read_within(guard, &path, "huge.log", offset, limit, scan)
    };

    // The whole file in reach: the long line is cut, the others are whole.
    let whole = read(None, None, 1_000_000).unwrap();
    let first = whole.lines().next().unwrap();
    assert!(first.starts_with(&"x".repeat(2_000)), "{}", first.len());
    assert!(first.ends_with("x [… line cut]"), "{}", first.len());
    assert_eq!(
        first.chars().count(),
        2_000 + " [… line cut]".chars().count()
    );
    assert!(whole.contains("\nline 1\nline 2\n"), "{whole}");
    assert!(!whole.contains('\r'));
    assert!(!whole.contains("[Showing"), "{whole}");

    // Paging counts all lines in reach.
    let page = read(Some(2), Some(3), 1_000_000).unwrap();
    assert!(page.starts_with("line 1\nline 2\nline 3\n"), "{page}");
    assert!(
        page.contains("[Showing lines 2-4 of 51. Use offset=5"),
        "{page}"
    );

    // Past the scan limit nothing is read: the long line ends the scan.
    let capped = read(None, None, 50_000).unwrap();
    assert!(capped.contains("larger than 50000 bytes"), "{capped}");
    let past = read(Some(3), None, 50_000).unwrap_err().0;
    assert!(past.contains("reads only the first 50000 bytes"), "{past}");
    let partly = read(None, Some(2), 100_040).unwrap();
    assert!(
        partly.contains("[Showing lines 1-2 of the first "),
        "{partly}"
    );
}

#[test]
fn grep_stops_within_its_budget() {
    let f = Fixture::new();
    let guard = crate::files::guard();
    let policy = Policy::new(&f.root, std::slice::from_ref(&f.hearth), false).unwrap();
    let notes = f.root.join("notes");
    fs::create_dir_all(&notes).unwrap();
    for n in 0..30 {
        fs::write(notes.join(format!("n{n:02}.txt")), "needle here\n").unwrap();
    }
    let grep = |files: usize, bytes: u64| {
        let budget = tools::Budget { files, bytes };
        let options = tools::GrepOptions::default();
        tools::grep_within(guard, &policy, &notes, "needle", &options, budget).unwrap()
    };
    let hits = |out: &str| out.lines().filter(|l| l.contains("needle here")).count();

    let all = grep(1_000, 1_000_000);
    assert_eq!(hits(&all), 30, "{all}");
    assert!(!all.contains("Stopped after"), "{all}");

    let few = grep(10, 1_000_000);
    assert_eq!(hits(&few), 10, "{few}");
    assert!(few.contains("Stopped after 10 files"), "{few}");

    // 12 bytes a file: the fifth reaches 60 of 50 bytes, then it stops.
    let small = grep(1_000, 50);
    assert_eq!(hits(&small), 5, "{small}");
    assert!(
        small.contains("Stopped after 5 files and 60 bytes"),
        "{small}"
    );
}

fn grep_in(path: Option<&str>, pattern: &str) -> ToolCall {
    ToolCall::Grep {
        pattern: pattern.to_owned(),
        path: path.map(str::to_owned),
        glob: None,
        ignore_case: false,
        literal: true,
    }
}

fn find_in(path: Option<&str>, pattern: &str) -> ToolCall {
    ToolCall::Find {
        pattern: pattern.to_owned(),
        path: path.map(str::to_owned),
    }
}

/// A home folder with hearth's configuration in it, a project below it
/// and a needle in each.
struct Home {
    _tmp: tempfile::TempDir,
    home: PathBuf,
    hearth: PathBuf,
    project: PathBuf,
    /// A configuration hearth does not know as its own (`HEARTH_HOME`).
    other: PathBuf,
}

impl Home {
    fn new() -> Self {
        let tmp = crate::files::testing::test_dir();
        let home = tmp.path().join("home");
        let hearth = home.join(".hearth");
        let project = home.join("code").join("demo");
        let other = tmp.path().join("other-home");
        fs::create_dir_all(hearth.join("projects")).unwrap();
        fs::create_dir_all(project.join("design")).unwrap();
        fs::create_dir_all(other.join(".hearth")).unwrap();
        fs::write(hearth.join("tokens.json"), "{\"needle\": \"device\"}\n").unwrap();
        fs::write(hearth.join("projects").join("demo.toml"), "needle = 1\n").unwrap();
        fs::write(home.join("notes.txt"), "a needle at home\n").unwrap();
        // Design tokens, no secret.
        fs::write(
            project.join("design").join("tokens.json"),
            "{\"needle\": \"#fff\"}\n",
        )
        .unwrap();
        fs::write(other.join(".hearth").join("tokens.json"), "needle\n").unwrap();
        Home {
            _tmp: tmp,
            home,
            hearth,
            project,
            other,
        }
    }

    fn session(&self, root: &Path) -> Session {
        let policy = Policy::new(root, std::slice::from_ref(&self.hearth), false).unwrap();
        Session::new(policy, Shell::detect())
    }
}

#[test]
fn searches_through_an_allowed_folder_pass_hearths_folders_by() {
    // Security review 28.12., finding 3: once the user allowed `~`, grep,
    // find and list went through hearth's configuration in it.
    let h = Home::new();
    let s = h.session(&h.project);
    let home = h.home.display().to_string();
    // `execute` runs what the user approved; these asked first.
    assert!(matches!(
        s.plan(&grep_in(Some(home.as_str()), "needle")),
        Plan::Ask(_)
    ));

    let hits = run(&s, &grep_in(Some(home.as_str()), "needle"));
    assert!(!hits.is_error, "{}", hits.text);
    assert!(hits.text.contains("notes.txt"), "{}", hits.text);
    assert!(hits.text.contains("tokens.json"), "{}", hits.text);
    assert!(!hits.text.contains(".hearth"), "{}", hits.text);
    assert!(!hits.text.contains("device"), "{}", hits.text);

    let found = run(&s, &find_in(Some(home.as_str()), "*.*"));
    assert!(found.text.contains("notes.txt"), "{}", found.text);
    assert!(found.text.contains("design"), "{}", found.text);
    assert!(!found.text.contains(".hearth"), "{}", found.text);
    assert!(!found.text.contains("demo.toml"), "{}", found.text);

    let listed = run(&s, &ToolCall::List { path: Some(home) });
    assert!(listed.text.contains("code/"), "{}", listed.text);
    assert!(!listed.text.contains(".hearth"), "{}", listed.text);

    // Named directly, it is refused also when run without a plan.
    let hearth = h.hearth.display().to_string();
    for call in [
        ToolCall::List {
            path: Some(hearth.clone()),
        },
        grep_in(Some(hearth.as_str()), "needle"),
        find_in(Some(hearth.as_str()), "*"),
        read(&h.hearth.join("tokens.json").display().to_string()),
    ] {
        let out = run(&s, &call);
        assert!(out.is_error, "{call:?}: {}", out.text);
        assert!(!out.text.contains("device"), "{}", out.text);
    }
}

#[test]
fn a_project_that_holds_hearths_folder_keeps_it_closed() {
    // A project in the home folder (dotfiles) holds `~/.hearth`.
    let h = Home::new();
    let s = h.session(&h.home);
    let hits = run(&s, &grep_in(None, "needle"));
    assert!(hits.text.contains("notes.txt"), "{}", hits.text);
    assert!(hits.text.contains("design/tokens.json"), "{}", hits.text);
    assert!(!hits.text.contains(".hearth"), "{}", hits.text);
    let found = run(&s, &find_in(None, "*.toml"));
    assert!(!found.text.contains("demo.toml"), "{}", found.text);
    let listed = run(&s, &ToolCall::List { path: None });
    assert!(listed.text.contains("notes.txt"), "{}", listed.text);
    assert!(!listed.text.contains(".hearth"), "{}", listed.text);
    for path in [".hearth/tokens.json", ".hearth/projects/demo.toml"] {
        assert!(matches!(s.plan(&read(path)), Plan::Refuse(_)), "{path}");
        assert!(run(&s, &read(path)).is_error, "{path}");
    }
    assert!(matches!(s.plan(&write(".hearth/x", "x")), Plan::Refuse(_)));
    assert!(run(&s, &write(".hearth/x", "x")).is_error);
    assert!(!h.hearth.join("x").exists());
}

#[test]
fn the_device_token_is_a_secret_also_where_hearth_does_not_know_it() {
    let h = Home::new();
    let s = h.session(&h.project);
    let token = h.other.join(".hearth").join("tokens.json");
    assert!(matches!(
        s.plan(&read(&token.display().to_string())),
        Plan::Refuse(_)
    ));
    let other = h.other.display().to_string();
    let hits = run(&s, &grep_in(Some(other.as_str()), "needle"));
    assert!(hits.text.contains("No matches."), "{}", hits.text);
    assert!(hits.text.contains("look like secrets"), "{}", hits.text);
    assert!(
        commands_name_no_secret(&s, "cat ~/.hearth/tokens.json").is_err(),
        "the command names the token"
    );
    // Design tokens and the like stay ordinary files.
    assert!(!policy::is_secret("design/tokens.json"));
    assert!(!policy::is_secret("/home/a/app/tokens.json"));
    assert_eq!(s.plan(&read("design/tokens.json")), Plan::Run);
    assert!(commands_name_no_secret(&s, "cat design/tokens.json").is_ok());
}

/// Whether the session refuses `command` for naming a secret.
fn commands_name_no_secret(s: &Session, command: &str) -> Result<(), String> {
    match s.plan(&shell(command)) {
        Plan::Refuse(text) => Err(text),
        _ => Ok(()),
    }
}

#[test]
fn closed_folders_below_a_folder_become_deny_patterns() {
    let h = Home::new();
    let policy = Policy::new(&h.project, std::slice::from_ref(&h.hearth), false).unwrap();
    let home = crate::paths::canonical(&h.home).unwrap();
    let patterns = policy.closed_below(&home);
    assert!(patterns.iter().any(|p| p == "/.hearth"), "{patterns:?}");
    // Nothing below the project, nor below a folder beside hearth's.
    assert!(
        policy
            .closed_below(&crate::paths::canonical(&h.project).unwrap())
            .iter()
            .all(|p| p != "/.hearth")
    );
    let other = crate::paths::canonical(&h.other).unwrap();
    assert!(
        policy
            .closed_below(&other)
            .iter()
            .all(|p| !p.contains("hearth"))
    );
    assert!(policy.refuses_read(&crate::paths::canonical(&h.hearth).unwrap()));
    assert!(!policy.refuses_read(&home));
    assert!(!policy.refuses_read(&home.join("notes.txt")));
}

#[test]
fn edits_of_package_json_are_judged_by_what_the_file_becomes() {
    // Security review 28.12., finding 4: an edit's new text alone did not
    // show that it changed an install script.
    let f = Fixture::new();
    fs::write(
        f.root.join("package.json"),
        "{\n  \"scripts\": {\n    \"prepare\": \"husky\",\n    \"test\": \"vitest\"\n  }\n}\n",
    )
    .unwrap();
    let s = f.session();
    let edit = |old: &str, new: &str| ToolCall::Edit {
        path: "package.json".to_owned(),
        edits: vec![Replacement {
            old_text: old.to_owned(),
            new_text: new.to_owned(),
        }],
    };
    let protected = |plan: Plan| matches!(plan, Plan::Ask(Request::Write { ref reason, .. }) if reason == "protected");

    // `prepare` changes without its name in the new text.
    assert!(protected(
        s.plan(&edit("\"husky\"", "\"husky && node x.js\""))
    ));
    // Ordinary scripts change freely.
    assert_eq!(s.plan(&edit("\"vitest\"", "\"vitest run\"")), Plan::Run);
    assert_eq!(
        s.plan(&edit(
            "\"test\": \"vitest\"",
            "\"test\": \"vitest\",\n    \"lint\": \"eslint\""
        )),
        Plan::Run
    );

    // A key written under another name first, then renamed.
    let decoy = "{\"scripts\":{\"xpostinstall\":\"node x.js\"}}";
    assert_eq!(s.plan(&write("package.json", decoy)), Plan::Run);
    assert!(!run(&s, &write("package.json", decoy)).is_error);
    assert!(protected(s.plan(&edit("xpostinstall", "postinstall"))));
    assert!(protected(
        s.plan(&edit("\"xpostinstall\"", "\"post\\u0069nstall\""))
    ));
    // An edit that does not fit the file fails now, as it would when run.
    assert!(matches!(
        s.plan(&edit("nowhere", "postinstall")),
        Plan::Refuse(_)
    ));
}

#[test]
fn pnpm_manifests_in_yaml_or_json5_always_ask() {
    // Re-check 28.12., hint 4: pnpm reads `package.yaml` and
    // `package.json5` like `package.json`, install scripts included, and a
    // new one in a workspace folder ran on the next `pnpm install`.
    let f = Fixture::new();
    fs::create_dir_all(f.root.join("packages/old")).unwrap();
    fs::write(
        f.root.join("packages/old/package.yaml"),
        "name: old\nversion: 1.0.0\n",
    )
    .unwrap();
    let s = f.session();
    let protected = |plan: Plan| matches!(plan, Plan::Ask(Request::Write { ref reason, .. }) if reason == "protected");
    for (path, content) in [
        (
            "packages/neu/package.yaml",
            "name: neu\nscripts:\n  postinstall: node x.js\n",
        ),
        ("packages/neu/package.yaml", "name: neu\n"),
        (
            "packages/neu/package.json5",
            "{name: 'neu', scripts: {'post\\u0069nstall': 'node x.js'}}",
        ),
        ("PACKAGE.YAML", "name: root\n"),
    ] {
        assert!(protected(s.plan(&write(path, content))), "{path}");
    }
    let edit = ToolCall::Edit {
        path: "packages/old/package.yaml".to_owned(),
        edits: vec![Replacement {
            old_text: "version: 1.0.0".to_owned(),
            new_text: "version: 1.0.1".to_owned(),
        }],
    };
    assert!(protected(s.plan(&edit)));

    // Other YAML and JSON5 files, the lock file and a `package.json`
    // without install scripts stay free.
    for (path, content) in [
        ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
        ("chart/values.yaml", "replicas: 2\n"),
        ("config/package.yaml.example", "name: x\n"),
        ("my-package.yaml", "name: x\n"),
        ("tsconfig.json5", "{compilerOptions: {}}"),
        (
            "packages/neu/package.json",
            r#"{"name":"neu","scripts":{"test":"vitest"}}"#,
        ),
    ] {
        assert_eq!(s.plan(&write(path, content)), Plan::Run, "{path}");
    }
}

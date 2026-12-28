#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;

#[test]
fn the_browser_switches_only_offered_projects_and_known_apps() {
    let dir = tempfile::tempdir().unwrap();
    hearth_core::files::allow(dir.path(), hearth_core::files::ALL).unwrap();
    let repo = dir.path().join("demo");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    let config = ConfigDir::new(dir.path().join("home"));
    let project = config.create_project(&repo).unwrap();
    let name = project.name.to_string();
    let offered = vec![RemoteProject {
        name: name.clone(),
        harnesses: vec!["pi".into()],
        host: None,
    }];

    let (ok, message) = apply_from_browser(&config, &offered, &name, &["rust".into()]);
    assert!(ok, "{message}");
    assert!(message.contains("C/C++, Rust"), "{message}");
    assert_eq!(config.project(&project.name).unwrap().apps, ["rust"]);

    // Unknown apps and projects the computer does not offer change nothing.
    let (ok, message) = apply_from_browser(&config, &offered, &name, &["cobol".into()]);
    assert!(!ok && message.contains("cobol"), "{message}");
    let (ok, _) = apply_from_browser(&config, &[], &name, &[]);
    assert!(!ok);
    assert_eq!(config.project(&project.name).unwrap().apps, ["rust"]);

    let report = report(&config, &offered, None);
    assert!(!report.versions);
    assert_eq!(report.projects.len(), 1);
    assert_eq!(report.projects[0].enabled, ["rust"]);
    assert_eq!(report.catalog.len(), 7);
    assert!(report.catalog.iter().all(|app| app.version.is_none()));
    let rust = report
        .catalog
        .iter()
        .find(|app| app.name == "rust")
        .unwrap();
    assert_eq!(rust.requires, ["c"]);
    assert_eq!(rust.source, Some(AppSource::Builtin));
}

#[test]
fn templates_from_the_server_join_the_catalog_and_leave_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    hearth_core::files::allow(dir.path(), hearth_core::files::ALL).unwrap();
    let repo = dir.path().join("demo");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    let config = ConfigDir::new(dir.path().join("home"));
    let project = config.create_project(&repo).unwrap();
    // As after `hearth init`.
    let on = hearth_core::config::RemoteChange {
        enabled: Some(true),
        ..Default::default()
    };
    config.set_remote(&project.name, on).unwrap();
    let template = |name: &str| {
        serde_json::json!({
            "name": name, "title": name, "kind": "apt", "packages": [name],
            "script": "", "hosts": [], "path": [], "requires": []
        })
    };
    let newer = serde_json::json!({ "name": "x", "title": "X", "kind": "cargo" });

    let message = apply_templates(&config, vec![template("tree"), template("ncdu"), newer])
        .unwrap()
        .unwrap();
    assert!(
        message.contains("2") && message.contains("1 kann"),
        "{message}"
    );
    // The same templates again change nothing.
    let again = vec![template("tree"), template("ncdu"), serde_json::json!({})];
    assert_eq!(apply_templates(&config, again).unwrap(), None);

    let offered = crate::connect::offered(&config);
    let (ok, message) = apply_from_browser(
        &config,
        &offered,
        &project.name.to_string(),
        &["tree".into(), "ncdu".into()],
    );
    assert!(ok, "{message}");
    let report = report(&config, &offered, None);
    let tree = report
        .catalog
        .iter()
        .find(|app| app.name == "tree")
        .unwrap();
    assert_eq!(tree.source, Some(AppSource::Server));
    assert_eq!(tree.description.as_deref(), Some("apt: tree"));

    // Deleted in the browser: switched off, so the project still starts.
    let message = apply_templates(&config, vec![template("ncdu")])
        .unwrap()
        .unwrap();
    assert!(message.contains("ausgeschaltet: tree"), "{message}");
    let apps = config.project(&project.name).unwrap().apps;
    assert_eq!(apps, ["ncdu"]);
    config
        .project_apps(&config.project(&project.name).unwrap())
        .unwrap();
}

#[test]
fn the_browser_hears_the_same_whether_a_file_exists_or_not() {
    let dir = tempfile::tempdir().unwrap();
    hearth_core::files::allow(dir.path(), hearth_core::files::ALL).unwrap();
    let config = ConfigDir::new(dir.path().join("home"));
    config.init().unwrap();
    // A zip whose first entry is a program, and a name with nothing behind it.
    let mut zip = b"PK\x03\x04".to_vec();
    zip.resize(26, 0);
    zip.extend_from_slice(&6u16.to_le_bytes());
    zip.extend_from_slice(&[0, 0]);
    zip.extend_from_slice(b"bin/rg");
    let real = dir.path().join("tool.zip");
    std::fs::write(&real, zip).unwrap();
    let missing = dir.path().join("gone.zip");

    let limit = app_request::RequestLimit::default();
    let logged = std::cell::RefCell::new(Vec::<String>::new());
    let ask = |path: &Path, name: &str| {
        let path = path.display().to_string();
        let (ok, message, id) =
            request_from_browser(&config, &limit, &path, name, "Tool", &|line| {
                logged.borrow_mut().push(line.to_owned());
            });
        let message = message
            .replace(&sanitize(&path), "<path>")
            .replace(id.as_deref().unwrap_or("<none>"), "<id>");
        (ok, message, id)
    };
    let (ok, there, real_id) = ask(&real, "tool");
    let (ok_missing, gone, missing_id) = ask(&missing, "gone");
    assert_eq!((ok, &there), (ok_missing, &gone));
    assert_eq!(real_id.is_some(), missing_id.is_some());
    assert!(logged.borrow().is_empty(), "{:?}", logged.borrow());
    let pending = report(&config, &[], None).pending;
    assert!(
        pending
            .iter()
            .all(|file| file.kind == app_request::UNCHECKED),
        "{pending:?}"
    );

    // Only Windows takes requests (paths like C:\Tools\rg); there the file
    // is looked at on approval.
    #[cfg(windows)]
    {
        assert!(ok, "{there}");
        let error = approve(&config, missing_id.as_deref().unwrap(), true).unwrap_err();
        assert!(
            error.to_string().contains("Anfrage ist entfernt"),
            "{error}"
        );
        assert!(app_request::load(&config, missing_id.as_deref().unwrap()).is_none());
        assert!(approve(&config, real_id.as_deref().unwrap(), true).unwrap());
        assert_eq!(config.app("tool").unwrap().title, "Tool");
    }

    // Ten requests an hour, also ones that fail their checks.
    for n in 0..8 {
        ask(&real, &format!("tool{n}"));
    }
    let (ok, message, _) = ask(&real, "one-more");
    assert!(!ok && message.contains("je Stunde"), "{message}");
}

/// Security review of 28.12., finding 14: a path from the browser names
/// its file plainly, or it is not asked for.
#[test]
fn paths_from_the_browser_name_their_file_plainly() {
    for plain in [
        r"C:\Tools\rg.zip",
        r"D:\Programme\Mein Tool\tool-1.2.AppImage",
        r"C:\Users\me\.local\bin\tool",
        "C:/Tools/rg",
    ] {
        assert!(plain_path(plain), "{plain:?}");
    }
    for unclear in [
        r"C:\Tools\..\Users\me\.ssh\id_ed25519",
        r"C:\Tools\.\rg.zip",
        r"C:\Tools\...\rg.zip",
        r"C:\Tools\rg.zip.",
        r"C:\Tools\rg.zip ",
        r"C:\Tools\rg.zip:hidden",
        r"C:\Tools\\rg.zip",
        "C:\\Tools\\rg\u{202E}piz.exe",
        "C:\\Tools\\rg\u{200B}.zip",
        "C:\\Tools\\rg.zip\n\nApp: harmless",
        "C:\\Tools\\rg\u{2028}.zip",
        "C:\\Tools\\rg\0.zip",
    ] {
        assert!(!plain_path(unclear), "{unclear:?}");
    }

    let dir = tempfile::tempdir().unwrap();
    hearth_core::files::allow(dir.path(), hearth_core::files::ALL).unwrap();
    let config = ConfigDir::new(dir.path().join("home"));
    config.init().unwrap();
    let limit = app_request::RequestLimit::default();
    let logged = std::cell::RefCell::new(Vec::<String>::new());
    let (ok, message, id) = request_from_browser(
        &config,
        &limit,
        r"C:\Tools\..\Users\me\.ssh\id_ed25519",
        "key",
        "Tool",
        &|line| logged.borrow_mut().push(line.to_owned()),
    );
    assert!(!ok && id.is_none(), "{message}");
    assert!(app_request::list(&config).is_empty());
    // Only Windows reads `C:\…` as a full path; elsewhere the form fails
    // first, without a line in the log.
    #[cfg(windows)]
    assert!(
        logged
            .borrow()
            .iter()
            .any(|line| line.contains("abgelehnt"))
    );

    // A request from before the check goes on approval, unseen.
    let old = app_request::create(&config, "key", "Tool", r"C:\Tools\..\secret.zip").unwrap();
    let error = approve(&config, &old.id, true).unwrap_err();
    assert!(error.to_string().contains("nicht eindeutig"), "{error}");
    assert!(app_request::load(&config, &old.id).is_none());
}

/// Re-check of 28.12., hint 6: the path and title checks had a shorter
/// list than `sanitize`, which shows the path at approval.
#[test]
fn paths_and_titles_hide_nothing_sanitize_would_show() {
    for hidden in [
        "\u{E0041}",
        "\u{00AD}",
        "\u{180E}",
        "\u{3164}",
        "\u{FFA0}",
        "\u{034F}",
        "\u{FE0F}",
        "\u{E0100}",
    ] {
        assert!(
            !plain_path(&format!("C:\\Tools\\rg{hidden}.zip")),
            "{hidden:?}"
        );
        assert!(has_hidden(&format!("Tool{hidden}")), "{hidden:?}");
    }
    for plain in [
        "C:\\Tools\\K\u{F6}ln\\gr\u{FC}\u{DF}e.zip",
        "C:\\Tools\\\u{65E5}\u{672C}\u{8A9E}\\tool.AppImage",
        "C:\\Tools\\\u{2764}\u{FE0F}\\tool",
    ] {
        assert!(plain_path(plain), "{plain:?}");
        assert!(!has_hidden(plain), "{plain:?}");
    }
}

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

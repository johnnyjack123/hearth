#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;

#[test]
fn always_remembers_the_port_asked_about() {
    let dir = tempfile::tempdir().unwrap();
    hearth_core::files::allow(dir.path(), hearth_core::files::ALL).unwrap();
    let repo = dir.path().join("demo");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    let config = ConfigDir::new(dir.path().join("home"));
    let project = config.create_project(&repo).unwrap();
    let question = |port| Question {
        id: 1,
        host: Host::parse("example.com").unwrap(),
        port,
    };

    let (scope, note) = decide(&config, &project, &question(8443), "i").unwrap();
    assert_eq!(scope, Some(Scope::Session));
    let note = note.unwrap();
    assert!(note.contains("example.com:8443 steht jetzt"), "{note}");
    // The ports of the web go in without a port, which means just them.
    decide(&config, &project, &question(443), "i").unwrap();
    let pattern = |text: &str| text.parse::<DomainPattern>().unwrap();
    assert_eq!(
        config.project(&project.name).unwrap().allow,
        [pattern("example.com:8443"), pattern("example.com")]
    );
    // Other answers leave the project file alone.
    assert_eq!(
        decide(&config, &project, &question(22), "s"),
        Some((Some(Scope::Session), None))
    );
    assert_eq!(decide(&config, &project, &question(22), "x"), None);
}

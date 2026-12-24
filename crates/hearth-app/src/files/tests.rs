//! The guard of the app: what it lets through and what not.

use super::*;

/// A configuration folder in a temp dir, with a status file, a device
/// token and, next to it, a file the app must never reach.
// Stands in for the CLI and the service, which write these files.
#[allow(clippy::disallowed_methods)] // fsguard: allow(test fixture in a temp dir)
fn setup() -> (tempfile::TempDir, ConfigDir, Guard) {
    let tmp = tempfile::tempdir().unwrap();
    let config = ConfigDir::new(tmp.path().join("home"));
    std::fs::create_dir_all(config.root()).unwrap();
    std::fs::write(config.root().join("daemon-status.json"), "{}").unwrap();
    std::fs::write(config.root().join("tokens.json"), r#"{"token":"x"}"#).unwrap();
    std::fs::write(tmp.path().join("outside.txt"), "private").unwrap();
    let guard = guard(&config).unwrap();
    (tmp, config, guard)
}

#[test]
fn the_guard_passes_the_confinement_probes() {
    let (_tmp, _config, guard) = setup();
    fsguard::testing::assert_confined(&guard);
}

#[test]
fn the_configuration_folder_is_made_when_missing() {
    let tmp = tempfile::tempdir().unwrap();
    let config = ConfigDir::new(tmp.path().join("new").join("home"));
    let guard = guard(&config).unwrap();
    assert!(guard.exists(config.root().join(DESKTOP_DIR)).unwrap());
}

#[test]
fn nothing_outside_the_configuration_is_reachable() {
    let (tmp, config, guard) = setup();
    let outside = tmp.path().join("outside.txt");
    assert_eq!(guard.read(&outside).unwrap_err().code(), Code::OutsideRoots);
    // Up and out of the root by name.
    let up = config
        .root()
        .join(DESKTOP_DIR)
        .join("..")
        .join("..")
        .join("outside.txt");
    assert_eq!(guard.read(&up).unwrap_err().code(), Code::OutsideRoots);
    assert_eq!(
        guard
            .write(tmp.path().join("new.txt"), "x")
            .unwrap_err()
            .code(),
        Code::OutsideRoots
    );
}

#[test]
fn the_configuration_is_read_only_and_keeps_its_secrets() {
    let (_tmp, config, guard) = setup();
    let status = config.root().join("daemon-status.json");
    assert_eq!(guard.read_to_string(&status).unwrap(), "{}");
    assert_eq!(
        guard.write(&status, "changed").unwrap_err().code(),
        Code::PermissionMissing
    );
    assert_eq!(
        guard.delete_file(&status).unwrap_err().code(),
        Code::PermissionMissing
    );
    assert_eq!(guard.read_to_string(&status).unwrap(), "{}");
    assert_eq!(
        guard
            .read(config.root().join("tokens.json"))
            .unwrap_err()
            .code(),
        Code::DeniedByPattern
    );
}

#[test]
fn one_window_holds_the_lock_and_a_second_start_asks_it_to_the_front() {
    let (_tmp, config, guard) = setup();
    let lock = single_instance(&guard, &config).expect("first window");
    assert!(single_instance(&guard, &config).is_none());
    request_focus(&guard, &config, "log");
    assert_eq!(take_focus_request(&guard, &config).as_deref(), Some("log"));
    assert_eq!(take_focus_request(&guard, &config), None);
    drop(lock);
    assert!(single_instance(&guard, &config).is_some());
}

#[cfg(unix)]
#[test]
// The link is the attack: a folder the CLI reads, swapped for a link
// to somewhere else.
#[allow(clippy::disallowed_methods)] // fsguard: allow(test plants a symlink in a temp dir)
fn a_link_out_of_the_configuration_leads_nowhere() {
    let (tmp, config, guard) = setup();
    let elsewhere = tmp.path().join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    std::fs::write(elsewhere.join("x.json"), "{}").unwrap();
    std::os::unix::fs::symlink(&elsewhere, config.root().join("merge-requests")).unwrap();
    std::os::unix::fs::symlink(
        tmp.path().join("outside.txt"),
        config.root().join("daemon.log"),
    )
    .unwrap();
    // The link itself is not followed, what lies behind it is outside.
    assert_eq!(
        guard
            .list_dir(config.root().join("merge-requests"))
            .unwrap_err()
            .code(),
        Code::LinkInPath
    );
    assert_eq!(
        guard
            .read(config.root().join("merge-requests").join("x.json"))
            .unwrap_err()
            .code(),
        Code::OutsideRoots
    );
    assert_eq!(
        guard
            .read(config.root().join("daemon.log"))
            .unwrap_err()
            .code(),
        Code::LinkInPath
    );
}

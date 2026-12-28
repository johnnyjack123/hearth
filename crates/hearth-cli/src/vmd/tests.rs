#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders and files around the guard)

use super::*;

#[test]
fn finds_data_of_removed_projects() {
    let projects = vec!["shop".to_owned()];
    assert_eq!(orphaned("hearth-ws-old", &projects).as_deref(), Some("old"));
    assert_eq!(
        orphaned("hearth-home-old", &projects).as_deref(),
        Some("old")
    );
    assert_eq!(orphaned("hearth-ws-shop", &projects), None);
    assert_eq!(
        orphaned("hearth-cfg-old_pi", &projects).as_deref(),
        Some("old")
    );
    assert_eq!(orphaned("hearth-cfg-shop_pi", &projects), None);
    // Shared by all projects (the config volume before 0.1.17 too).
    assert_eq!(orphaned("hearth-tools", &projects), None);
    assert_eq!(orphaned("hearth-cfg-pi", &projects), None);
}

// Security review 28.12., finding 10: the user's half finds podman through
// HEARTH_PODMAN or PATH, both from the user's environment; elevated, only a
// podman below Program Files runs.
#[test]
fn the_elevated_half_runs_podman_only_from_program_files() {
    let tmp = tempfile::tempdir().unwrap();
    let elsewhere = tmp.path().join("podman.exe");
    std::fs::write(&elsewhere, "").unwrap();
    let usual = trusted_podman(None);
    assert_ne!(usual.as_deref(), Some(elsewhere.as_path()));
    assert_eq!(trusted_podman(Some(&elsewhere)), usual);
    // Below Program Files only as written: `..` leads out to the same file.
    #[cfg(windows)]
    if elsewhere.components().next() == vmd::program_files().components().next() {
        let drive_relative: PathBuf = elsewhere.components().skip(2).collect();
        let outside = vmd::program_files().join("..").join(drive_relative);
        assert!(outside.is_file(), "{}", outside.display());
        assert_eq!(trusted_podman(Some(&outside)), usual);
    }
}

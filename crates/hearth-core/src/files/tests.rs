#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use std::fs;

use super::*;

fn code(result: std::result::Result<impl Sized, fsguard::Error>) -> Code {
    match result {
        Ok(_) => panic!("the guard let it through"),
        Err(e) => e.code(),
    }
}

#[test]
fn a_folder_is_reachable_only_after_it_is_registered() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("note.txt");
    fs::write(&file, "x").unwrap();
    assert_eq!(code(guard().read(&file)), Code::OutsideRoots);
    allow(dir.path(), Perms::READ).unwrap();
    assert_eq!(guard().read_to_string(&file).unwrap(), "x");
}

#[test]
fn registering_again_adds_permissions() {
    let dir = tempfile::tempdir().unwrap();
    allow(dir.path(), Perms::READ).unwrap();
    let file = dir.path().join("new.txt");
    assert_eq!(code(guard().write(&file, "x")), Code::PermissionMissing);
    allow(dir.path(), Perms::CREATE).unwrap();
    guard().write(&file, "x").unwrap();
    // Reading stays, and asking for less changes nothing.
    allow(dir.path(), Perms::READ).unwrap();
    assert_eq!(guard().read_to_string(&file).unwrap(), "x");
    assert_eq!(code(guard().delete_file(&file)), Code::PermissionMissing);
}

#[test]
fn version_control_and_environment_files_stay_out() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join(".git")).unwrap();
    fs::write(dir.path().join(".git").join("config"), "[remote]").unwrap();
    fs::write(dir.path().join(".env.local"), "KEY=1").unwrap();
    allow(dir.path(), ALL).unwrap();
    assert_eq!(
        code(guard().read(dir.path().join(".git").join("config"))),
        Code::DeniedByPattern
    );
    assert_eq!(
        code(guard().read(dir.path().join(".env.local"))),
        Code::DeniedByPattern
    );
    assert_eq!(
        code(guard().write(dir.path().join(".env"), "KEY=2")),
        Code::DeniedByPattern
    );
}

#[test]
fn own_patterns_add_to_the_list() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("tokens.json"), "{}").unwrap();
    allow_denying(dir.path(), Perms::READ, &["tokens.json"]).unwrap();
    assert_eq!(
        code(guard().read(dir.path().join("tokens.json"))),
        Code::DeniedByPattern
    );
}

#[test]
fn nothing_outside_through_dot_dot() {
    let base = tempfile::tempdir().unwrap();
    let inner = base.path().join("inner");
    fs::create_dir(&inner).unwrap();
    fs::write(base.path().join("outside.txt"), "private").unwrap();
    allow(&inner, ALL).unwrap();
    assert_eq!(
        code(guard().read(inner.join("..").join("outside.txt"))),
        Code::OutsideRoots
    );
}

#[test]
fn a_missing_folder_is_made_on_request() {
    let base = tempfile::tempdir().unwrap();
    let dir = base.path().join("a").join("b");
    assert!(allow(&dir, Perms::READ).is_err());
    allow_created(&dir, Perms::READ).unwrap();
    assert!(dir.is_dir());
}

#[test]
fn a_grant_ends_when_dropped() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("ca.pem");
    fs::write(&file, "-----BEGIN CERTIFICATE-----").unwrap();
    {
        let _grant = grant(&file, Perms::READ).unwrap();
        assert!(guard().read(&file).is_ok());
    }
    assert_eq!(code(guard().read(&file)), Code::OutsideRoots);
}

#[test]
fn helpers_answer_through_the_guard() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("a.txt"), "x").unwrap();
    // Unregistered: nothing is there as far as hearth knows.
    assert!(!is_file(&dir.path().join("a.txt")));
    assert_eq!(probe(&dir.path().join("a.txt")), Some(Kind::File));
    allow(dir.path(), Perms::READ).unwrap();
    assert!(is_file(&dir.path().join("a.txt")));
    assert!(is_dir(dir.path()));
    assert_eq!(
        read_optional(&dir.path().join("missing.txt")).unwrap(),
        None
    );
    assert_eq!(
        read_optional(&dir.path().join("a.txt")).unwrap().as_deref(),
        Some("x")
    );
    assert_eq!(probe(&dir.path().join("missing.txt")), None);
}

#[test]
fn registering_again_keeps_what_was_kept_out() {
    let tmp = tempfile::tempdir().unwrap();
    fs::write(tmp.path().join("tokens.json"), "{}").unwrap();
    allow_denying(tmp.path(), Perms::READ, &["tokens.json"]).unwrap();
    allow(tmp.path(), ALL).unwrap();
    assert_eq!(
        code(guard().read(tmp.path().join("tokens.json"))),
        Code::DeniedByPattern
    );
    guard().write(tmp.path().join("other.txt"), "x").unwrap();
}

#[test]
fn a_forgotten_folder_is_out_of_reach_and_registers_afresh() {
    let tmp = tempfile::tempdir().unwrap();
    fs::write(tmp.path().join("a.txt"), "x").unwrap();
    allow(tmp.path(), ALL).unwrap();
    forget(tmp.path()).unwrap();
    assert_eq!(
        code(guard().read(tmp.path().join("a.txt"))),
        Code::OutsideRoots
    );
    // The record went too: registering again with less does not count as
    // done already.
    allow(tmp.path(), Perms::READ).unwrap();
    assert_eq!(guard().read(tmp.path().join("a.txt")).unwrap(), b"x");
    assert_eq!(
        code(guard().write(tmp.path().join("b.txt"), "y")),
        Code::PermissionMissing
    );
}

#[test]
fn roots_of_deleted_folders_go_before_a_new_folder_is_registered() {
    let tmp = tempfile::tempdir().unwrap();
    let gone = tmp.path().join("gone");
    fs::create_dir(&gone).unwrap();
    allow(&gone, ALL).unwrap();
    fs::remove_dir(&gone).unwrap();
    // Linux may give the deleted folder's identity to the next new one,
    // which the guard would then refuse as registered already; that cannot
    // be forced here, so this checks the clean-up it then falls back on.
    let mut registered = REGISTERED.lock().unwrap();
    assert!(drop_vanished(&mut registered));
    assert!(!registered.contains_key(&gone));
    drop(registered);
    assert!(
        guard()
            .roots()
            .iter()
            .all(|(_, path, _)| !crate::paths::same_path(path, &gone))
    );
}

#[test]
fn a_temporary_folder_goes_with_everything_in_it() {
    let dir = TempDir::new("hearth-test-").unwrap();
    let path = dir.path().to_owned();
    guard().write(path.join("a.txt"), "x").unwrap();
    assert!(path.join("a.txt").is_file());
    drop(dir);
    assert!(!path.exists());
}

#[test]
fn a_named_file_is_readable_only_while_its_grant_lives() {
    let tmp = tempfile::tempdir().unwrap();
    let file = tmp.path().join("ca.pem.txt");
    fs::write(&file, "x").unwrap();
    let grant = readable(&file).unwrap();
    assert!(grant.is_some());
    assert_eq!(guard().read(&file).unwrap(), b"x");
    // Only the file, and only to read.
    assert_eq!(code(guard().write(&file, "y")), Code::PermissionMissing);
    assert_eq!(
        code(guard().read(tmp.path().join("other.txt"))),
        Code::OutsideRoots
    );
    drop(grant);
    assert_eq!(code(guard().read(&file)), Code::OutsideRoots);

    // In a registered folder no grant is needed, and none would narrow it.
    allow(tmp.path(), ALL).unwrap();
    assert!(readable(&file).unwrap().is_none());
    guard().write(&file, "y").unwrap();
}

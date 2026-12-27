#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use std::fs;
use std::path::PathBuf;

use fsguard::Code;

use super::*;

fn code<T>(result: Result<T, fsguard::Error>) -> Code {
    match result {
        Ok(_) => panic!("the guard let it through"),
        Err(e) => e.code(),
    }
}

/// A program folder in a temp dir with one program, and a file next to it
/// the installer must never reach.
fn setup() -> (tempfile::TempDir, PathBuf, Guard) {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("hearth");
    fs::create_dir(&dir).unwrap();
    fs::write(dir.join("hearth.exe"), "old").unwrap();
    fs::write(tmp.path().join("outside.txt"), "private").unwrap();
    let guard = guard(&dir).unwrap();
    (tmp, dir, guard)
}

#[test]
fn the_guard_passes_the_confinement_probes() {
    let (_tmp, _dir, guard) = setup();
    fsguard::testing::assert_confined(&guard);
}

#[test]
fn the_program_folder_is_made_when_missing() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("Programs").join("hearth");
    let guard = guard(&dir).unwrap();
    assert!(guard.exists(&dir).unwrap());
}

#[test]
fn nothing_outside_the_program_folder_is_reachable() {
    let (tmp, dir, guard) = setup();
    let outside = tmp.path().join("outside.txt");
    assert_eq!(code(guard.read(&outside)), Code::OutsideRoots);
    let up = dir.join("..").join("outside.txt");
    assert_eq!(code(guard.read(&up)), Code::OutsideRoots);
    assert_eq!(
        code(guard.write(tmp.path().join("hearth.exe"), "x")),
        Code::OutsideRoots
    );
    assert_eq!(
        code(guard.rename(dir.join("hearth.exe"), &up)),
        Code::OutsideRoots
    );
    assert!(!delete_leftover(&guard, &outside));
    assert!(outside.exists());
}

#[test]
fn programs_are_written_and_renamed_but_not_deleted() {
    let (_tmp, dir, guard) = setup();
    let program = dir.join("hearth.exe");
    guard.write(dir.join("hearth.exe.new"), "new").unwrap();
    guard
        .rename_with(
            dir.join("hearth.exe.new"),
            &program,
            fsguard::MoveOptions { overwrite: true },
        )
        .unwrap();
    assert_eq!(guard.read_to_string(&program).unwrap(), "new");
    assert_eq!(code(guard.delete_file(&program)), Code::PermissionMissing);
    assert_eq!(
        code(guard.write(dir.join("id.key"), "x")),
        Code::DeniedByPattern
    );
}

#[test]
fn a_leftover_is_deleted_with_a_grant_for_it_alone() {
    let (_tmp, dir, guard) = setup();
    let aside = dir.join("hearth.exe.old1");
    let other = dir.join("hearth.exe.old2");
    fs::write(&aside, "old").unwrap();
    fs::write(&other, "old").unwrap();
    assert!(delete_leftover(&guard, &aside));
    assert!(!aside.exists());
    // The grant ended with the call.
    assert_eq!(code(guard.delete_file(&other)), Code::PermissionMissing);
    assert!(!delete_leftover(&guard, &dir.join("missing.exe.old3")));
    // A folder is no leftover.
    fs::create_dir(dir.join("x.exe.old4")).unwrap();
    assert!(!delete_leftover(&guard, &dir.join("x.exe.old4")));
}

#[cfg(unix)]
#[test]
fn links_lead_nowhere() {
    let (tmp, dir, guard) = setup();
    let elsewhere = tmp.path().join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    fs::write(elsewhere.join("secret.txt"), "private").unwrap();
    std::os::unix::fs::symlink(&elsewhere, dir.join("escape")).unwrap();
    assert_eq!(
        code(guard.read(dir.join("escape").join("secret.txt"))),
        Code::OutsideRoots
    );
    // A leftover that is a link is never deleted, nor where it points.
    let link = dir.join("hearthd.exe.old1");
    std::os::unix::fs::symlink(elsewhere.join("secret.txt"), &link).unwrap();
    assert_eq!(code(guard.read(&link)), Code::LinkInPath);
    assert!(!delete_leftover(&guard, &link));
    assert!(elsewhere.join("secret.txt").exists());
}

#[cfg(windows)]
#[test]
fn junctions_lead_nowhere() {
    let (tmp, dir, guard) = setup();
    let elsewhere = tmp.path().join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    fs::write(elsewhere.join("secret.txt"), "private").unwrap();
    // A leftover's name on a junction: making one needs no admin rights.
    let escape = dir.join("hearthd.exe.old1");
    let made = std::process::Command::new("cmd.exe")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(&escape)
        .arg(&elsewhere)
        .stdout(std::process::Stdio::null())
        .status()
        .unwrap();
    assert!(made.success(), "mklink /J failed");
    assert_eq!(
        code(guard.read(escape.join("secret.txt"))),
        Code::OutsideRoots
    );
    assert!(!delete_leftover(&guard, &escape));
    crate::remove_old(&guard, &dir);
    assert!(elsewhere.join("secret.txt").exists());
}

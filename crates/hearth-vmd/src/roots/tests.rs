#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use hearth_core::files::{Code, Kind, MoveOptions, guard};
use hearth_core::vmd;

use super::*;

fn code<T>(result: Result<T, fsguard::Error>) -> Code {
    match result {
        Ok(_) => panic!("the guard let it through"),
        Err(e) => e.code(),
    }
}

/// A service folder as `hearth vmd install` leaves it, in a temp dir and
/// registered, with a file next to it the service must never reach.
fn service() -> (tempfile::TempDir, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("hearth").join("vmd");
    fs::create_dir_all(machine_dir(&dir)).unwrap();
    fs::write(machine_dir(&dir).join("hearth.json"), "{}").unwrap();
    fs::write(dir.join(CONFIG), "machine = \"hearth\"\n").unwrap();
    fs::write(dir.join("containers.conf"), "[engine]\n").unwrap();
    fs::write(tmp.path().join("outside.txt"), "private").unwrap();
    register(&dir).unwrap();
    (tmp, dir)
}

/// Where podman keeps the machine JSON below the service folder `dir`.
fn machine_dir(dir: &Path) -> PathBuf {
    let json = vmd::machine_json("hearth");
    let below = json
        .parent()
        .unwrap()
        .strip_prefix(vmd::service_dir())
        .unwrap();
    dir.join(below)
}

/// A junction at `link` to `target`; making one needs no admin rights.
fn junction(link: &Path, target: &Path) {
    let status = Command::new("cmd.exe")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(link)
        .arg(target)
        .stdout(Stdio::null())
        .status()
        .unwrap();
    assert!(status.success(), "mklink /J failed");
}

#[test]
fn podmans_home_is_where_hearth_core_puts_it() {
    assert_eq!(vmd::podman_home(), vmd::service_dir().join(HOME));
    assert!(vmd::machine_json("hearth").starts_with(vmd::podman_home()));
}

#[test]
fn the_guard_passes_the_confinement_probes() {
    let (_tmp, _dir) = service();
    fsguard::testing::assert_confined(guard());
}

#[test]
fn nothing_outside_the_service_folder_is_reachable() {
    let (tmp, dir) = service();
    let outside = tmp.path().join("outside.txt");
    assert_eq!(code(guard().read(&outside)), Code::OutsideRoots);
    let up = dir.join("..").join("..").join("outside.txt");
    assert_eq!(code(guard().read(&up)), Code::OutsideRoots);
    assert_eq!(
        code(guard().write(tmp.path().join("new.txt"), "x")),
        Code::OutsideRoots
    );
    // What it made for podman is there.
    for name in std::iter::once(HOME).chain(machine::PRIVATE_DIRS) {
        let meta = guard().metadata(dir.join(name)).unwrap();
        assert_eq!(meta.kind, Kind::Dir, "{name}");
    }
}

#[test]
fn the_configuration_and_podmans_home_are_read_only() {
    let (_tmp, dir) = service();
    let config = dir.join(CONFIG);
    assert!(guard().read_to_string(&config).unwrap().contains("hearth"));
    assert_eq!(
        code(guard().write(&config, "podman = 'C:\\x.exe'")),
        Code::PermissionMissing
    );
    assert_eq!(
        code(guard().rename(&config, dir.join("vmd.toml.old"))),
        Code::PermissionMissing
    );
    let json = machine_dir(&dir).join("hearth.json");
    assert_eq!(guard().read_to_string(&json).unwrap(), "{}");
    assert_eq!(code(guard().write(&json, "[]")), Code::PermissionMissing);
    assert_eq!(
        code(guard().write(dir.join(HOME).join("new.txt"), "x")),
        Code::PermissionMissing
    );
}

#[test]
fn the_log_rotates_but_nothing_is_deleted() {
    let (_tmp, dir) = service();
    let log = dir.join("vmd.log");
    let old = dir.join("vmd.log.old");
    let replace = MoveOptions { overwrite: true };
    guard().append(&log, "a\n").unwrap();
    guard().rename_with(&log, &old, replace).unwrap();
    guard().append(&log, "b\n").unwrap();
    guard().rename_with(&log, &old, replace).unwrap();
    assert_eq!(guard().read_to_string(&old).unwrap(), "b\n");
    // The compaction record is written and replaced.
    let record = dir.join("compacted.json");
    guard().write(&record, "{}").unwrap();
    guard().write(&record, "{ }").unwrap();
    assert_eq!(code(guard().delete_file(&old)), Code::PermissionMissing);
    assert_eq!(code(guard().delete_file(&record)), Code::PermissionMissing);
    assert_eq!(
        code(guard().delete_dir(dir.join("tmp"))),
        Code::PermissionMissing
    );
}

#[test]
fn podmans_configuration_and_keys_stay_out() {
    let (_tmp, dir) = service();
    assert_eq!(
        code(guard().read(dir.join("containers.conf"))),
        Code::DeniedByPattern
    );
    assert_eq!(
        code(guard().write(dir.join("containers.conf"), "[engine]")),
        Code::DeniedByPattern
    );
    assert_eq!(
        code(guard().write(dir.join("machine.key"), "x")),
        Code::DeniedByPattern
    );
    assert_eq!(
        code(guard().read(dir.join(HOME).join("id.pem"))),
        Code::DeniedByPattern
    );
}

#[test]
fn a_junction_in_the_folder_leads_nowhere() {
    let (tmp, dir) = service();
    let elsewhere = tmp.path().join("elsewhere");
    fs::create_dir(&elsewhere).unwrap();
    fs::write(elsewhere.join("secret.txt"), "private").unwrap();
    // A junction further up the path counts where it leads.
    let escape = dir.join("tmp").join("escape");
    junction(&escape, &elsewhere);
    assert_eq!(
        code(guard().read(escape.join("secret.txt"))),
        Code::OutsideRoots
    );
    assert_eq!(
        code(guard().write(escape.join("planted.txt"), "x")),
        Code::OutsideRoots
    );
    assert_eq!(guard().metadata(&escape).unwrap().kind, Kind::Link);
    // A log that is a junction is never written through.
    let log = dir.join("vmd.log");
    junction(&log, &elsewhere);
    assert_eq!(code(guard().append(&log, "x\n")), Code::LinkInPath);
    assert!(!elsewhere.join("planted.txt").exists());
}

#[test]
fn a_home_that_is_a_link_is_refused() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("vmd");
    let elsewhere = tmp.path().join("profile");
    fs::create_dir_all(&dir).unwrap();
    fs::create_dir(&elsewhere).unwrap();
    fs::write(elsewhere.join("private.txt"), "x").unwrap();
    junction(&dir.join(HOME), &elsewhere);
    assert!(register(&dir).is_err());
    assert_eq!(
        code(guard().read(elsewhere.join("private.txt"))),
        Code::OutsideRoots
    );
}

#[test]
fn the_disk_is_reachable_only_for_a_look_at_its_size() {
    let (tmp, _dir) = service();
    let disk = tmp.path().join("hearth-arm64.vhdx");
    fs::write(&disk, "12345").unwrap();
    assert_eq!(disk_size(&disk), 5);
    assert_eq!(code(guard().read(&disk)), Code::OutsideRoots);
    assert_eq!(disk_size(&tmp.path().join("missing.vhdx")), 0);
}

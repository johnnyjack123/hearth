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

/// A link at `link` to the folder `target`: a junction, which `mklink /J`
/// makes without admin rights, on Windows, a symlink elsewhere.
fn link_folder(link: &Path, target: &Path) {
    #[cfg(windows)]
    {
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .unwrap();
        assert!(made.status.success(), "{made:?}");
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
}

/// A temporary folder by its resolved path (the runner's temporary folder
/// can be a short name or, on macOS, a link), with an empty profile in it.
fn profile_in_temp() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let base = hearth_core::paths::canonical(tmp.path()).unwrap();
    let profile = base.join("profile");
    std::fs::create_dir(&profile).unwrap();
    (tmp, base, profile)
}

// Security review 28.12., finding 9: the disk path comes from the user's
// machine JSON, and purge deletes it as administrator.
#[test]
fn a_disk_is_expected_only_where_podman_keeps_disks() {
    let profile = Path::new(if cfg!(windows) {
        r"C:\Users\u"
    } else {
        "/home/u"
    });
    let disks = below(profile, PODMAN_DISKS);
    assert!(expected_disk(profile, &disks.join("hearth-arm64.vhdx")));
    assert!(expected_disk(profile, &disks.join("hearth-amd64.VHDX")));
    #[cfg(windows)]
    assert!(expected_disk(
        profile,
        Path::new(r"c:\users\U\.local\share\containers\podman\machine\hyperv\hearth-arm64.vhdx")
    ));
    assert!(!expected_disk(profile, &disks.join("hearth.exe")));
    assert!(!expected_disk(profile, &disks.join("cache").join("x.vhdx")));
    assert!(!expected_disk(
        profile,
        &disks.join("..").join("hyperv").join("x.vhdx")
    ));
    let other = Path::new(if cfg!(windows) {
        r"C:\Users\v"
    } else {
        "/home/v"
    });
    assert!(!expected_disk(
        profile,
        &below(other, PODMAN_DISKS).join("x.vhdx")
    ));
    assert!(!expected_disk(profile, Path::new("x.vhdx")));
}

#[test]
fn purge_leaves_a_disk_elsewhere_alone() {
    let (_tmp, base, profile) = profile_in_temp();
    let disks = below(&profile, PODMAN_DISKS);
    std::fs::create_dir_all(&disks).unwrap();
    // The JSON names a file outside podman's folder: it stays.
    let other = base.join("other.vhdx");
    std::fs::write(&other, "x").unwrap();
    assert!(!delete_disk(&profile, &other).unwrap());
    assert!(other.is_file());
    // Where podman keeps disks: deleted.
    let disk = disks.join("hearth-arm64.vhdx");
    std::fs::write(&disk, "x").unwrap();
    assert!(delete_disk(&profile, &disk).unwrap());
    assert!(!disk.exists());
}

#[test]
fn purge_follows_no_link_to_a_disk_or_the_download() {
    let (_tmp, base, profile) = profile_in_temp();
    let disks = below(&profile, PODMAN_DISKS);
    std::fs::create_dir_all(disks.parent().unwrap()).unwrap();
    let elsewhere = base.join("elsewhere");
    std::fs::create_dir_all(elsewhere.join("cache")).unwrap();
    std::fs::write(elsewhere.join("hearth-arm64.vhdx"), "x").unwrap();
    std::fs::write(elsewhere.join("cache").join("keep.txt"), "x").unwrap();
    // podman's folder for disks is a link to another folder.
    link_folder(&disks, &elsewhere);
    let disk = disks.join("hearth-arm64.vhdx");
    assert!(expected_disk(&profile, &disk));
    assert!(!delete_disk(&profile, &disk).unwrap());
    assert!(elsewhere.join("hearth-arm64.vhdx").is_file());
    assert!(!crate::files::reached_directly(&disks));
    let cache = disks.join("cache");
    assert!(!crate::files::delete_root_in_place(&cache).unwrap());
    assert!(elsewhere.join("cache").join("keep.txt").is_file());
    // Nothing of it stays registered.
    let target = elsewhere.join("cache");
    assert!(
        !hearth_core::files::guard()
            .roots()
            .iter()
            .any(|(_, root, _)| { crate::files::written_alike(root, &target) })
    );
    // Reached directly, the same folder goes.
    assert!(crate::files::reached_directly(&target));
    assert!(crate::files::delete_root_in_place(&target).unwrap());
    assert!(!target.exists());
}

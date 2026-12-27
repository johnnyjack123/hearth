#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;
use std::fs;

#[test]
fn copies_projects_and_renames_the_vm() {
    // The old folder is not registered: adopting reads it through a grant.
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path();
    let old = base.join("old");
    fs::create_dir_all(old.join("projects")).unwrap();
    fs::write(
        old.join("config.toml"),
        "# comment\n[vm]\nmachine = \"harness\"\n",
    )
    .unwrap();
    fs::write(old.join("projects/demo.toml"), "name = \"demo\"\n").unwrap();
    fs::write(old.join("daemon.log"), "old log").unwrap();

    let new = base.join("new");
    crate::files::allow_created(&new, crate::files::ALL).unwrap();
    assert!(adopt_old_config(&old, &new).unwrap());
    assert_eq!(
        fs::read_to_string(new.join("config.toml")).unwrap(),
        "# comment\n[vm]\nmachine = \"hearth\"\n"
    );
    assert!(new.join("projects/demo.toml").is_file());
    assert!(!new.join("daemon.log").exists());
    // Only once: an existing configuration is never overwritten.
    assert!(!adopt_old_config(&old, &new).unwrap());
    assert!(old.join("config.toml").is_file());
    // The grant ended with the copy.
    assert_eq!(
        crate::files::guard()
            .read(old.join("config.toml"))
            .unwrap_err()
            .code(),
        crate::files::Code::OutsideRoots
    );
}

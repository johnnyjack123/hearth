#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;
use std::fs;

#[test]
fn machine_names_stay_inside_the_directory() {
    assert!(dir("hearth").is_ok());
    assert!(dir("podman-machine-default").is_ok());
    assert!(dir("..").is_err());
    assert!(dir("a/b").is_err());
    assert!(dir("a\\b").is_err());
    assert!(dir("").is_err());
}

#[test]
fn held_markers_count_and_released_ones_vanish() {
    let temp = crate::files::testing::test_dir();
    assert!(users_in(temp.path(), None).is_empty());
    let run = Marker::acquire_in(temp.path(), "hearth run").unwrap();
    let shell = Marker::acquire_in(temp.path(), "hearth shell").unwrap();
    assert_eq!(users_in(temp.path(), None), ["hearth run", "hearth shell"]);
    // A process does not count itself.
    assert!(users_in(temp.path(), Some(std::process::id())).is_empty());
    drop(run);
    assert_eq!(users_in(temp.path(), None), ["hearth shell"]);
    drop(shell);
    assert!(users_in(temp.path(), None).is_empty());
    assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 0);
}

#[cfg(windows)]
#[test]
fn markers_of_ended_processes_are_cleaned_up() {
    let temp = crate::files::testing::test_dir();
    // What a crashed process leaves behind: a marker nobody holds.
    fs::write(temp.path().join("4242-1.busy"), "hearth run").unwrap();
    fs::write(temp.path().join("notes.txt"), "kein Marker").unwrap();
    assert!(users_in(temp.path(), None).is_empty());
    assert!(!temp.path().join("4242-1.busy").exists());
    assert!(temp.path().join("notes.txt").exists());
}

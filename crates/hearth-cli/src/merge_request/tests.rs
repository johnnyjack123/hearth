#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;

#[test]
fn requests_are_stored_replaced_and_removed() {
    let temp = tempfile::tempdir().unwrap();
    files::allow(temp.path(), files::ALL).unwrap();
    let config = ConfigDir::new(temp.path().to_path_buf());
    let demo = ProjectName::new("demo").unwrap();
    let first = create(&config, &demo, "agent/demo", "aaa").unwrap();
    assert!(valid(&first));
    let loaded = load(&config, &first.to_lowercase()).unwrap().unwrap();
    assert_eq!(loaded.commit, "aaa");
    // The newer request of the same project replaces the older one.
    let second = create(&config, &demo, "agent/demo", "bbb").unwrap();
    assert!(load(&config, &first).unwrap().is_none() || first == second);
    assert_eq!(list(&config).len(), 1);
    remove(&config, &second);
    assert!(load(&config, &second).unwrap().is_none());
}

#[test]
fn ids_never_become_paths() {
    let temp = tempfile::tempdir().unwrap();
    // Registered, so a path made from an id would be read, not refused.
    files::allow(temp.path(), files::ALL).unwrap();
    let config = ConfigDir::new(temp.path().to_path_buf());
    for id in ["../../x", "ABC", "ABCDE0", "ABCDEFG", ""] {
        assert!(load(&config, id).unwrap().is_none(), "{id}");
    }
}

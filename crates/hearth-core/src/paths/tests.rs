#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;
use std::fs;

#[test]
fn verbatim_prefix_is_removed() {
    assert_eq!(
        strip_verbatim(PathBuf::from(r"\\?\C:\Users\x")),
        PathBuf::from(r"C:\Users\x")
    );
    assert_eq!(
        strip_verbatim(PathBuf::from(r"\\?\UNC\server\share")),
        PathBuf::from(r"\\server\share")
    );
    assert_eq!(
        strip_verbatim(PathBuf::from("/home/x")),
        PathBuf::from("/home/x")
    );
}

#[test]
fn containment_and_equality() {
    let dir = crate::files::testing::test_dir();
    let inner = dir.path().join("a").join("b");
    fs::create_dir_all(&inner).unwrap();
    assert!(is_within(&inner, dir.path()));
    assert!(is_within(dir.path(), dir.path()));
    assert!(!is_within(dir.path(), &inner));
    // A sibling sharing a name prefix is not inside.
    let sibling = dir.path().join("ab");
    fs::create_dir_all(&sibling).unwrap();
    assert!(!is_within(&sibling, &dir.path().join("a")));
    assert!(same_path(&inner, &dir.path().join("a").join(".").join("b")));
    assert!(!same_path(&inner, dir.path()));
}

#[cfg(windows)]
#[test]
fn windows_paths_ignore_case() {
    let dir = crate::files::testing::test_dir();
    let upper = PathBuf::from(dir.path().to_string_lossy().to_uppercase());
    assert!(same_path(dir.path(), &upper));
}

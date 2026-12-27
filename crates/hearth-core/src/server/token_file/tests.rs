#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

#[test]
fn tokens_round_trip_in_a_private_file() {
    let tmp = crate::files::testing::test_dir();
    // SAFETY: no other test in this binary reads HEARTH_HOME while
    // this one runs with its own folder.
    unsafe { std::env::set_var("HEARTH_HOME", tmp.path()) };
    assert_eq!(super::load("http://a").unwrap(), None);
    super::save("http://a", "t1").unwrap();
    super::save("http://b", "t2").unwrap();
    assert_eq!(super::load("http://a").unwrap().as_deref(), Some("t1"));
    super::delete("http://a").unwrap();
    assert_eq!(super::load("http://a").unwrap(), None);
    assert_eq!(super::load("http://b").unwrap().as_deref(), Some("t2"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(tmp.path().join("tokens.json"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    unsafe { std::env::remove_var("HEARTH_HOME") };
}

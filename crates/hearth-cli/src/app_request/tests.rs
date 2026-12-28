#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;

#[test]
fn requests_wait_replace_each_other_by_name_and_are_limited() {
    let temp = tempfile::tempdir().unwrap();
    files::allow(temp.path(), files::ALL).unwrap();
    let config = ConfigDir::new(temp.path().to_path_buf());
    let first = create(&config, "tool", "Tool", "C:/t.zip").unwrap();
    assert_eq!(load(&config, &first.id.to_lowercase()).unwrap(), first);
    assert_eq!((first.kind.as_deref(), first.size), (None, None));
    let second = create(&config, "tool", "Tool 2", "C:/t2.zip").unwrap();
    assert_eq!(list(&config), vec![second.clone()]);
    for n in 1..MAX_PENDING {
        create(&config, &format!("tool{n}"), "T", "C:/x.zip").unwrap();
    }
    assert!(create(&config, "one-more", "T", "C:/x.zip").is_err());
    remove(&config, &second.id);
    assert!(load(&config, &second.id).is_none());
    assert!(load(&config, "../../x").is_none());
}

#[test]
fn requests_of_older_versions_still_load() {
    let temp = tempfile::tempdir().unwrap();
    files::allow(temp.path(), files::ALL).unwrap();
    let config = ConfigDir::new(temp.path().to_path_buf());
    std::fs::create_dir_all(dir(&config)).unwrap();
    std::fs::write(
        dir(&config).join("K7QF2M.json"),
        r#"{"id":"K7QF2M","name":"tool","title":"Tool","path":"C:/t.zip","kind":"Archiv (zip)","size":3,"created":1}"#,
    )
    .unwrap();
    let request = load(&config, "K7QF2M").unwrap();
    assert_eq!(request.kind.as_deref(), Some("Archiv (zip)"));
    assert_eq!(request.size, Some(3));
}

#[test]
fn the_browser_asks_at_most_ten_times_an_hour() {
    let limit = RequestLimit::default();
    let start = Instant::now();
    for minute in 0..MAX_PER_HOUR as u64 {
        assert!(limit.admit_at(start + Duration::from_secs(minute * 60)));
    }
    assert!(!limit.admit_at(start + Duration::from_secs(30 * 60)));
    // Refusals do not count: an hour after the first, one more fits.
    assert!(!limit.admit_at(start + Duration::from_secs(59 * 60)));
    assert!(limit.admit_at(start + Duration::from_secs(60 * 60)));
    assert!(!limit.admit_at(start + Duration::from_secs(60 * 60 + 1)));
}

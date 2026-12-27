#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;

fn part(added: &str) -> DiffFile {
    DiffFile {
        path: "src/main.rs".to_owned(),
        status: "M".to_owned(),
        added: added.to_owned(),
    }
}

#[test]
fn remembers_ratings_by_what_jev_read() {
    let dir = tempfile::tempdir().unwrap();
    files::allow(dir.path(), files::ALL).unwrap();
    let config = ConfigDir::new(dir.path().to_path_buf());
    let mut cache = JevCache::load(&config);
    cache.put(JevCache::key(&part("fn main() {}\n")), 0.1);
    cache.save();

    let cache = JevCache::load(&config);
    assert_eq!(
        cache.get(&JevCache::key(&part("fn main() {}\n"))),
        Some(0.1)
    );
    // Another text, path or status is another part.
    assert_eq!(
        cache.get(&JevCache::key(&part("fn main() { x() }\n"))),
        None
    );
    let mut moved = part("fn main() {}\n");
    moved.path = "build.rs".to_owned();
    assert_eq!(cache.get(&JevCache::key(&moved)), None);
}

#[test]
fn a_broken_or_stale_file_counts_as_empty() {
    let dir = tempfile::tempdir().unwrap();
    files::allow(dir.path(), files::ALL).unwrap();
    let config = ConfigDir::new(dir.path().to_path_buf());
    std::fs::write(dir.path().join(FILE), b"{not json").unwrap();
    assert!(JevCache::load(&config).entries.is_empty());
    let old = format!(
        r#"{{"k":{{"danger":0.2,"at":{}}},"bad":{{"danger":7.0,"at":{}}}}}"#,
        1,
        now()
    );
    std::fs::write(dir.path().join(FILE), old).unwrap();
    assert!(JevCache::load(&config).entries.is_empty());
}

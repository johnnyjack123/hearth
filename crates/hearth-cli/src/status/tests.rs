#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use std::fs;

use super::*;

#[test]
fn the_file_follows_every_change() {
    let temp = tempfile::tempdir().unwrap();
    files::allow(temp.path(), files::ALL).unwrap();
    let config = ConfigDir::new(temp.path().to_path_buf());
    let file = StatusFile::new(&config, "http://pi:8085");
    let read = || {
        serde_json::from_str::<serde_json::Value>(
            &fs::read_to_string(temp.path().join(FILE)).unwrap(),
        )
        .unwrap()
    };
    assert_eq!(read()["connection"], "connecting");
    file.update(|s| {
        s.connection = Connection::Connected;
        s.vm = VmStatus::Running;
    });
    file.question("chat-1", 3, Some("example.com"));
    let now = read();
    assert_eq!(now["connection"], "connected");
    assert_eq!(now["vm"], "running");
    assert_eq!(now["questions"][0]["host"], "example.com");
    file.question("chat-1", 3, None);
    assert_eq!(read()["questions"].as_array().unwrap().len(), 0);
    file.question("chat-2", 1, Some("a.example"));
    file.session_ended("chat-2");
    assert_eq!(read()["questions"].as_array().unwrap().len(), 0);
    drop(file);
    assert!(!temp.path().join(FILE).exists());
}

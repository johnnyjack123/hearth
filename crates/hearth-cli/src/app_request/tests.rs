#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use hearth_core::app_file::FileKind;

use super::*;

#[test]
fn requests_wait_replace_each_other_by_name_and_are_limited() {
    let temp = tempfile::tempdir().unwrap();
    files::allow(temp.path(), files::ALL).unwrap();
    let config = ConfigDir::new(temp.path().to_path_buf());
    let info = FileInfo {
        kind: FileKind::Zip,
        size: 3,
    };
    let first = create(&config, "tool", "Tool", "C:/t.zip", info).unwrap();
    assert_eq!(load(&config, &first.id.to_lowercase()).unwrap(), first);
    let second = create(&config, "tool", "Tool 2", "C:/t2.zip", info).unwrap();
    assert_eq!(list(&config), vec![second.clone()]);
    for n in 1..MAX_PENDING {
        create(&config, &format!("tool{n}"), "T", "C:/x.zip", info).unwrap();
    }
    assert!(create(&config, "one-more", "T", "C:/x.zip", info).is_err());
    remove(&config, &second.id);
    assert!(load(&config, &second.id).is_none());
    assert!(load(&config, "../../x").is_none());
}

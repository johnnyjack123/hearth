#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use std::fs;

use hearth_core::files::{Code, ensure_dir, guard};

use super::*;

fn code(result: Result<impl Sized, fsguard::Error>) -> Code {
    match result {
        Ok(_) => panic!("the guard let it through"),
        Err(e) => e.code(),
    }
}

/// A temporary base with the two startup folders registered (not yet
/// existing before) and a folder next to them that is not.
fn setup() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
    let base = tempfile::tempdir().unwrap();
    let config = base.path().join("config");
    let data = base.path().join("data");
    let outside = base.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("private.txt"), "private").unwrap();
    register(&config, &data).unwrap();
    (base, config, data, outside)
}

#[test]
fn the_startup_folders_are_made_and_usable() {
    let (_base, config, data, _) = setup();
    assert!(config.is_dir() && data.is_dir());
    guard().write(config.join("config.toml"), "x").unwrap();
    ensure_dir(&data.join("busy").join("hearth")).unwrap();
    guard()
        .write(data.join("busy").join("hearth").join("marker"), "")
        .unwrap();
    assert_eq!(files_in(&config).unwrap(), [config.join("config.toml")]);
    guard().delete_tree(data.join("busy")).unwrap();
    assert!(!data.join("busy").exists());
}

#[test]
fn nothing_next_to_the_startup_folders_is_reachable() {
    let (_base, config, data, outside) = setup();
    let private = outside.join("private.txt");
    assert_eq!(code(guard().read(&private)), Code::OutsideRoots);
    assert_eq!(code(guard().write(&private, "changed")), Code::OutsideRoots);
    assert_eq!(code(guard().delete_file(&private)), Code::OutsideRoots);
    let up = config.join("..").join("outside").join("private.txt");
    assert_eq!(code(guard().read(&up)), Code::OutsideRoots);
    let up = data.join("..").join("outside");
    assert_eq!(code(guard().delete_tree(&up)), Code::OutsideRoots);
    assert_eq!(fs::read_to_string(&private).unwrap(), "private");
}

#[test]
fn the_startup_folders_themselves_cannot_be_deleted() {
    let (_base, config, _, _) = setup();
    assert_eq!(code(guard().delete_tree(&config)), Code::RootProtected);
    assert!(config.is_dir());
}

#[test]
fn version_control_and_environment_files_stay_out() {
    let (_base, config, _, _) = setup();
    assert_eq!(
        code(guard().write(config.join(".env"), "KEY=1")),
        Code::DeniedByPattern
    );
    fs::create_dir(config.join(".git")).unwrap();
    assert_eq!(
        code(guard().write(config.join(".git").join("config"), "[remote]")),
        Code::DeniedByPattern
    );
}

#[test]
fn a_folder_of_hearths_own_goes_entirely_and_nothing_next_to_it() {
    let (_base, config, _, outside) = setup();
    fs::create_dir_all(config.join("projects").join("deep")).unwrap();
    fs::write(config.join("projects").join("deep").join("a.toml"), "x").unwrap();
    fs::write(config.join("config.toml"), "x").unwrap();
    delete_root(&config).unwrap();
    assert!(!config.exists());
    assert!(outside.join("private.txt").exists());
    // Its root went with it: the path leads nowhere now.
    assert_eq!(
        code(guard().write(config.join("config.toml"), "x")),
        Code::OutsideRoots
    );
    // Gone already is fine.
    delete_root(&config).unwrap();
}

#[test]
fn an_unregistered_folder_is_deleted_only_as_asked() {
    let base = tempfile::tempdir().unwrap();
    let service = base.path().join("hearth");
    fs::create_dir_all(service.join("vmd").join("home")).unwrap();
    fs::write(service.join("vmd").join("vmd.toml"), "x").unwrap();
    fs::write(base.path().join("next-to-it.txt"), "x").unwrap();
    delete_root(&service).unwrap();
    assert!(!service.exists());
    assert!(base.path().join("next-to-it.txt").exists());
    assert_eq!(
        code(guard().delete_file(base.path().join("next-to-it.txt"))),
        Code::OutsideRoots
    );
}

#[test]
fn a_folder_that_still_holds_something_stays() {
    let base = tempfile::tempdir().unwrap();
    let programs = base.path().join("hearth");
    fs::create_dir(&programs).unwrap();
    fs::write(programs.join("notes.txt"), "mine").unwrap();
    hearth_core::files::allow(&programs, Perms::READ | Perms::DELETE).unwrap();
    let error = remove_empty_root(&programs).unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::DirectoryNotEmpty);
    assert_eq!(
        fs::read_to_string(programs.join("notes.txt")).unwrap(),
        "mine"
    );
    // Still registered: the guard may still read there.
    assert_eq!(
        guard().read_to_string(programs.join("notes.txt")).unwrap(),
        "mine"
    );
    guard().delete_file(programs.join("notes.txt")).unwrap();
    remove_empty_root(&programs).unwrap();
    assert!(!programs.exists());
}

#[cfg(unix)]
#[test]
fn a_link_out_of_the_startup_folders_leads_nowhere() {
    let (_base, config, _, outside) = setup();
    std::os::unix::fs::symlink(&outside, config.join("projects")).unwrap();
    std::os::unix::fs::symlink(outside.join("private.txt"), config.join("config.toml")).unwrap();
    assert_eq!(
        code(guard().read(config.join("config.toml"))),
        Code::LinkInPath
    );
    assert_eq!(
        code(guard().read(config.join("projects").join("private.txt"))),
        Code::OutsideRoots
    );
    assert_eq!(
        code(guard().write(config.join("config.toml"), "changed")),
        Code::LinkInPath
    );
    assert_eq!(
        fs::read_to_string(outside.join("private.txt")).unwrap(),
        "private"
    );
}

#[test]
fn paths_written_alike_resolve_nothing() {
    let base = Path::new(if cfg!(windows) { r"C:\base" } else { "/base" });
    assert!(written_alike(
        &base.join("a").join("b"),
        &base.join("a").join(".").join("b")
    ));
    assert!(!written_alike(
        &base.join("a"),
        &base.join("a").join("..").join("a")
    ));
    assert!(!written_alike(&base.join("a"), &base.join("b")));
    #[cfg(windows)]
    {
        assert!(written_alike(
            Path::new(r"\\?\C:\Users\u\x"),
            Path::new(r"c:\users\U\X")
        ));
        assert!(!written_alike(Path::new(r"C:\x"), Path::new(r"D:\x")));
    }
}

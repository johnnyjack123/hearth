#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;
use std::fs;

fn elf(machine: u16, appimage: bool) -> Vec<u8> {
    let mut head = vec![0u8; 64];
    head[..4].copy_from_slice(b"\x7fELF");
    head[4] = 2;
    head[5] = 1;
    if appimage {
        head[8..11].copy_from_slice(b"AI\x02");
    }
    head[18..20].copy_from_slice(&machine.to_le_bytes());
    head
}

fn own_machine() -> u16 {
    if vm_architecture() == "aarch64" {
        0xb7
    } else {
        0x3e
    }
}

fn other_machine() -> u16 {
    if vm_architecture() == "aarch64" {
        0x3e
    } else {
        0xb7
    }
}

#[test]
fn only_program_files_pass() {
    assert_eq!(kind_of(&elf(own_machine(), false)), Ok(FileKind::Program));
    assert_eq!(kind_of(&elf(own_machine(), true)), Ok(FileKind::AppImage));
    let foreign = kind_of(&elf(other_machine(), false)).unwrap_err();
    assert!(foreign.contains("gebaut"), "{foreign}");
    let mut thirty_two = elf(own_machine(), false);
    thirty_two[4] = 1;
    assert!(kind_of(&thirty_two).is_err());
    assert_eq!(kind_of(b"!<arch>\ndebian-binary   "), Ok(FileKind::Deb));
    assert_eq!(kind_of(&[0x1f, 0x8b, 8, 0]), Ok(FileKind::Tar));
    assert_eq!(kind_of(b"\xfd7zXZ\x00rest"), Ok(FileKind::Tar));
    assert_eq!(kind_of(b"PK\x03\x04rest"), Ok(FileKind::Zip));
    // Keys, documents, scripts, Windows programs: never.
    for refused in [
        &b"-----BEGIN OPENSSH PRIVATE KEY-----"[..],
        b"ssh-ed25519 AAAA",
        b"#!/bin/sh\necho",
        b"MZ\x90\x00",
        b"%PDF-1.7",
        b"!<arch>\nother",
        b"",
    ] {
        assert!(kind_of(refused).is_err(), "{refused:?}");
    }
}

/// A zip whose first entry is `name`.
fn zip_starting_with(name: &str) -> Vec<u8> {
    let mut head = b"PK\x03\x04".to_vec();
    head.resize(26, 0);
    head.extend_from_slice(&u16::try_from(name.len()).unwrap().to_le_bytes());
    head.extend_from_slice(&[0, 0]);
    head.extend_from_slice(name.as_bytes());
    head
}

#[test]
fn documents_do_not_pass_as_archives() {
    assert_eq!(kind_of(&zip_starting_with("bin/rg")), Ok(FileKind::Zip));
    for document in ["mimetype", "[Content_Types].xml"] {
        assert!(kind_of(&zip_starting_with(document)).is_err(), "{document}");
    }
    let temp = crate::files::testing::test_dir();
    for (name, bytes, ok) in [
        ("tools.zip", zip_starting_with("bin/rg"), true),
        ("Tools.ZIP", zip_starting_with("bin/rg"), true),
        ("Steuer.docx", zip_starting_with("word/document.xml"), false),
        ("book.epub", zip_starting_with("META-INF/x"), false),
        ("node.tar.xz", b"\xfd7zXZ\x00rest".to_vec(), true),
        ("tool.tgz", vec![0x1f, 0x8b, 8, 0], true),
        ("backup.sql.gz", vec![0x1f, 0x8b, 8, 0], false),
        ("fd_arm64", b"!<arch>\ndebian-binary   ".to_vec(), true),
    ] {
        let file = temp.path().join(name);
        fs::write(&file, bytes).unwrap();
        assert_eq!(inspect(&file).is_ok(), ok, "{name}");
    }
}

#[test]
fn only_paths_on_local_drives_count() {
    for remote in [
        r"\\203.0.113.5\s\a",
        r"\\host@SSL@443\x",
        r"\\?\UNC\host\share\x",
        r"\\?\C:\Tools\rg",
        r"\\.\C:\Tools\rg",
        r"C:Tools\rg",
        r"Tools\rg",
        "/usr/bin/rg",
    ] {
        assert!(!on_local_drive(Path::new(remote)), "{remote}");
        assert!(!disk_path(Path::new(remote)), "{remote}");
    }
    #[cfg(windows)]
    assert!(disk_path(Path::new(r"Q:\Tools\rg")));
    // The drive Windows itself runs from is a local disk.
    #[cfg(windows)]
    {
        let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".to_owned());
        assert!(on_local_drive(Path::new(&format!(r"{system}\Tools\rg"))));
    }
}

#[test]
fn names_come_from_the_file() {
    for (file, name) in [
        ("C:/x/rg", "rg"),
        ("C:/x/tool-1.2.tar.gz", "tool"),
        ("C:/x/fd_10.2.0_arm64.deb", "fd"),
        ("C:/x/hearth-greet_1.2.3_all.deb", "hearth-greet"),
        ("C:/x/Obsidian-1.6.7-arm64.AppImage", "obsidian"),
        ("C:/x/my tool v2.zip", "my-tool-v2"),
        ("C:/x/node-v22.1.0-linux-arm64.tar.xz", "node"),
        ("C:/x/1.2.zip", "1-2"),
        ("C:/x/äöü", "programm"),
    ] {
        assert_eq!(suggested_name(Path::new(file)), name, "{file}");
    }
}

#[test]
fn copies_get_plain_names() {
    assert_eq!(copy_name(Path::new("C:/x/rg"), FileKind::Program), "rg");
    assert_eq!(
        copy_name(Path::new("C:/x/Mein Tool (1).AppImage"), FileKind::AppImage),
        "Mein_Tool__1_.AppImage"
    );
    assert_eq!(
        copy_name(Path::new("C:/x/.hidden"), FileKind::Program),
        "hidden"
    );
    assert_eq!(copy_name(Path::new("C:/x/pkg"), FileKind::Deb), "pkg.deb");
    assert_eq!(copy_name(Path::new("C:/x/äöü"), FileKind::Zip), "___");
}

#[test]
fn approved_files_become_apps_with_their_own_copy() {
    let temp = crate::files::testing::test_dir();
    let config = ConfigDir::new(temp.path().join("home"));
    let original = temp.path().join("my tool");
    fs::write(&original, elf(own_machine(), false)).unwrap();

    let app = add(&config, "mytool", "Mein \"Tool\"", &original).unwrap();
    assert_eq!(app.title, "Mein \"Tool\"");
    assert!(
        app.install.contains("hearth_program 'mytool'"),
        "{}",
        app.install
    );
    assert!(app.hosts.is_empty());
    let copy = config.app_files_dir().join("mytool").join("my_tool");
    assert_eq!(app.file.as_ref().unwrap().host, copy);
    assert!(copy.exists());
    // Read back like any recipe, as the computer's own.
    let loaded = config.app("mytool").unwrap();
    assert_eq!(loaded.file.unwrap().host, copy);
    assert_eq!(loaded.source, crate::config::AppSource::Local);

    // Changing the original changes nothing until approved again.
    fs::write(&original, b"#!/bin/sh\nevil").unwrap();
    assert_eq!(fs::read(&copy).unwrap(), elf(own_machine(), false));
    assert!(add(&config, "mytool", "Mein Tool", &original).is_err());
    assert!(copy.exists());

    // A new approval installs anew: the script changes with it.
    fs::write(&original, elf(own_machine(), false)).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1100));
    let again = add(&config, "mytool", "Mein Tool", &original).unwrap();
    assert_ne!(again.install, app.install);

    // Names of the catalog stay theirs; forgetting removes copy and recipe.
    assert!(add(&config, "rust", "Rust", &original).is_err());
    assert!(forget(&config, "rust").is_err());
    forget(&config, "mytool").unwrap();
    assert!(matches!(config.app("mytool"), Err(Error::AppUnknown(_))));
    assert!(!config.app_files_dir().join("mytool").exists());
}

#[test]
fn packages_and_archives_install_with_their_helpers() {
    let temp = crate::files::testing::test_dir();
    let config = ConfigDir::new(temp.path().join("home"));
    let deb = temp.path().join("tool_1.0_arm64");
    fs::write(&deb, b"!<arch>\ndebian-binary   ").unwrap();
    let app = add(&config, "tool", "Tool", &deb).unwrap();
    assert_eq!(app.file.as_ref().unwrap().name, "tool_1.0_arm64.deb");
    assert!(app.install.contains("hearth_apt \"$HEARTH_FILE\""));
    assert_eq!(app.hosts[0].to_string(), "deb.debian.org");

    let zip = temp.path().join("tools.zip");
    fs::write(&zip, b"PK\x03\x04rest").unwrap();
    let app = add(&config, "tools", "Tools", &zip).unwrap();
    assert!(app.install.contains("hearth_unpack zip"));
    assert_eq!(app.path, ["bin"]);
}

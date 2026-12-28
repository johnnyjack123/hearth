#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;

#[cfg(windows)]
#[test]
fn service_roots_with_links_or_foreign_owners_fail() {
    let tmp = crate::files::testing::test_dir();
    let root = tmp.path().join("hearth");
    // Missing: the installer creates it.
    check_service_root(&root, None, true).unwrap();
    std::fs::create_dir_all(root.join("vmd")).unwrap();
    // Created by this user: only trusted when named.
    let me = current_user_sid().unwrap();
    assert!(check_service_root(&root, None, true).is_err());
    check_service_root(&root, Some(&me), true).unwrap();
    // A junction inside, as `mklink /J` makes it without admin rights.
    let target = tmp.path().join("elsewhere");
    std::fs::create_dir_all(&target).unwrap();
    let made = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(root.join("vmd").join("home"))
        .arg(&target)
        .output()
        .unwrap();
    assert!(made.status.success(), "{made:?}");
    let error = check_service_root(&root, Some(&me), true)
        .unwrap_err()
        .to_string();
    assert!(error.contains("Verknüpfung"), "{error}");
    // Not looked for when the service starts: only administrators can
    // add anything after the install.
    check_service_root(&root, Some(&me), false).unwrap();
}

#[cfg(windows)]
#[test]
fn current_user_has_a_sid() {
    let sid = current_user_sid().unwrap();
    assert!(sid.starts_with("S-1-5-"), "{sid}");
}

#[test]
fn checks_of_what_the_service_trusts() {
    assert!(is_user_sid("S-1-5-21-1004336348-1177238915-682003330-1001"));
    assert!(!is_user_sid("S-1-5-18"));
    assert!(!is_user_sid("S-1-5-21-1-2-3-4)(A;;GA;;;WD"));
    assert!(below_program_files(std::path::Path::new(
        r"C:\Program Files\RedHat\Podman\podman.exe"
    )));
    assert!(!below_program_files(std::path::Path::new(
        r"C:\Program Files\..\Users\x\podman.exe"
    )));
    assert!(!below_program_files(std::path::Path::new(
        r"C:\Users\x\podman.exe"
    )));
}

#[test]
fn protocol_lines() {
    assert_eq!(
        serde_json::to_string(&Request::Restart).unwrap(),
        r#"{"op":"restart"}"#
    );
    assert_eq!(
        serde_json::to_string(&Request::StopIdle).unwrap(),
        r#"{"op":"stop-idle"}"#
    );
    let answer: Response = serde_json::from_str(r#"{"ok":true,"state":"unresponsive"}"#).unwrap();
    assert_eq!(answer.state, VmState::Unresponsive);
    assert!(answer.message.is_empty());
    assert!(serde_json::from_str::<Request>(r#"{"op":"rm"}"#).is_err());
}

#[test]
fn service_paths_are_fixed() {
    let json = machine_json("hearth");
    assert!(json.starts_with(service_dir()));
    assert!(json.ends_with("hyperv\\hearth.json") || json.ends_with("hyperv/hearth.json"));
}

#[test]
fn ssh_greeting_is_required() {
    use std::net::TcpListener;
    // Accepts but never greets, like gvproxy in front of a hung VM.
    let silent = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = silent.local_addr().unwrap().port();
    let hold = std::thread::spawn(move || silent.accept().map(|(s, _)| s));
    assert!(!ssh_answers(port, Duration::from_millis(300)));
    drop(hold.join());

    let greeting = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let port = greeting.local_addr().unwrap().port();
    std::thread::spawn(move || {
        if let Ok((mut stream, _)) = greeting.accept() {
            let _ = stream.write_all(b"SSH-2.0-OpenSSH_9.9\r\n");
        }
    });
    assert!(ssh_answers(port, Duration::from_secs(2)));
}

#[test]
fn below_a_folder_is_compared_as_text() {
    let folder = Path::new(r"C:\Program Files");
    assert!(is_below(
        Path::new(r"c:\program files\RedHat\Podman\podman.exe"),
        folder
    ));
    assert!(is_below(
        Path::new("C:/Program Files/RedHat/podman.exe"),
        folder
    ));
    assert!(is_below(
        Path::new(r"C:\Program Files\x"),
        Path::new(r"C:\Program Files\")
    ));
    // The folder itself, a neighbour with the same start, a way out.
    assert!(!is_below(Path::new(r"C:\Program Files"), folder));
    assert!(!is_below(
        Path::new(r"C:\Program Files Evil\podman.exe"),
        folder
    ));
    assert!(!is_below(
        Path::new(r"C:\Program Files\..\Users\x\podman.exe"),
        folder
    ));
    assert!(!is_below(Path::new(r"D:\Program Files\podman.exe"), folder));
}

/// Marks the run of `system_folders_ignore_the_environment` in a child
/// process with a changed environment.
#[cfg(windows)]
const SYSTEM_FOLDERS_CHILD: &str = "HEARTH_TEST_SYSTEM_FOLDERS_CHILD";

/// The folders the elevated half of `hearth vmd` relies on, on one line.
#[cfg(windows)]
fn system_folders() -> String {
    format!(
        "{}|{}|{}|{}",
        system32().display(),
        program_files().display(),
        service_dir().display(),
        below_program_files(Path::new(r"Z:\Program Files\podman.exe"))
    )
}

// Security review 28.12., finding 10: an elevated process inherits the
// user's environment, so the folders must not follow it. This test runs
// itself again with such variables pointing elsewhere and compares.
#[cfg(windows)]
#[test]
fn system_folders_ignore_the_environment() {
    if std::env::var_os(SYSTEM_FOLDERS_CHILD).is_some() {
        println!("hearth-system-folders:{}", system_folders());
        return;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "vmd::tests::system_folders_ignore_the_environment",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(SYSTEM_FOLDERS_CHILD, "1")
        .env("SystemDrive", "Z:")
        .env("SystemRoot", r"Z:\Windows")
        .env("windir", r"Z:\Windows")
        .env("ProgramFiles", r"Z:\Program Files")
        .env("ProgramW6432", r"Z:\Program Files")
        .env("ProgramData", r"Z:\ProgramData")
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success(), "{output:?}");
    let child = stdout
        .lines()
        // libtest writes the test's name in front on the same line.
        .find_map(|line| line.split_once("hearth-system-folders:"))
        .map(|(_, folders)| folders)
        .unwrap_or_else(|| panic!("no folders from the child: {stdout}"));
    assert_eq!(child, system_folders());
    assert!(!child.to_lowercase().contains("z:"), "{child}");
}

#[cfg(windows)]
#[test]
fn system_folders_are_where_windows_keeps_them() {
    let system32 = system32();
    // Windows reports it in lower case (`system32`).
    assert!(
        system32
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("system32")),
        "{}",
        system32.display()
    );
    assert!(crate::files::probe(&system32.join("icacls.exe")).is_some());
    let program_files = program_files();
    assert!(program_files.is_absolute(), "{}", program_files.display());
    assert!(crate::files::probe(&program_files) == Some(crate::files::Kind::Dir));
    // Both on the drive Windows runs from, like ProgramData of the service.
    let drive = system_drive();
    assert!(system32.starts_with(&drive), "{}", drive.display());
    assert!(service_dir().starts_with(&drive));
}

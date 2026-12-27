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

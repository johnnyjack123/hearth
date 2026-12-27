#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use std::fs;

use super::*;

#[test]
fn names_programs_that_vanished() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("hearthd.exe"), b"x").unwrap();
    let guard = files::guard(dir.path()).unwrap();
    let names = ["hearth.exe", "hearthd.exe", "hearth-vmd.exe"];
    assert_eq!(
        missing(&guard, dir.path(), &names),
        ["hearth.exe", "hearth-vmd.exe"]
    );
    let hint = quarantine_hint(&["hearth.exe"]);
    assert!(hint.contains("hearth.exe fehlt"), "{hint}");
    assert!(hint.contains("Schutzverlauf"), "{hint}");
    assert!(!hint.contains("  Schadsoftware"), "{hint}");
}

#[test]
fn programs_are_put_in_place_and_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("Programs").join("hearth");
    let guard = files::guard(&target).unwrap();
    // Without hearth.exe, which install_into would start to stop the service.
    let programs: [(&str, &[u8]); 2] = [("hearth-app.exe", b"eins"), ("hearthd.exe", b"zwei")];
    install_into(&guard, &target, &programs).unwrap();
    assert_eq!(fs::read(target.join("hearth-app.exe")).unwrap(), b"eins");
    install_into(&guard, &target, &[("hearthd.exe", b"drei")]).unwrap();
    assert_eq!(fs::read(target.join("hearthd.exe")).unwrap(), b"drei");
    // Nothing is left beside them.
    let mut names: Vec<String> = fs::read_dir(&target)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert_eq!(names, ["hearth-app.exe", "hearthd.exe"]);
}

// Runs a copy of Windows' ping; the setup program exists for Windows only.
#[cfg(windows)]
#[test]
fn running_programs_move_aside_instead_of_failing() {
    let dir = tempfile::tempdir().unwrap();
    let guard = files::guard(dir.path()).unwrap();
    // A copy of ping stands in for a harness that still runs.
    let running = dir.path().join("hearthd.exe");
    let system =
        std::env::var_os("SystemRoot").map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from);
    fs::copy(system.join("System32").join("PING.EXE"), &running).unwrap();
    let mut child = Command::new(&running)
        .args(["-n", "30", "127.0.0.1"])
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    std::thread::sleep(Duration::from_millis(300));
    assert!(in_use(&guard, &running));
    assert!(!wait_until_free(
        &guard,
        std::slice::from_ref(&running),
        Duration::from_millis(300)
    ));

    let installed = install_into(
        &guard,
        dir.path(),
        &[("hearthd.exe", b"neu"), ("hearth-vmd.exe", b"vmd")],
    );
    assert_eq!(installed, Ok(()));
    assert_eq!(fs::read(&running).unwrap(), b"neu");
    assert_eq!(fs::read(dir.path().join("hearth-vmd.exe")).unwrap(), b"vmd");
    let aside = dir.path().join("hearthd.exe.old1");
    assert!(aside.exists());
    assert!(!dir.path().join("hearthd.exe.new").exists());

    // The next update deletes what moved aside once it ended.
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(wait_until_free(
        &guard,
        std::slice::from_ref(&aside),
        Duration::from_secs(5)
    ));
    install_into(&guard, dir.path(), &[("hearthd.exe", b"neuer")]).unwrap();
    assert!(!aside.exists());
    assert_eq!(fs::read(&running).unwrap(), b"neuer");
}

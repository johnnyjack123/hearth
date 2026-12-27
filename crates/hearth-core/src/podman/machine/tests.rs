#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;

// Trimmed copy of a real machine JSON written by podman 5.8.3 (Hyper-V).
const SAMPLE: &str = r#"{
        "Created": "2026-10-12T12:41:10.151706+02:00",
        "HostUser": { "Rootful": false, "UID": 1000, "HostUserModified": false },
        "Mounts": [{
            "OriginalInput": "C:\\Users\\u\\AppData\\Local\\hearth\\exchange:/mnt/exchange",
            "ReadOnly": false,
            "Source": "C:\\Users\\u\\AppData\\Local\\hearth\\exchange",
            "Tag": "vol0", "Target": "/mnt/exchange", "Type": "9p", "VSockNumber": 64070
        }],
        "Name": "hearth",
        "Resources": { "CPUs": 4, "DiskSize": 40, "Memory": 4096, "USBs": [] },
        "SSH": {
            "IdentityPath": "C:\\Users\\u\\.local\\share\\containers\\podman\\machine\\machine",
            "Port": 51747,
            "RemoteUsername": "core"
        }
    }"#;

#[test]
fn parses_real_machine_json() {
    let machine = MachineConfig::parse(SAMPLE, Path::new("hearth.json")).unwrap();
    assert_eq!(machine.name, "hearth");
    assert_eq!(machine.ssh_port, 51747);
    assert_eq!(
        machine.url(),
        "ssh://core@127.0.0.1:51747/run/user/1000/podman/podman.sock"
    );
    assert_eq!(machine.mounts.len(), 1);
    assert_eq!(machine.mounts[0].target, "/mnt/exchange");
}

#[test]
fn null_mounts() {
    let no_mounts = SAMPLE.replacen(r#""Mounts": ["#, r#""Unused": ["#, 1);
    let no_mounts = no_mounts.replacen(r#""Name""#, r#""Mounts": null, "Name""#, 1);
    let machine = MachineConfig::parse(&no_mounts, Path::new("x.json")).unwrap();
    assert!(machine.mounts.is_empty());
}

#[test]
fn rootful_socket() {
    let rootful = SAMPLE.replace(r#""Rootful": false"#, r#""Rootful": true"#);
    let machine = MachineConfig::parse(&rootful, Path::new("x.json")).unwrap();
    assert_eq!(machine.socket_path(), "/run/podman/podman.sock");
}

#[test]
fn missing_file_is_reported() {
    let dir = crate::files::testing::test_dir();
    let err = MachineConfig::from_path(&dir.path().join("nope.json")).unwrap_err();
    assert!(matches!(err, Error::MachineConfigMissing { .. }));
}

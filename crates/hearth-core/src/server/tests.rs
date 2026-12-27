#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;
use std::fs;

const TOKEN: &str = "hd_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

#[test]
fn device_proofs_match_the_server() {
    // The same values are in the server's test (`internet.test.ts`).
    let (stored, lookup) = device_lookup("hd_example-token");
    assert_eq!(
        stored,
        "a71e718f66da4e3bde5b7756f407734208d50d07f5e67f411329e17883285433"
    );
    assert_eq!(
        lookup,
        "a0cc9c1632b9567bfe8d4d7aa836e1298dbf103fcfdcada8481e691668153c1d"
    );
    let origins = [
        "https://hearth.example.org".to_owned(),
        "http://192.168.1.50:8080".to_owned(),
    ];
    assert_eq!(
        device_proof(&stored, "00112233445566778899aabbccddeeff", &origins),
        "0e4b40dd22a09f8f8f810641390c2f8a6ac2ccb5cf35264e5b7d32aacbe4d0a3"
    );
}

#[test]
fn plain_http_only_at_home() {
    for home in [
        "https://hearth.example.org",
        "http://localhost:8080",
        "http://127.0.0.1:8080",
        "http://192.168.1.50:8080",
        "http://10.0.0.2",
        "http://100.101.102.103:8080",
        "http://[::1]:8080",
        "http://[fd12::1]:8080",
        "http://homeserver:8080",
        "http://pi.local:8080",
        "http://homeserver.tail1234.ts.net:8080",
    ] {
        assert!(private_or_encrypted(home), "{home}");
    }
    for outside in [
        "http://hearth.example.org",
        "http://203.0.113.5:8080",
        "http://[2001:db8::1]:8080",
    ] {
        assert!(!private_or_encrypted(outside), "{outside}");
    }
}

#[test]
fn origins_compare_like_a_browser_forms_them() {
    assert_eq!(
        origin_of("https://Hearth.Example.org:443"),
        "https://hearth.example.org"
    );
    assert_eq!(origin_of("http://lan.local:80/"), "http://lan.local");
    assert_eq!(
        origin_of("http://192.168.1.50:8080"),
        "http://192.168.1.50:8080"
    );
    // Another port is another server.
    assert_ne!(
        origin_of("https://hearth.example.org:8443"),
        origin_of("https://hearth.example.org")
    );
    assert!(same_origin(
        "https://Hearth.example.org/device?code=AB",
        "https://hearth.example.org:443"
    ));
    assert!(!same_origin(
        "https://hearth.example.org@evil.example/device",
        "https://hearth.example.org"
    ));
    assert!(!same_origin(
        "http://hearth.example.org/device",
        "https://hearth.example.org"
    ));
}

#[test]
fn urls() {
    assert_eq!(
        normalize_url("http://localhost:8080/").unwrap(),
        "http://localhost:8080"
    );
    assert_eq!(
        normalize_url(" https://hearth.example ").unwrap(),
        "https://hearth.example"
    );
    for bad in [
        "localhost:8080",
        "ftp://x",
        "http://",
        "http://a/b",
        "http://u@x",
        "http://a b",
    ] {
        assert!(normalize_url(bad).is_err(), "{bad:?} accepted");
    }
}

#[test]
fn upstream_for_the_vm() {
    let vm = Some("192.168.127.254");
    let local = llm_upstream("http://localhost:8080", vm, TOKEN, None).unwrap();
    assert_eq!(local.url(), "http://192.168.127.254:8080/api/llm/proxy");
    let ip = llm_upstream("http://127.0.0.1:9000/", vm, TOKEN, None).unwrap();
    assert_eq!(ip.url(), "http://192.168.127.254:9000/api/llm/proxy");
    let v6 = llm_upstream("http://[::1]:9000", vm, TOKEN, None).unwrap();
    assert_eq!(v6.url(), "http://192.168.127.254:9000/api/llm/proxy");
    let lan = llm_upstream("http://hearth.lan", vm, TOKEN, None).unwrap();
    assert_eq!(lan.url(), "http://hearth.lan/api/llm/proxy");
    let lan6 = llm_upstream("http://[fd00::1:5]:8080", vm, TOKEN, None).unwrap();
    assert_eq!(lan6.url(), "http://[fd00::1:5]:8080/api/llm/proxy");
    assert!(llm_upstream("http://localhost:8080", None, TOKEN, None).is_err());

    let remote = llm_upstream("https://hearth.example", vm, TOKEN, None).unwrap();
    assert_eq!(remote.url(), "https://hearth.example/api/llm/proxy");
    assert!(remote.ca().is_empty());
    let port = llm_upstream("https://hearth.example:8443", vm, TOKEN, None).unwrap();
    assert_eq!(port.url(), "https://hearth.example:8443/api/llm/proxy");
    // The certificate would name localhost, not the VM's host address.
    let local_tls = llm_upstream("https://localhost:8443", vm, TOKEN, None).unwrap_err();
    assert!(
        local_tls.to_string().contains("http://localhost:8443"),
        "{local_tls}"
    );
}

const CA_PEM: &str = include_str!("../../../hearth-gateway/tests/fixtures/ca.pem");
const SERVER_PEM: &str = include_str!("../../../hearth-gateway/tests/fixtures/server.pem");

#[test]
fn own_ca() {
    let dir = crate::files::testing::test_dir();
    let pem_file = dir.path().join("root.crt");
    fs::write(&pem_file, CA_PEM).unwrap();
    let ca = ServerCa::load(&pem_file).unwrap();
    assert_eq!(ca.certificates().len(), 1);
    assert_eq!(ca.path(), pem_file);

    // DER as Windows exports it, and a chain in PEM.
    let der_file = dir.path().join("root.cer");
    fs::write(&der_file, &ca.certificates()[0]).unwrap();
    assert_eq!(
        ServerCa::load(&der_file).unwrap().certificates(),
        ca.certificates()
    );
    let chain_file = dir.path().join("chain.pem");
    fs::write(&chain_file, SERVER_PEM).unwrap();
    assert_eq!(ServerCa::load(&chain_file).unwrap().certificates().len(), 2);

    let tls = llm_upstream("https://hearth.example", None, TOKEN, Some(&ca)).unwrap();
    assert_eq!(tls.ca(), ca.certificates());
    // Only TLS needs it; an http:// server ignores it.
    let plain = llm_upstream("http://hearth.lan", None, TOKEN, Some(&ca)).unwrap();
    assert!(plain.ca().is_empty());
    assert!(ServerClient::new("https://hearth.example", Some(&ca)).is_ok());

    let config = ServerConfig {
        url: None,
        ca: Some(pem_file.clone()),
    };
    assert_eq!(ServerCa::from_config(&config).unwrap(), Some(ca));
    assert_eq!(
        ServerCa::from_config(&ServerConfig::default()).unwrap(),
        None
    );

    let empty = dir.path().join("empty.pem");
    fs::write(&empty, "nothing here\n").unwrap();
    let big = dir.path().join("big.pem");
    fs::write(&big, CA_PEM.repeat(1000)).unwrap();
    for bad in [dir.path().join("missing.pem"), empty, big] {
        let error = ServerCa::load(&bad).unwrap_err().to_string();
        assert!(error.contains("server.ca"), "{error}");
    }
}

#[test]
fn poll_answers_parse() {
    let pending: PairingPoll = serde_json::from_str(r#"{"status":"pending"}"#).unwrap();
    assert_eq!(pending, PairingPoll::Pending);
    let approved: PairingPoll =
        serde_json::from_str(r#"{"status":"approved","deviceId":"d1","token":"t"}"#).unwrap();
    assert_eq!(
        approved,
        PairingPoll::Approved {
            device_id: "d1".into(),
            token: "t".into()
        }
    );
    let start: PairingStart = serde_json::from_str(
            r#"{"deviceCode":"dc","userCode":"ABCD-EFGH","verificationUri":"u","verificationUriComplete":"u?c","expiresIn":600,"interval":2}"#,
        )
        .unwrap();
    assert_eq!(start.user_code, "ABCD-EFGH");
}

#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;
use crate::config::{AppConfig, ConfigDir};

/// A configuration without own apps, registered with the guard.
static EMPTY: std::sync::LazyLock<tempfile::TempDir> =
    std::sync::LazyLock::new(crate::files::testing::test_dir);

fn app(name: &str) -> AppConfig {
    ConfigDir::new(EMPTY.path().join("none")).app(name).unwrap()
}

fn volume(name: &str, labels: &[(&str, &str)]) -> VolumeInfo {
    VolumeInfo {
        name: name.to_owned(),
        labels: labels
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect(),
    }
}

#[test]
fn image_path_matches_the_containerfile() {
    let containerfile = include_str!("../../../../images/base/Containerfile");
    let path = containerfile
        .lines()
        .find_map(|line| line.trim().strip_prefix("PATH="))
        .unwrap()
        .trim_end_matches(" \\");
    assert_eq!(path, IMAGE_PATH);
    let profile = include_str!("../../../../images/base/profile.sh");
    assert!(profile.contains("HEARTH_APPS_PATH"));
}

#[test]
fn inventory_pairs_installs_with_receipts() {
    let labels = |app: &'static str, id: &'static str| {
        vec![
            (APP_LABEL, app),
            (INSTALL_LABEL, id),
            (RECIPE_LABEL, "r1"),
            (VERSION_LABEL, "1.0"),
        ]
    };
    let volumes = [
        volume("hearth-ws-demo", &[]),
        volume("hearth-app-go-6a000000", &labels("go", "6a000000")),
        volume("hearth-app-go-6a000000-ready", &labels("go", "6a000000")),
        volume("hearth-app-go-6b000000", &labels("go", "6b000000")),
        volume("hearth-app-go-6b000000-ready", &labels("go", "6b000000")),
        // broke off: no receipt
        volume("hearth-app-rust-6c000000", &labels("rust", "6c000000")),
        // receipt whose install is gone
        volume("hearth-app-c-6a000000-ready", &labels("c", "6a000000")),
    ];
    let inventory = Inventory::from_volumes(&volumes);
    assert_eq!(inventory.ready.len(), 2);
    assert_eq!(
        inventory.latest("go").unwrap().volume,
        "hearth-app-go-6b000000"
    );
    assert_eq!(inventory.latest("go").unwrap().version, "1.0");
    assert!(inventory.latest("rust").is_none());
    assert!(inventory.latest("c").is_none());
    let old: Vec<_> = inventory.superseded().iter().map(|i| &i.volume).collect();
    assert_eq!(old, ["hearth-app-go-6a000000"]);
    assert_eq!(
        inventory.leftovers,
        ["hearth-app-c-6a000000-ready", "hearth-app-rust-6c000000"]
    );
}

#[test]
fn environment_of_apps() {
    assert!(environment([]).unwrap().is_empty());
    let rust = app("rust");
    let c = app("c");
    let env = environment([&c, &rust]).unwrap();
    assert_eq!(
        env["PATH"],
        "/opt/hearth-tools/bin:/opt/hearth-apps/c/bin:/opt/hearth-apps/rust/cargo/bin:\
             /home/agent/.cargo/bin:/home/agent/.local/bin:/usr/local/sbin:/usr/local/bin:\
             /usr/sbin:/usr/bin:/sbin:/bin"
    );
    assert_eq!(
        env["HEARTH_APPS_PATH"],
        "/opt/hearth-apps/c/bin:/opt/hearth-apps/rust/cargo/bin:/home/agent/.cargo/bin"
    );
    assert_eq!(env["RUSTUP_HOME"], "/opt/hearth-apps/rust/rustup");
    assert_eq!(env["CARGO_HOME"], "/home/agent/.cargo");

    let mut other = app("java");
    other.title = "Anderes Java".into();
    other.env.insert("JAVA_HOME".into(), "/elsewhere".into());
    let error = environment([&app("java"), &other]).unwrap_err().to_string();
    assert!(error.contains("JAVA_HOME"), "{error}");
}

#[test]
fn versions_are_plain_words() {
    assert_eq!(clean_version("1.99.1\n"), "1.99.1");
    assert_eq!(clean_version("14.2.0-19+deb13u1"), "14.2.0-19+deb13u1");
    assert_eq!(clean_version(""), "?");
    assert_eq!(clean_version("1.0 \u{1b}[31mred"), "?");
    assert_eq!(clean_version(&"9".repeat(41)), "?");
}

#[test]
fn recipe_hash_follows_the_script() {
    let go = app("go");
    let mut changed = go.clone();
    assert_eq!(recipe_hash(&go), recipe_hash(&changed));
    changed.path.push("extra".into());
    assert_eq!(recipe_hash(&go), recipe_hash(&changed));
    changed.install.push_str("\ntrue");
    assert_ne!(recipe_hash(&go), recipe_hash(&changed));
}

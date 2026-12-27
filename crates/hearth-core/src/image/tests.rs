#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;
use std::fs;

#[test]
fn base_context_is_complete() {
    let names: Vec<_> = BASE_IMAGE.files.iter().map(|f| f.name).collect();
    assert!(names.contains(&"Containerfile"));
    // Every file the Containerfile copies must be embedded.
    let containerfile = BASE_IMAGE
        .files
        .iter()
        .find(|f| f.name == "Containerfile")
        .unwrap()
        .contents;
    for line in containerfile.lines().filter(|l| l.starts_with("COPY ")) {
        if line.contains("--from=") {
            continue;
        }
        let source = line
            .split_whitespace()
            .skip(1)
            .find(|word| !word.starts_with("--"))
            .unwrap();
        assert!(names.contains(&source), "{source} is not embedded");
    }
}

#[test]
fn gateway_context_is_complete() {
    let embedded: Vec<&str> = GATEWAY_SOURCE_IMAGE.files.iter().map(|f| f.name).collect();
    let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../hearth-gateway");
    let mut on_disk = vec![
        "Containerfile".to_owned(),
        "Cargo.lock".to_owned(),
        "Cargo.toml".to_owned(),
    ];
    let mut dirs = vec![crate_dir.join("src")];
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                dirs.push(path);
            } else {
                let relative = path.strip_prefix(&crate_dir).unwrap();
                let parts: Vec<_> = relative
                    .components()
                    .map(|c| c.as_os_str().to_string_lossy().into_owned())
                    .collect();
                on_disk.push(parts.join("/"));
            }
        }
    }
    for file in &on_disk {
        assert!(embedded.contains(&file.as_str()), "{file} is not embedded");
    }
    assert_eq!(
        embedded.len(),
        on_disk.len(),
        "stale entries in GATEWAY_SOURCE_IMAGE"
    );
    // The embedded copy is what the build uses, not a stale snapshot.
    for file in GATEWAY_SOURCE_IMAGE
        .files
        .iter()
        .filter(|f| f.name.starts_with("src/"))
    {
        let disk = fs::read_to_string(crate_dir.join(file.name)).unwrap();
        assert_eq!(disk, file.contents, "{}", file.name);
    }
}

/// `[[package]]` of a `Cargo.lock`.
#[derive(serde::Deserialize)]
struct LockedPackage {
    name: String,
    version: String,
    source: Option<String>,
    checksum: Option<String>,
    #[serde(default)]
    dependencies: Vec<String>,
}

#[derive(serde::Deserialize)]
struct LockFile {
    package: Vec<LockedPackage>,
}

impl LockFile {
    fn parse(text: &str) -> LockFile {
        toml::from_str(text).unwrap()
    }

    fn get(&self, name: &str, version: &str) -> Option<&LockedPackage> {
        self.package
            .iter()
            .find(|p| p.name == name && p.version == version)
    }

    /// `name`, `name version` or `name version (source)` as listed in
    /// `dependencies`; the bare name only appears when one version is
    /// locked, so the reference is unambiguous within its own file.
    fn resolve(&self, reference: &str) -> (String, String) {
        let mut words = reference.split(' ');
        let name = words.next().unwrap();
        let version = match words.next() {
            Some(version) => version.to_owned(),
            None => {
                let matches: Vec<_> = self.package.iter().filter(|p| p.name == name).collect();
                assert_eq!(matches.len(), 1, "{reference} is ambiguous");
                matches[0].version.clone()
            }
        };
        (name.to_owned(), version)
    }

    fn dependencies(&self, package: &LockedPackage) -> Vec<(String, String)> {
        let mut list: Vec<_> = package
            .dependencies
            .iter()
            .map(|d| self.resolve(d))
            .collect();
        list.sort();
        list
    }
}

/// The image is built with `--locked` from images/gateway/Cargo.lock.
/// It must be exactly the workspace lock pruned to the gateway: same
/// versions and checksums as what the workspace builds and tests. Not
/// covered here: different features of the same versions (edges the
/// workspace adds through other crates make that ambiguous); the
/// workflow `gateway.yml` builds the image context with `--locked`.
#[test]
fn gateway_lock_matches_the_workspace() {
    let hint = "images/gateway/Cargo.lock passt nicht zu Cargo.lock; neu erzeugen mit \
                    `bash scripts/gateway-lock.sh`";
    let lock = GATEWAY_SOURCE_IMAGE
        .files
        .iter()
        .find(|f| f.name == "Cargo.lock")
        .unwrap()
        .contents;
    let gateway = LockFile::parse(lock);
    let workspace_path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../Cargo.lock");
    let workspace = LockFile::parse(&fs::read_to_string(workspace_path).unwrap());

    for package in &gateway.package {
        let label = format!("{} {}", package.name, package.version);
        let theirs = workspace
            .get(&package.name, &package.version)
            .unwrap_or_else(|| panic!("{label} fehlt im Workspace. {hint}"));
        assert_eq!(package.source, theirs.source, "{label}: {hint}");
        assert_eq!(package.checksum, theirs.checksum, "{label}: {hint}");
        let ours = gateway.dependencies(package);
        let all = workspace.dependencies(theirs);
        if package.name == "hearth-gateway" {
            // The crate's own dependencies come from its manifest alone.
            assert_eq!(ours, all, "{label}: {hint}");
        } else {
            for dependency in &ours {
                assert!(all.contains(dependency), "{label} → {dependency:?}: {hint}");
            }
        }
    }

    // Nothing beyond what the gateway reaches; cargo would want to drop it.
    let mut reached = vec![gateway.resolve("hearth-gateway")];
    let mut index = 0;
    while let Some((name, version)) = reached.get(index).cloned() {
        let package = gateway
            .get(&name, &version)
            .unwrap_or_else(|| panic!("{name} {version} fehlt. {hint}"));
        for dependency in gateway.dependencies(package) {
            if !reached.contains(&dependency) {
                reached.push(dependency);
            }
        }
        index += 1;
    }
    assert_eq!(
        reached.len(),
        gateway.package.len(),
        "überzählige Pakete. {hint}"
    );
}

#[test]
fn hash_is_stable_and_sensitive() {
    let a = ImageDefinition {
        name: "t",
        tag: "localhost/t",
        files: &[ContextFile {
            name: "Containerfile",
            contents: "FROM x",
        }],
        program: None,
    };
    let b = ImageDefinition {
        files: &[ContextFile {
            name: "Containerfile",
            contents: "FROM y",
        }],
        ..a
    };
    assert_eq!(a.context_hash(), a.context_hash());
    assert_eq!(a.context_hash().len(), 16);
    assert_ne!(a.context_hash(), b.context_hash());
    // Images without a program keep their fingerprint from before.
    assert_eq!(a.context_hash(), fingerprint(["Containerfile", "FROM x"]));

    let packed = |bytes: fn() -> &'static [u8]| ImageDefinition {
        program: Some(ContextProgram {
            name: "tool",
            bytes,
        }),
        ..a
    };
    let one = packed(|| b"\x7fELF1");
    let two = packed(|| b"\x7fELF2");
    assert_ne!(one.context_hash(), two.context_hash());
    assert_ne!(packed(|| b"").context_hash(), a.context_hash());
    // Whether the gateway comes packed follows what build.rs embedded.
    assert_eq!(GATEWAY_PREBUILT, !GATEWAY_PROGRAM.is_empty());
}

#[test]
fn the_packed_gateway_runs_like_the_compiled_one() {
    // Everything after the last FROM, without the line that brings the
    // program in: built in the VM or packed, the container is the same.
    let runtime = |containerfile: &str, copy: &str| -> Vec<String> {
        let lines: Vec<&str> = containerfile.lines().collect();
        let from = lines
            .iter()
            .rposition(|line| line.starts_with("FROM "))
            .unwrap();
        lines[from..]
            .iter()
            .filter(|line| !line.starts_with(copy))
            .map(|line| (*line).to_owned())
            .collect()
    };
    let compiled = runtime(
        GATEWAY_SOURCE_IMAGE.files[0].contents,
        "COPY --from=build /src/target/release/hearth-gateway ",
    );
    let packed = runtime(
        GATEWAY_PACKED_IMAGE.files[0].contents,
        "COPY --chmod=755 hearth-gateway ",
    );
    assert_eq!(compiled, packed);
    assert!(GATEWAY_SOURCE_IMAGE.files[0].contents.contains(
        "COPY --from=build /src/target/release/hearth-gateway /usr/local/bin/hearth-gateway"
    ));
    assert!(
        GATEWAY_PACKED_IMAGE.files[0]
            .contents
            .contains("COPY --chmod=755 hearth-gateway /usr/local/bin/hearth-gateway")
    );
    // The release workflow takes the program from this stage and path.
    let workflow = include_str!("../../../../.github/workflows/windows.yml");
    assert!(workflow.contains("--target build"), "windows.yml");
    assert!(
        workflow.contains("/src/target/release/hearth-gateway"),
        "windows.yml"
    );
    assert!(
        GATEWAY_SOURCE_IMAGE.files[0]
            .contents
            .contains(" AS build\n")
    );
}

#[test]
fn writes_context() {
    let dir = crate::files::testing::test_dir();
    let target = dir.path().join("ctx");
    fs::create_dir_all(&target).unwrap();
    fs::write(target.join("stale"), "x").unwrap();
    BASE_IMAGE.write_context(&target).unwrap();
    assert!(target.join("Containerfile").is_file());
    let packed = ImageDefinition {
        program: Some(ContextProgram {
            name: "tool",
            bytes: || b"\x7fELF\x00\xff",
        }),
        ..BASE_IMAGE
    };
    let other = dir.path().join("packed");
    packed.write_context(&other).unwrap();
    assert_eq!(fs::read(other.join("tool")).unwrap(), b"\x7fELF\x00\xff");
    assert!(target.join("gitconfig").is_file());
    assert!(!target.join("stale").exists());

    GATEWAY_SOURCE_IMAGE.write_context(&target).unwrap();
    assert!(
        target
            .join("src")
            .join("gateway")
            .join("tests.rs")
            .is_file()
    );
    assert!(!target.join("gitconfig").exists());
}

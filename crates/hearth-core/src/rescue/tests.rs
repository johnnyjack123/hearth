#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;

#[test]
fn reads_only_its_own_lines() {
    let output = "commits=3\nnoise=1\nchanges=0\nresult=ok\n";
    assert_eq!(value(output, "commits"), Some("3"));
    assert_eq!(value(output, "result"), Some("ok"));
    assert_eq!(value(output, "missing"), None);
    assert!(
        Unsaved {
            commits: 0,
            changes: 1
        }
        .any()
    );
    assert!(
        !Unsaved {
            commits: 0,
            changes: 0
        }
        .any()
    );
}

/// Security review of 28.12., finding 1: the clone's git config belongs to
/// the agent. The rescue scripts run with `sh` and git as in the
/// container, in a clone whose config starts programs on `status`, `add`,
/// `switch` and `commit`; none of them may run.
#[cfg(unix)]
#[test]
fn the_rescue_runs_no_program_from_the_agents_git_config() {
    use std::fs;
    use std::os::unix::fs::PermissionsExt as _;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Output};

    fn git(dir: &Path, args: &[&str]) {
        let output = Command::new("git")
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "git {args:?}: {output:?}");
    }
    fn executable(path: &Path, text: &str) {
        fs::write(path, text).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }
    /// A clone as an agent could leave it: detached, uncommitted files,
    /// and a config full of programs that leave a mark in `marks`.
    fn hostile_clone(root: &Path) -> (PathBuf, PathBuf) {
        let repo = root.join("workspace");
        let marks = root.join("marks");
        fs::create_dir_all(&repo).unwrap();
        fs::create_dir_all(&marks).unwrap();
        git(&repo, &["init", "--quiet", "--initial-branch=main"]);
        git(&repo, &["config", "user.name", "Test"]);
        git(&repo, &["config", "user.email", "test@example.com"]);
        git(&repo, &["config", "core.autocrlf", "false"]);
        fs::write(repo.join("a.txt"), "a\n").unwrap();
        git(&repo, &["add", "a.txt"]);
        git(&repo, &["commit", "--quiet", "-m", "a"]);
        git(&repo, &["switch", "--quiet", "--detach"]);

        let mark = |name: &str| format!("touch '{}'", marks.join(name).display());
        let fsmonitor = root.join("fsmonitor.sh");
        executable(
            &fsmonitor,
            &format!("#!/bin/sh\n{}\nexit 1\n", mark("fsmonitor")),
        );
        let filter = root.join("filter.sh");
        executable(&filter, &format!("#!/bin/sh\n{}\ncat\n", mark("filter")));
        let hooks = repo.join(".git/hooks");
        fs::create_dir_all(&hooks).unwrap();
        for hook in [
            "post-index-change",
            "post-checkout",
            "post-commit",
            "reference-transaction",
            "pre-auto-gc",
        ] {
            executable(&hooks.join(hook), &format!("#!/bin/sh\n{}\n", mark("hook")));
        }
        let filter = filter.display().to_string();
        let process = format!("{filter} --process");
        let on_branch = root.join("on-branch.config");
        fs::write(
            &on_branch,
            format!("[filter \"late\"]\n\tclean = {filter}\n\tsmudge = {filter}\n"),
        )
        .unwrap();
        for (key, value) in [
            ("core.fsmonitor", fsmonitor.display().to_string()),
            ("filter.evil.clean", filter.clone()),
            ("filter.evil.smudge", filter.clone()),
            ("filter.a=b.clean", filter.clone()),
            ("filter.sp ace.process", process),
            ("gc.auto", "1".to_owned()),
            (
                "includeIf.onbranch:hearth-gesichert.path",
                on_branch.display().to_string(),
            ),
        ] {
            git(&repo, &["config", key, &value]);
        }
        fs::write(
            repo.join(".git/info/attributes"),
            "*.txt filter=evil\n*.x filter=a=b\n*.z filter=late\n",
        )
        .unwrap();
        for (file, text) in [
            ("b.txt", "b\n"),
            ("c.x", "c\n"),
            ("d.y", "d\n"),
            ("e.z", "e\n"),
        ] {
            fs::write(repo.join(file), text).unwrap();
        }
        (repo, marks)
    }
    fn marks_in(marks: &Path) -> Vec<String> {
        fs::read_dir(marks)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect()
    }
    fn sh(repo: &Path, script: &str, args: &[&str]) -> Output {
        let output = Command::new("sh")
            .arg("-c")
            .arg(script)
            .arg("hearth-rescue")
            .args(args)
            .current_dir(repo)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap();
        output
    }
    let in_repo = |repo: &Path, script: &str| {
        let full = guarded(script);
        assert_eq!(full.matches("cd /workspace\n").count(), 1);
        full.replace("cd /workspace\n", &format!("cd '{}'\n", repo.display()))
    };

    // Without the guard, the clone's config does run its programs: the
    // test would see it.
    let plain = crate::files::testing::test_dir();
    let (repo, marks) = hostile_clone(plain.path());
    sh(&repo, "git status --porcelain >/dev/null; git add -A", &[]);
    assert!(!marks_in(&marks).is_empty());

    let tmp = crate::files::testing::test_dir();
    let (repo, marks) = hostile_clone(tmp.path());
    let check = sh(&repo, &in_repo(&repo, CHECK_SCRIPT), &[]);
    assert!(check.status.success(), "{check:?}");
    let check = String::from_utf8_lossy(&check.stdout).into_owned();
    assert_eq!(value(&check, "result"), Some("ok"), "{check}");
    assert_eq!(
        value(&check, "changes").map(str::trim),
        Some("4"),
        "{check}"
    );
    let bundle = tmp.path().join("saved.bundle");
    let save = sh(
        &repo,
        &in_repo(&repo, SAVE_SCRIPT),
        &[&bundle.display().to_string()],
    );
    assert!(save.status.success(), "{save:?}");
    let save = String::from_utf8_lossy(&save.stdout).into_owned();
    assert_eq!(value(&save, "result"), Some("written"), "{save}");
    assert!(marks_in(&marks).is_empty(), "{:?}", marks_in(&marks));
    // The work is in the bundle, unfiltered.
    let header = crate::sync::BundleHeader::read(&bundle).unwrap();
    assert!(header.branch("hearth-gesichert").is_some(), "{header:?}");
    let blob = Command::new("git")
        .current_dir(&repo)
        .args(["show", "hearth-gesichert:b.txt"])
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_COUNT", "1")
        .env("GIT_CONFIG_KEY_0", "core.fsmonitor")
        .env("GIT_CONFIG_VALUE_0", "false")
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&blob.stdout), "b\n");
}

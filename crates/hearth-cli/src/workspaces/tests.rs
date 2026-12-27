#![allow(clippy::disallowed_methods, clippy::disallowed_types)] // fsguard: allow(tests set up folders around the guard)

use super::*;
use std::path::Path;
use std::process::Command;

fn git(repo: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(repo)
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
        .args(["-c", "core.autocrlf=false", "-c", "commit.gpgSign=false"])
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "git {args:?}: {output:?}");
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

#[test]
fn a_merge_in_the_terminal_reaches_the_chats_once() {
    let dir = tempfile::tempdir().unwrap();
    files::allow(dir.path(), files::ALL).unwrap();
    crate::files::allow_data_dir();
    let repo = dir.path().join("demo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "--quiet", "--initial-branch=main"]);
    std::fs::write(repo.join("a.txt"), "a\n").unwrap();
    git(&repo, &["add", "a.txt"]);
    git(&repo, &["commit", "--quiet", "-m", "a"]);
    // The agent's work, as the clone has it.
    git(&repo, &["switch", "--quiet", "-c", "agent/demo"]);
    std::fs::write(repo.join("b.txt"), "b\n").unwrap();
    git(&repo, &["add", "b.txt"]);
    git(&repo, &["commit", "--quiet", "-m", "b"]);
    let head = git(&repo, &["rev-parse", "HEAD"]);
    git(&repo, &["switch", "--quiet", "main"]);

    let config = ConfigDir::new(dir.path().join("home"));
    let project = config.create_project(&repo).unwrap();
    let workspaces = Workspaces::load(&config);
    let unsaved = |commits| Unsaved {
        commits,
        changes: 1,
    };
    workspaces.reported(&project.name, &head, unsaved(1));
    assert_eq!(workspaces.merged(&config), []);

    git(&repo, &["merge", "--quiet", "--ff-only", "agent/demo"]);
    // Also after a restart of the computer.
    let workspaces = Workspaces::load(&config);
    assert_eq!(
        workspaces.merged(&config),
        [DeviceMessage::Workspace {
            project: project.name.to_string(),
            commits: 0,
            changes: 1,
        }]
    );
    assert_eq!(workspaces.merged(&config), []);

    // Nothing for heads that are no commit of the folder, and a project
    // that is gone is forgotten.
    workspaces.reported(&project.name, "--all", unsaved(2));
    assert_eq!(workspaces.merged(&config), []);
    config.remove_project(&project.name).unwrap();
    assert_eq!(workspaces.merged(&config), []);
    assert!(workspaces.lock().is_empty());
}

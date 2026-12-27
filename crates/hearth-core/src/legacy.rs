//! What carries over from llm-harness, as hearth was called before 0.2.0:
//! the configuration folder and the device token. Everything else (the VM,
//! its volumes, the services) starts anew under the new names.

use std::io;
use std::path::Path;

use crate::files::{self, Kind};

/// The configuration folder in the home folder before 0.2.0.
pub const OLD_CONFIG_DIR: &str = ".harness";

/// The Credential Manager service of device tokens before 0.2.0.
pub const OLD_KEYRING_SERVICE: &str = "llm-harness";

/// The VM's name before 0.2.0; old configurations name it.
const OLD_MACHINE: &str = "harness";

/// Folders and files of the old configuration worth keeping: projects, own
/// apps and their files, own harness definitions and the server's app
/// templates. Logs, rescued bundles and requests stay behind.
const KEPT: &[&str] = &[
    "projects",
    "apps",
    "app-files",
    "harnesses",
    "server-apps.json",
];

/// Copies what matters of `~/.harness` into a new configuration folder that
/// has no `config.toml` yet. The old folder stays untouched, so the old
/// version keeps working until it is removed. The program registers the new
/// folder with the file guard before; the old one is readable only for the
/// copy.
///
/// # Errors
/// I/O errors while copying.
///
/// # Returns
/// Whether anything was copied.
pub fn adopt_old_config(old_root: &Path, new_root: &Path) -> io::Result<bool> {
    // The new folder may exist already (registered by the program), but
    // then without a configuration of its own.
    if files::is_file(&new_root.join("config.toml"))
        || files::probe(&old_root.join("config.toml")) != Some(Kind::File)
    {
        return Ok(false);
    }
    let guard = files::guard();
    let _old = files::readable(old_root)?;
    files::ensure_dir(new_root)?;
    let config = guard.read_to_string(old_root.join("config.toml"))?;
    guard.write(new_root.join("config.toml"), with_new_machine(&config))?;
    for name in KEPT {
        let from = old_root.join(name);
        match guard.metadata(&from).map(|meta| meta.kind) {
            Ok(Kind::Dir) => copy_dir(&from, &new_root.join(name))?,
            Ok(Kind::File) => guard.copy(&from, new_root.join(name))?,
            _ => {}
        }
    }
    Ok(true)
}

/// An old `config.toml` with the VM under its new name; everything else,
/// comments included, stays as it was.
fn with_new_machine(config: &str) -> String {
    config
        .lines()
        .map(|line| {
            let key = line.trim_start();
            if key.starts_with("machine") && key.contains(&format!("\"{OLD_MACHINE}\"")) {
                line.replace(
                    &format!("\"{OLD_MACHINE}\""),
                    &format!("\"{}\"", crate::podman::machine::DEFAULT_MACHINE),
                )
            } else {
                line.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
        + if config.ends_with('\n') { "\n" } else { "" }
}

fn copy_dir(from: &Path, to: &Path) -> io::Result<()> {
    let guard = files::guard();
    files::ensure_dir(to)?;
    for entry in guard.list_dir(from)? {
        // Links are not followed: the copy must not reach outside the folder.
        match entry.kind {
            Kind::Dir => copy_dir(&entry.path, &to.join(&entry.name))?,
            Kind::File => guard.copy(&entry.path, to.join(&entry.name))?,
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;

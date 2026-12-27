//! Reading the Podman machine JSON that `podman machine init` writes.
//!
//! The SSH port changes with every `init`, so it is always read from this file
//! and never stored anywhere else.

use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::files::{self, Kind};
use crate::lang::tr;
use crate::paths::home_dir;
use crate::provider::validate_resource_name;
use crate::{Error, Result, tr};

/// Name of the machine the harness manages.
pub const DEFAULT_MACHINE: &str = "hearth";

/// Connection facts of a Podman machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachineConfig {
    /// Machine name.
    pub name: String,
    /// Where the JSON was read from.
    pub path: PathBuf,
    /// SSH port forwarded to `127.0.0.1` on the host.
    pub ssh_port: u16,
    /// SSH user inside the VM, usually `core`.
    pub ssh_user: String,
    /// Private key podman generated for the machine.
    pub identity_path: PathBuf,
    /// UID of the SSH user inside the VM; locates the rootless socket.
    pub uid: u32,
    /// Whether the machine runs containers as root.
    pub rootful: bool,
    /// Host folders shared into the VM. Harness needs none: containers get
    /// their data through `podman cp`, and by default podman shares all of
    /// `C:\` and the user profile.
    pub mounts: Vec<MachineMount>,
    /// The VM's disk file (`.vhdx` under Hyper-V), if the JSON names it.
    pub disk: Option<PathBuf>,
}

/// A host folder shared into the VM.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachineMount {
    /// Folder on the host.
    pub source: PathBuf,
    /// Mount point inside the VM.
    pub target: String,
    /// Whether the VM sees it read-only.
    pub read_only: bool,
}

impl MachineConfig {
    /// Location of the JSON for a machine: on Windows the copy of the VM
    /// service (`hearth-vmd`) if it owns the machine, else the user's own
    /// `%USERPROFILE%\.config\containers\podman\machine\hyperv\<name>.json`;
    /// on macOS the `applehv` or `libkrun` folder of the same place.
    pub fn default_path(name: &str) -> Result<PathBuf> {
        validate_resource_name(tr("Machine-Name", "machine name"), name)?;
        // Podman's files lie outside hearth's folders; only looked at here,
        // read through a grant in `from_path`.
        let service = crate::vmd::machine_json(name);
        if files::probe(&service) == Some(Kind::File) {
            return Ok(service);
        }
        let machines = home_dir()?
            .join(".config")
            .join("containers")
            .join("podman")
            .join("machine");
        // macOS: Apple's hypervisor (podman 5's default) or libkrun.
        if cfg!(target_os = "macos") {
            let libkrun = machines.join("libkrun").join(format!("{name}.json"));
            if files::probe(&libkrun) == Some(Kind::File) {
                return Ok(libkrun);
            }
            return Ok(machines.join("applehv").join(format!("{name}.json")));
        }
        Ok(machines.join("hyperv").join(format!("{name}.json")))
    }

    /// Loads the JSON of the named Hyper-V machine.
    pub fn load(name: &str) -> Result<Self> {
        Self::from_path(&Self::default_path(name)?)
    }

    /// Loads a machine JSON from an explicit path.
    pub fn from_path(path: &Path) -> Result<Self> {
        if files::probe(path).is_none() {
            return Err(Error::MachineConfigMissing {
                path: path.to_owned(),
            });
        }
        let reading = |e| files::error(tr!("{} lesen", "reading {}", path.display()), e);
        // Podman's file: readable while it is read.
        let _grant = files::readable(path).map_err(reading)?;
        let text = files::guard().read_to_string(path).map_err(reading)?;
        Self::parse(&text, path)
    }

    fn parse(text: &str, path: &Path) -> Result<Self> {
        let raw: RawMachine =
            serde_json::from_str(text).map_err(|source| Error::MachineConfigInvalid {
                path: path.to_owned(),
                source,
            })?;
        Ok(MachineConfig {
            name: raw.name,
            path: path.to_owned(),
            ssh_port: raw.ssh.port,
            ssh_user: raw.ssh.remote_username,
            identity_path: raw.ssh.identity_path,
            uid: raw.host_user.uid,
            rootful: raw.host_user.rootful,
            mounts: raw
                .mounts
                .unwrap_or_default()
                .into_iter()
                .map(|m| MachineMount {
                    source: m.source,
                    target: m.target,
                    read_only: m.read_only,
                })
                .collect(),
            disk: raw.image_path.map(|image| image.path),
        })
    }

    /// The podman API socket inside the VM.
    pub fn socket_path(&self) -> String {
        if self.rootful {
            "/run/podman/podman.sock".to_owned()
        } else {
            format!("/run/user/{}/podman/podman.sock", self.uid)
        }
    }

    /// `ssh://` URL for `podman --url`.
    pub fn url(&self) -> String {
        format!(
            "ssh://{}@127.0.0.1:{}{}",
            self.ssh_user,
            self.ssh_port,
            self.socket_path()
        )
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RawMachine {
    name: String,
    #[serde(rename = "SSH")]
    ssh: RawSsh,
    #[serde(default)]
    host_user: RawHostUser,
    // `null` when the machine has no shares, so not just `#[serde(default)]`.
    #[serde(default)]
    mounts: Option<Vec<RawMount>>,
    #[serde(default)]
    image_path: Option<RawImagePath>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RawImagePath {
    path: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RawSsh {
    identity_path: PathBuf,
    port: u16,
    remote_username: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RawHostUser {
    #[serde(default)]
    rootful: bool,
    #[serde(rename = "UID", default = "default_uid")]
    uid: u32,
}

impl Default for RawHostUser {
    fn default() -> Self {
        RawHostUser {
            rootful: false,
            uid: default_uid(),
        }
    }
}

fn default_uid() -> u32 {
    1000
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct RawMount {
    source: PathBuf,
    target: String,
    #[serde(default)]
    read_only: bool,
}

#[cfg(test)]
mod tests;

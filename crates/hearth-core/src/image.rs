//! Images the harness builds itself. The build context is compiled into the
//! binary, so the CLI works without a checkout of this repository.

use std::fmt::Write as _;
use std::path::Path;

use crate::files::{self, TreeOptions, WriteOptions};
use crate::paths::local_data_dir;
use crate::provider::{ImageBuild, ImageInfo, Labels, Provider};
use crate::{Error, Result, tr};

/// Image label holding [`ImageDefinition::context_hash`], used to detect an
/// image built from an older Containerfile.
pub const CONTEXT_HASH_LABEL: &str = "io.hearth.context-hash";

/// A file of an image build context.
#[derive(Debug, Clone, Copy)]
pub struct ContextFile {
    /// Path inside the context directory, `/`-separated.
    pub name: &'static str,
    /// File contents.
    pub contents: &'static str,
}

/// A program of an image build context: bytes, not text.
#[derive(Debug, Clone, Copy)]
pub struct ContextProgram {
    /// Path inside the context directory.
    pub name: &'static str,
    /// The program. A function rather than the bytes: every use of a
    /// const holding them put another copy into hearth.exe (1.6 MB each,
    /// four of them before).
    pub bytes: fn() -> &'static [u8],
}

/// An image with an embedded build context.
#[derive(Debug, Clone, Copy)]
pub struct ImageDefinition {
    /// Short name, also the build directory name.
    pub name: &'static str,
    /// Tag the image is built as.
    pub tag: &'static str,
    /// Build context; must include a `Containerfile`.
    pub files: &'static [ContextFile],
    /// A program built elsewhere that the image only packs.
    pub program: Option<ContextProgram>,
}

/// The base image all instances run on (`images/base`).
pub const BASE_IMAGE: ImageDefinition = ImageDefinition {
    name: "base",
    tag: "localhost/hearth/base:latest",
    files: &[
        ContextFile {
            name: "Containerfile",
            contents: include_str!("../../../images/base/Containerfile"),
        },
        ContextFile {
            name: "gitconfig",
            contents: include_str!("../../../images/base/gitconfig"),
        },
        ContextFile {
            name: "profile.sh",
            contents: include_str!("../../../images/base/profile.sh"),
        },
    ],
    program: None,
};

/// Images only a build needs (`FROM … AS build`) and that are big enough to
/// matter; `hearth vmd clean` removes them, the next build downloads them
/// again. Only the gateway's Rust toolchain: the base image's sources (Node,
/// uv) stay, because every update of hearth rebuilds the base image and
/// would download them anew (decision of the user, 27.10.).
pub const BUILD_ONLY_IMAGES: &[&str] = &["docker.io/library/rust:"];

/// The gateway program the release workflow built for the VM (`build.rs`);
/// empty in every other build. Only here, once.
static GATEWAY_PROGRAM: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/hearth-gateway"));

fn gateway_program() -> &'static [u8] {
    GATEWAY_PROGRAM
}

/// Whether this hearth brings the gateway program along (`build.rs` says
/// so); else the VM compiles it, which needs the Rust image (859 MB) and
/// minutes.
pub const GATEWAY_PREBUILT: bool = option_env!("HEARTH_GATEWAY_EMBEDDED").is_some();

/// The egress gateway (`images/gateway`): packed from the program the
/// release brings along, else compiled in the VM.
pub const GATEWAY_IMAGE: ImageDefinition = if GATEWAY_PREBUILT {
    GATEWAY_PACKED_IMAGE
} else {
    GATEWAY_SOURCE_IMAGE
};

/// The gateway packed from [`GATEWAY_PROGRAM`]; the runtime is the same as
/// the last stage of [`GATEWAY_SOURCE_IMAGE`] (checked by a test).
const GATEWAY_PACKED_IMAGE: ImageDefinition = ImageDefinition {
    name: "gateway",
    tag: "localhost/hearth/gateway:latest",
    files: &[ContextFile {
        name: "Containerfile",
        contents: include_str!("../../../images/gateway/Containerfile.prebuilt"),
    }],
    program: Some(ContextProgram {
        name: "hearth-gateway",
        bytes: gateway_program,
    }),
};

/// The gateway compiled from the `hearth-gateway` crate inside the VM.
/// Every file in that crate's `src/` must be listed here (checked by a
/// test). The release workflow builds its program with the same stage.
///
/// The lock file is the gateway's own, pruned from the workspace lock
/// (`scripts/gateway-lock.sh`, checked by a test): with the whole workspace
/// lock, every unrelated dependency update would mark the image outdated.
pub const GATEWAY_SOURCE_IMAGE: ImageDefinition = ImageDefinition {
    name: "gateway",
    tag: "localhost/hearth/gateway:latest",
    files: &[
        ContextFile {
            name: "Containerfile",
            contents: include_str!("../../../images/gateway/Containerfile"),
        },
        ContextFile {
            name: "Cargo.lock",
            contents: include_str!("../../../images/gateway/Cargo.lock"),
        },
        ContextFile {
            name: "Cargo.toml",
            contents: include_str!("../../hearth-gateway/Cargo.toml"),
        },
        ContextFile {
            name: "src/address.rs",
            contents: include_str!("../../hearth-gateway/src/address.rs"),
        },
        ContextFile {
            name: "src/control.rs",
            contents: include_str!("../../hearth-gateway/src/control.rs"),
        },
        ContextFile {
            name: "src/gateway.rs",
            contents: include_str!("../../hearth-gateway/src/gateway.rs"),
        },
        ContextFile {
            name: "src/gateway/tests.rs",
            contents: include_str!("../../hearth-gateway/src/gateway/tests.rs"),
        },
        ContextFile {
            name: "src/http.rs",
            contents: include_str!("../../hearth-gateway/src/http.rs"),
        },
        ContextFile {
            name: "src/lib.rs",
            contents: include_str!("../../hearth-gateway/src/lib.rs"),
        },
        ContextFile {
            name: "src/llm.rs",
            contents: include_str!("../../hearth-gateway/src/llm.rs"),
        },
        ContextFile {
            name: "src/main.rs",
            contents: include_str!("../../hearth-gateway/src/main.rs"),
        },
        ContextFile {
            name: "src/pattern.rs",
            contents: include_str!("../../hearth-gateway/src/pattern.rs"),
        },
        ContextFile {
            name: "src/pem.rs",
            contents: include_str!("../../hearth-gateway/src/pem.rs"),
        },
        ContextFile {
            name: "src/policy.rs",
            contents: include_str!("../../hearth-gateway/src/policy.rs"),
        },
        ContextFile {
            name: "src/proxy.rs",
            contents: include_str!("../../hearth-gateway/src/proxy.rs"),
        },
        ContextFile {
            name: "src/upstream.rs",
            contents: include_str!("../../hearth-gateway/src/upstream.rs"),
        },
        ContextFile {
            name: "src/upstream/tls.rs",
            contents: include_str!("../../hearth-gateway/src/upstream/tls.rs"),
        },
        ContextFile {
            name: "src/upstream/tls/tests.rs",
            contents: include_str!("../../hearth-gateway/src/upstream/tls/tests.rs"),
        },
    ],
    program: None,
};

/// All images, in build order.
pub const IMAGES: &[ImageDefinition] = &[BASE_IMAGE, GATEWAY_IMAGE];

/// Whether an image exists and matches the embedded build context.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageStatus {
    /// Not built yet.
    Missing,
    /// Built from a different build context (or by hand).
    Outdated,
    /// Built from exactly the embedded build context.
    Current,
}

/// Stable fingerprint of some texts (FNV-1a, 64 bit, as 16 hex digits).
/// Only change detection, not a security measure.
pub(crate) fn fingerprint<'a>(parts: impl IntoIterator<Item = &'a str>) -> String {
    fingerprint_bytes(parts.into_iter().map(str::as_bytes))
}

/// [`fingerprint`] of bytes; for texts both give the same.
fn fingerprint_bytes<'a>(parts: impl IntoIterator<Item = &'a [u8]>) -> String {
    const OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0000_0100_0000_01b3;
    let mut hash = OFFSET;
    for part in parts {
        // NUL separators keep ("ab","c") and ("a","bc") apart.
        for &byte in part.iter().chain(&[0]) {
            hash ^= u64::from(byte);
            hash = hash.wrapping_mul(PRIME);
        }
    }
    let mut hex = String::with_capacity(16);
    let _ = write!(hex, "{hash:016x}");
    hex
}

/// Options for [`ImageDefinition::build`].
#[derive(Debug, Clone, Copy, Default)]
pub struct BuildOptions {
    /// Pull newer versions of the `FROM` images.
    pub pull: bool,
    /// Ignore the layer cache.
    pub no_cache: bool,
}

impl ImageDefinition {
    /// Stable fingerprint of the build context (FNV-1a, 64 bit). Not a
    /// security measure, only change detection. Images without a program
    /// keep the fingerprint they had before programs existed.
    pub fn context_hash(&self) -> String {
        fingerprint_bytes(
            self.files
                .iter()
                .flat_map(|file| [file.name.as_bytes(), file.contents.as_bytes()])
                .chain(
                    self.program
                        .iter()
                        .flat_map(|program| [program.name.as_bytes(), (program.bytes)()]),
                ),
        )
    }

    /// Whether the image only packs a program built elsewhere.
    pub fn prebuilt(&self) -> bool {
        self.program.is_some()
    }

    /// Writes the build context into `dir`, replacing whatever was there.
    pub fn write_context(&self, dir: &Path) -> Result<()> {
        let guard = files::guard();
        // Only the folder's contents: the folder itself may be a root.
        let empty = TreeOptions {
            contents_only: true,
            missing_ok: true,
            ..TreeOptions::default()
        };
        guard
            .delete_tree_with(dir, empty)
            .map_err(|e| files::error(tr!("{} leeren", "emptying {}", dir.display()), e))?;
        files::ensure_dir(dir)
            .map_err(|e| files::error(tr!("{} anlegen", "creating {}", dir.display()), e))?;
        let write = WriteOptions {
            create_parents: true,
            ..WriteOptions::default()
        };
        for file in self.files {
            let path = file
                .name
                .split('/')
                .fold(dir.to_path_buf(), |p, part| p.join(part));
            guard
                .write_with(&path, file.contents, write)
                .map_err(|e| files::error(tr!("{} schreiben", "writing {}", path.display()), e))?;
        }
        if let Some(program) = self.program {
            let path = dir.join(program.name);
            guard
                .write_with(&path, (program.bytes)(), write)
                .map_err(|e| files::error(tr!("{} schreiben", "writing {}", path.display()), e))?;
        }
        Ok(())
    }

    /// Compares the image in the VM with the embedded build context.
    pub fn status(&self, provider: &dyn Provider) -> Result<ImageStatus> {
        Ok(match provider.image_labels(self.tag)? {
            None => ImageStatus::Missing,
            Some(labels) if labels.get(CONTEXT_HASH_LABEL) == Some(&self.context_hash()) => {
                ImageStatus::Current
            }
            Some(_) => ImageStatus::Outdated,
        })
    }

    /// Builds the image in the VM. The context is written to
    /// `%LOCALAPPDATA%\hearth\build\<name>` and uploaded by podman.
    ///
    /// The version it replaces is removed afterwards if it is left without
    /// a name and no container uses it: every update of hearth rebuilds the
    /// images, and the old versions were what made the VM's disk grow. An
    /// old version someone gave another name (to switch back to it) stays.
    pub fn build(&self, provider: &dyn Provider, options: BuildOptions) -> Result<()> {
        let context = local_data_dir()?.join("build").join(self.name);
        self.write_context(&context)?;
        let labels: Labels = [(CONTEXT_HASH_LABEL.to_owned(), self.context_hash())].into();
        let previous = self.current(provider)?;
        provider.build_image(&ImageBuild {
            tag: self.tag.to_owned(),
            context,
            labels,
            pull: options.pull,
            no_cache: options.no_cache,
            ..ImageBuild::default()
        })?;
        if let Some(previous) = previous {
            let left = provider
                .images()?
                .into_iter()
                .find(|image| image.id == previous.id);
            if let Some(left) = left
                && left.tags.is_empty()
                && left.containers == 0
            {
                // Failing is harmless: `hearth vmd clean` gets it later.
                let _ = provider.remove_image(&left.id);
            }
        }
        Ok(())
    }

    fn current(&self, provider: &dyn Provider) -> Result<Option<ImageInfo>> {
        let tag = self.tag;
        Ok(provider
            .images()?
            .into_iter()
            .find(|image| image.tags.iter().any(|t| t == tag)))
    }
}

#[cfg(test)]
mod tests;

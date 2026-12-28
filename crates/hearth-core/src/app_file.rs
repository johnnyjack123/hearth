//! Program files from this computer for the app catalog (step 3b): a Linux
//! program, an AppImage, a Debian package or an archive with programs.
//!
//! Only the user decides on this computer which file goes into the VM: the
//! browser can ask, but `hearth app approve` (or the tray icon) makes the
//! copy. Agents of every project that switches the app on can read the
//! file, so [`inspect`] already refuses whatever is not a program, such as
//! an SSH key or a document, before anyone is asked.

use std::io::Read as _;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::config::{AppConfig, ConfigDir, valid_file_name};
use crate::files::{self, Kind, OpenMode, TreeOptions};
use crate::lang::tr;
use crate::{Error, Result, tr};

/// Largest file taken; an AppImage of a big program has a few hundred MB.
pub const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// What a program file is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileKind {
    /// A Linux program (ELF) for the VM's architecture.
    Program,
    /// An AppImage; it is unpacked when installing, the VM has no FUSE.
    AppImage,
    /// A Debian package; its dependencies come from the archive.
    Deb,
    /// A tar archive, gzip or xz compressed.
    Tar,
    /// A zip archive.
    Zip,
}

impl FileKind {
    /// For people, e.g. in the question before approving; in the language
    /// of this computer, which the tray and the browser show as it is.
    pub fn label(self) -> String {
        let arch = vm_architecture();
        match self {
            FileKind::Program => tr!("Linux-Programm ({arch})", "Linux program ({arch})"),
            FileKind::AppImage => format!("AppImage ({arch})"),
            FileKind::Deb => tr("Debian-Paket", "Debian package").to_owned(),
            FileKind::Tar => tr("Archiv (tar)", "Archive (tar)").to_owned(),
            FileKind::Zip => tr("Archiv (zip)", "Archive (zip)").to_owned(),
        }
    }
}

/// A file that may become an app.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileInfo {
    /// What it is.
    pub kind: FileKind,
    /// Its size in bytes.
    pub size: u64,
}

/// The VM's architecture: Hyper-V runs it on the host's own.
fn vm_architecture() -> &'static str {
    std::env::consts::ARCH
}

/// ELF machine numbers of the architectures hearth runs on.
fn elf_machine(machine: u16) -> Option<&'static str> {
    match machine {
        0x3e => Some("x86_64"),
        0xb7 => Some("aarch64"),
        _ => None,
    }
}

/// Whether `path` is a full path on a drive of this computer (`C:\…` on a
/// fixed or removable disk), checked without touching the file. A path the
/// browser names must never make Windows reach out: `\\host\share\x` and
/// `\\host@SSL@443\x` would sign in to that host as the user and hand over
/// the NTLM hash, and a mapped network drive does the same (client review of
/// 10.11., finding 4).
pub fn on_local_drive(path: &Path) -> bool {
    drive_letter(path).is_some_and(local_drive)
}

/// Whether `path` has the form `C:\…`, without asking Windows about the
/// drive: a request from the browser must not learn which drives exist
/// (review of 1.12., finding 47). [`on_local_drive`] follows on approval.
pub fn disk_path(path: &Path) -> bool {
    drive_letter(path).is_some()
}

fn drive_letter(path: &Path) -> Option<u8> {
    use std::path::{Component, Prefix};
    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return None;
    };
    let Prefix::Disk(letter) = prefix.kind() else {
        return None;
    };
    (components.next() == Some(Component::RootDir)).then_some(letter)
}

#[cfg(windows)]
fn local_drive(letter: u8) -> bool {
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    // DRIVE_REMOVABLE and DRIVE_FIXED; network drives, CD drives and RAM
    // disks have other values.
    const REMOVABLE: u32 = 2;
    const FIXED: u32 = 3;
    let root: Vec<u16> = format!("{}:\\", char::from(letter))
        .encode_utf16()
        .chain(Some(0))
        .collect();
    // SAFETY: `root` is a NUL-terminated wide string that lives for the call.
    let kind = unsafe { GetDriveTypeW(root.as_ptr()) };
    matches!(kind, REMOVABLE | FIXED)
}

#[cfg(not(windows))]
fn local_drive(_letter: u8) -> bool {
    false
}

/// Reads what `path` is from its first bytes. Fails with a message for
/// people for anything that is not a Linux program file for the VM.
pub fn inspect(path: &Path) -> std::result::Result<FileInfo, String> {
    let guard_error = |e: fsguard::Error| unreadable(path, &std::io::Error::from(e));
    // The user named this file: readable while it is checked, and only it.
    let _grant = files::readable(path).map_err(guard_error)?;
    let metadata = files::guard().metadata(path).map_err(guard_error)?;
    if metadata.kind != Kind::File {
        return Err(tr!(
            "{} ist keine Datei",
            "{} is not a file",
            path.display()
        ));
    }
    let size = metadata.size;
    if size > MAX_FILE_BYTES {
        return Err(tr!(
            "{} ist zu groß ({} MB, höchstens {} MB)",
            "{} is too large ({} MB, at most {} MB)",
            path.display(),
            size / 1024 / 1024,
            MAX_FILE_BYTES / 1024 / 1024
        ));
    }
    let mut head = [0u8; 64];
    let mut file = files::guard()
        .open(path, OpenMode::Read)
        .map_err(guard_error)?;
    let read = file.read(&mut head).map_err(|e| unreadable(path, &e))?;
    let kind = kind_of(&head[..read])?;
    archive_named_as_such(path, kind)?;
    Ok(FileInfo { kind, size })
}

/// Archives must say so in their name: a `.docx`, `.xlsx`, `.odt` or
/// `.epub` is a zip, a `backup.sql.gz` a gzip stream, and one "Yes" to a
/// browser's request would hand such a document to every agent (client
/// review of 10.11., finding 5). Office and OpenDocument files renamed to
/// `.zip` still give themselves away by their first entry.
fn archive_named_as_such(path: &Path, kind: FileKind) -> std::result::Result<(), String> {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let named = match kind {
        FileKind::Zip => name.ends_with(".zip"),
        FileKind::Tar => [".tar.gz", ".tgz", ".tar.xz", ".txz"]
            .iter()
            .any(|suffix| name.ends_with(suffix)),
        FileKind::Program | FileKind::AppImage | FileKind::Deb => true,
    };
    if !named {
        return Err(tr(
            "Archive brauchen ihre Endung (.zip, .tar.gz, .tgz, .tar.xz, .txz); Dokumente und \
             einzelne komprimierte Dateien nimmt hearth nicht",
            "Archives need their extension (.zip, .tar.gz, .tgz, .tar.xz, .txz); hearth takes \
             no documents or single compressed files",
        )
        .to_owned());
    }
    Ok(())
}

/// Whether a zip's first entry marks it as a document: OpenDocument and
/// EPUB start with `mimetype`, Office files usually with
/// `[Content_Types].xml`.
fn zip_is_document(head: &[u8]) -> bool {
    let Some(length) = head.get(26..28) else {
        return false;
    };
    let length = usize::from(u16::from_le_bytes([length[0], length[1]]));
    let first = head
        .get(30..30 + length)
        .unwrap_or(&head[30.min(head.len())..]);
    first.starts_with(b"mimetype") || first.starts_with(b"[Content_Types].xml")
}

fn unreadable(path: &Path, error: &std::io::Error) -> String {
    tr!(
        "{} nicht lesbar: {error}",
        "{} cannot be read: {error}",
        path.display()
    )
}

fn kind_of(head: &[u8]) -> std::result::Result<FileKind, String> {
    if head.starts_with(b"\x7fELF") {
        // 64 bit, little endian: what both architectures use.
        if head.len() < 20 || head[4] != 2 || head[5] != 1 {
            return Err(tr(
                "ELF-Datei, aber kein 64-Bit-Programm",
                "ELF file, but not a 64-bit program",
            )
            .to_owned());
        }
        let machine = u16::from_le_bytes([head[18], head[19]]);
        let built_for =
            elf_machine(machine).unwrap_or(tr("eine andere Architektur", "another architecture"));
        if built_for != vm_architecture() {
            return Err(tr!(
                "Das Programm ist für {built_for} gebaut, die VM läuft auf {}",
                "The program is built for {built_for}, the VM runs on {}",
                vm_architecture()
            ));
        }
        // AppImages carry "AI" and their type in the ELF padding.
        return Ok(if &head[8..10] == b"AI" {
            FileKind::AppImage
        } else {
            FileKind::Program
        });
    }
    if head.starts_with(b"!<arch>\ndebian-binary") {
        return Ok(FileKind::Deb);
    }
    if head.starts_with(&[0x1f, 0x8b]) || head.starts_with(&[0xfd, b'7', b'z', b'X', b'Z', 0]) {
        return Ok(FileKind::Tar);
    }
    if head.starts_with(b"PK\x03\x04") {
        if zip_is_document(head) {
            return Err(tr(
                "Ein Dokument (Office, OpenDocument, EPUB), keine Programmdatei",
                "A document (Office, OpenDocument, EPUB), not a program file",
            )
            .to_owned());
        }
        return Ok(FileKind::Zip);
    }
    Err(tr(
        "Keine Linux-Programmdatei: erwartet wird ein Programm (ELF), eine AppImage, ein \
         .deb oder ein Archiv (.tar.gz, .tar.xz, .zip)",
        "Not a Linux program file: expected a program (ELF), an AppImage, a .deb or an \
         archive (.tar.gz, .tar.xz, .zip)",
    )
    .to_owned())
}

/// The file name the copy gets: the original's, with everything but plain
/// characters replaced. A Debian package keeps its `.deb`, which apt needs.
pub fn copy_name(path: &Path, kind: FileKind) -> String {
    let original = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut name: String = original
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    name = name
        .trim_start_matches(['.', '-'])
        .chars()
        .take(90)
        .collect();
    if name.is_empty() {
        name = "datei".to_owned();
    }
    if kind == FileKind::Deb && !name.ends_with(".deb") {
        name.push_str(".deb");
    }
    debug_assert!(valid_file_name(&name));
    name
}

/// The install script for a file of `kind`; programs and AppImages become
/// the command `command`.
fn install_script(kind: FileKind, command: &str, approved: u64, size: u64) -> String {
    // Changes with every approval, so a new file installs anew.
    let mut script = format!("# Freigegeben am Rechner: {approved}, {size} Bytes\n");
    script.push_str(&match kind {
        FileKind::Program => {
            format!("hearth_program '{command}'\nharness_file_version \"$PREFIX/bin/{command}\"\n")
        }
        FileKind::AppImage => {
            format!("hearth_appimage '{command}'\nharness_file_version \"$PREFIX/bin/{command}\"\n")
        }
        FileKind::Deb => "hearth_apt \"$HEARTH_FILE\"\n\
             hearth_wrap usr/bin usr/sbin usr/games bin sbin\n\
             hearth_version \"$(dpkg-deb --show --showformat='${Version}' \"$HEARTH_FILE\")\"\n"
            .to_owned(),
        FileKind::Tar => "hearth_unpack tar\nharness_file_version\n".to_owned(),
        FileKind::Zip => "hearth_unpack zip\nharness_file_version\n".to_owned(),
    });
    script
}

/// Writes the app `name` for the program file at `path`: a copy into
/// `app-files/<name>/` and the recipe `apps/<name>.toml`. An earlier file
/// app of that name is replaced; a recipe without `[file]` is not, nor a
/// catalog app. Returns the new recipe.
pub fn add(config: &ConfigDir, name: &str, title: &str, path: &Path) -> Result<AppConfig> {
    let invalid = |message: String| Error::ConfigInvalid {
        path: path.to_owned(),
        message,
    };
    let info = inspect(path).map_err(Error::Unsupported)?;
    match config.app(name) {
        Ok(existing) if existing.file.is_none() => {
            return Err(Error::Unsupported(tr!(
                "{name} gibt es schon ({}); bitte einen anderen Namen wählen",
                "{name} exists already ({}); please choose another name",
                existing.title
            )));
        }
        Ok(_) | Err(Error::AppUnknown(_)) => {}
        Err(error) => return Err(error),
    }
    let title = title.trim();
    let file_name = copy_name(path, info.kind);
    let approved = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let hosts = if info.kind == FileKind::Deb {
        "[\"deb.debian.org\"]"
    } else {
        "[]"
    };
    let source = path.display().to_string();
    let recipe = format!(
        "# Programm aus einer Datei dieses Rechners, freigegeben mit hearth app approve/add.\n\
         # Original: {source}\n\
         # Installiert wird die Kopie in app-files/{plain}/; ändern heißt neu freigeben.\n\
         name = {name}\n\
         title = {title}\n\
         description = {description}\n\
         hosts = {hosts}\n\
         path = [\"bin\"]\n\
         install = '''\n{install}'''\n\
         \n\
         [file]\n\
         name = {file}\n",
        source = source.replace(['\n', '\r'], " "),
        plain = name,
        name = quoted(name),
        title = quoted(title),
        description = quoted(&tr!(
            "Datei vom Rechner: {}",
            "File from this computer: {}",
            info.kind.label()
        )),
        install = install_script(info.kind, name, approved, info.size),
        file = quoted(&file_name),
    );
    // Checked before anything is written: an invalid title or name never
    // leaves half an app behind.
    let mut app: AppConfig = toml::from_str(&recipe).map_err(|e| invalid(e.to_string()))?;
    crate::config::check_app(&app).map_err(invalid)?;

    let dir = config.app_files_dir().join(name);
    let partial = config.app_files_dir().join(format!("{name}.partial"));
    let guard = files::guard();
    delete_copy(&partial);
    files::ensure_dir(&partial)
        .map_err(|e| files::error(tr!("{} anlegen", "Creating {}", partial.display()), e))?;
    // The user named the original: readable only for the copy.
    let source = files::readable(path)
        .map_err(|e| files::error(tr!("{} lesen", "Reading {}", path.display()), e))?;
    guard
        .copy(path, partial.join(&file_name))
        .map_err(|e| files::error(tr!("{} kopieren", "Copying {}", path.display()), e))?;
    drop(source);
    // The copy must still be what was checked; whatever wrote the original
    // in between does not get through.
    if inspect(&partial.join(&file_name)).map(|copied| copied.kind) != Ok(info.kind) {
        delete_copy(&partial);
        return Err(invalid(
            tr(
                "Die Datei hat sich beim Kopieren geändert",
                "The file changed while it was being copied",
            )
            .to_owned(),
        ));
    }
    delete_copy(&dir);
    guard
        .rename(&partial, &dir)
        .map_err(|e| files::error(tr!("{} anlegen", "Creating {}", dir.display()), e))?;
    let apps = config.apps_dir();
    files::ensure_dir(&apps)
        .map_err(|e| files::error(tr!("{} anlegen", "Creating {}", apps.display()), e))?;
    let file = apps.join(format!("{name}.toml"));
    guard
        .write(&file, &recipe)
        .map_err(|e| files::error(tr!("{} schreiben", "Writing {}", file.display()), e))?;
    if let Some(program) = &mut app.file {
        program.host = dir.join(&program.name);
    }
    app.source = crate::config::AppSource::Local;
    Ok(app)
}

/// Deletes a file app: its recipe and its copy. Other recipes stay.
pub fn forget(config: &ConfigDir, name: &str) -> Result<()> {
    let app = config.app(name)?;
    if app.file.is_none() {
        return Err(Error::Unsupported(tr!(
            "{name} ist kein Programm aus einer Datei; Katalog-Apps schaltet man aus, \
             eigene Rezepte löscht man selbst in {}",
            "{name} is not a program from a file; switch catalog apps off instead, and \
             delete your own recipes yourself in {}",
            config.apps_dir().display()
        )));
    }
    let file = config.apps_dir().join(format!("{name}.toml"));
    files::guard()
        .delete_file(&file)
        .map_err(|e| files::error(tr!("{} löschen", "Deleting {}", file.display()), e))?;
    delete_copy(&config.app_files_dir().join(name));
    Ok(())
}

/// Deletes an app's copy with what is in it: one program file of up to
/// [`MAX_FILE_BYTES`], more than the guard deletes in one go by default.
fn delete_copy(dir: &Path) {
    let options = TreeOptions {
        max_bytes: Some(2 * MAX_FILE_BYTES),
        missing_ok: true,
        ..TreeOptions::default()
    };
    let _ = files::guard().delete_tree_with(dir, options);
}

/// The name a file suggests for its app, without extension and version:
/// `rg`, `tool` for `tool-1.2.tar.gz`, `fd` for `fd_10.2.0_arm64.deb`.
pub fn suggested_name(path: &Path) -> String {
    let file = path
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let mut stem = file.as_str();
    for suffix in [
        ".tar.gz",
        ".tgz",
        ".tar.xz",
        ".txz",
        ".zip",
        ".deb",
        ".appimage",
    ] {
        if let Some(rest) = stem.strip_suffix(suffix) {
            stem = rest;
            break;
        }
    }
    // Debian packages: name_version_arch; others: name-1.2.3 or name-v1.2.
    stem = stem.split('_').next().unwrap_or(stem);
    let parts: Vec<&str> = stem.split(['-', '.']).collect();
    let keep = parts
        .iter()
        .position(|part| {
            part.starts_with(|c: char| c.is_ascii_digit())
                || (part.starts_with('v') && part[1..].starts_with(|c: char| c.is_ascii_digit()))
        })
        .filter(|&at| at > 0)
        .unwrap_or(parts.len());
    let mut name = String::new();
    for c in parts[..keep].join("-").chars() {
        if c.is_ascii_alphanumeric() {
            name.push(c);
        } else if !name.is_empty() && !name.ends_with('-') {
            name.push('-');
        }
    }
    name.truncate(30);
    let name = name.trim_matches('-').to_owned();
    if name.is_empty() {
        "programm".to_owned()
    } else {
        name
    }
}

/// A TOML basic string.
fn quoted(text: &str) -> String {
    toml::Value::String(text.to_owned()).to_string()
}

#[cfg(test)]
mod tests;

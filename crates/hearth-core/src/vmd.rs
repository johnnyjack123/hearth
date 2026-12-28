//! The VM service `hearth-vmd` (docs/spikes/phase-0.md §12.3): under
//! Hyper-V every `podman machine` command needs admin rights, so a Windows
//! service starts and stops the machine for the one user it was installed
//! for, who talks to it over a named pipe.
//!
//! The service runs podman as SYSTEM with an environment of its own below
//! [`service_dir`], which only administrators can write. podman must not
//! read anything a user process can change there: `containers.conf` alone
//! can name the helper programs podman starts, which would run as SYSTEM.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::lang::tr;
use crate::{Error, Result, tr};

/// Name of the Windows service.
pub const SERVICE_NAME: &str = "hearth-vmd";

/// The service's pipe; its DACL admits SYSTEM, administrators and the user
/// the service was installed for.
pub const PIPE_NAME: &str = r"\\.\pipe\hearth-vmd";

/// A request to the service, one JSON object per line.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum Request {
    /// State of the machine.
    Status,
    /// Start the machine unless it answers SSH already.
    Start,
    /// Stop the machine.
    Stop,
    /// Stop and start, e.g. when SSH stopped answering.
    Restart,
    /// Give the space of deleted files back to Windows: shrink the disk file
    /// while the machine is off, then start it again if it ran. The caller
    /// trims inside the VM first (`PodmanProvider::trim`); services before
    /// 0.1.5 tried that themselves and failed.
    Compact,
    /// Stop the idle machine, then shrink its disk file if it has grown
    /// since the last time. The caller trims first, as for `Compact`.
    /// Services before 0.1.5 answer [`UNKNOWN_REQUEST`].
    #[serde(rename = "stop-idle")]
    StopIdle,
}

/// The service's message for a line it cannot read, e.g. a request newer
/// than the service. Always German: the CLI recognizes services before
/// 0.1.5 by exactly this text.
pub const UNKNOWN_REQUEST: &str = "unverständliche Anfrage";

/// State of the machine as the service sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VmState {
    /// Running and answering SSH.
    Running,
    /// Running, but SSH does not answer (e.g. after standby).
    Unresponsive,
    /// Not running.
    Stopped,
    /// Unknown, e.g. the machine does not exist.
    Unknown,
}

/// The service's answer to a [`Request`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Response {
    /// Whether the request succeeded.
    pub ok: bool,
    /// State after the request.
    pub state: VmState,
    /// What happened, or why it failed (in the service's language, shown to
    /// the user).
    #[serde(default)]
    pub message: String,
}

/// `%ProgramData%\hearth\vmd`: configuration, log and podman's
/// environment of the service; writable for administrators only.
pub fn service_dir() -> PathBuf {
    // ProgramData of the system drive rather than %ProgramData%: the service
    // hands podman a ProgramData of its own, and service, installer and CLI
    // must agree on the location. The drive comes from Windows, not from
    // %SystemDrive%, which the user can set for the installer's elevated half.
    system_drive()
        .join("ProgramData")
        .join("hearth")
        .join("vmd")
}

// Windows' own folders for code that runs elevated or as SYSTEM. They come
// from Windows, never from the environment: an elevated process started
// with "runas" inherits the user's environment, and any program of the user
// can set variables there (`HKCU\Environment`), `SystemRoot` and
// `ProgramFiles` included (security review 28.12., finding 10).

/// `C:\Windows\System32` as Windows reports it, for programs an elevated
/// step runs (sc, icacls, PowerShell, DISM).
pub fn system32() -> PathBuf {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;
        // SAFETY: the buffer holds as many characters as passed.
        if let Some(dir) = windows_folder(|buffer, len| unsafe { GetSystemDirectoryW(buffer, len) })
        {
            return dir;
        }
    }
    PathBuf::from(r"C:\Windows\System32")
}

/// `C:\Program Files` as Windows knows it (its known folder), which only
/// administrators can change below.
pub fn program_files() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(dir) = known_program_files() {
            return dir;
        }
    }
    PathBuf::from(r"C:\Program Files")
}

/// The root of the drive Windows runs from (`C:\`), taken from the Windows
/// folder.
fn system_drive() -> PathBuf {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};

        use windows_sys::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
        // SAFETY: the buffer holds as many characters as passed.
        let windows =
            windows_folder(|buffer, len| unsafe { GetSystemWindowsDirectoryW(buffer, len) });
        if let Some(windows) = windows {
            let mut parts = windows.components();
            if let (Some(Component::Prefix(prefix)), Some(Component::RootDir)) =
                (parts.next(), parts.next())
                && matches!(prefix.kind(), Prefix::Disk(_))
            {
                return PathBuf::from(format!("{}\\", prefix.as_os_str().to_string_lossy()));
            }
        }
    }
    PathBuf::from("C:\\")
}

/// A folder from a function of the `GetSystemDirectoryW` kind: it writes
/// the path into the buffer and returns its length, or the length it needs
/// (NUL included) when the buffer is too short, or 0 on failure.
#[cfg(windows)]
fn windows_folder(get: impl Fn(*mut u16, u32) -> u32) -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt as _;

    let mut buffer = vec![0u16; 260];
    for _ in 0..2 {
        let len = get(buffer.as_mut_ptr(), buffer.len() as u32) as usize;
        if len == 0 {
            return None;
        }
        if len < buffer.len() {
            return Some(PathBuf::from(std::ffi::OsString::from_wide(&buffer[..len])));
        }
        buffer.resize(len, 0);
    }
    None
}

/// The known folder Program Files: fixed by Windows, not redirectable and
/// not read from the environment.
#[cfg(windows)]
fn known_program_files() -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt as _;

    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::{FOLDERID_ProgramFiles, SHGetKnownFolderPath};

    let mut path: windows_sys::core::PWSTR = std::ptr::null_mut();
    // SAFETY: a known folder's id, no token (this process's) and a valid
    // out pointer.
    let status =
        unsafe { SHGetKnownFolderPath(&FOLDERID_ProgramFiles, 0, std::ptr::null_mut(), &mut path) };
    let found = (status >= 0 && !path.is_null()).then(|| {
        // SAFETY: a NUL-terminated string from SHGetKnownFolderPath.
        let len = (0..).take_while(|&i| unsafe { *path.add(i) } != 0).count();
        let wide = unsafe { std::slice::from_raw_parts(path, len) };
        PathBuf::from(std::ffi::OsString::from_wide(wide))
    });
    // SAFETY: allocated by SHGetKnownFolderPath (null is fine to free).
    unsafe { CoTaskMemFree(path.cast_const().cast()) };
    found
}

/// HOME and USERPROFILE of podman inside the service.
pub fn podman_home() -> PathBuf {
    service_dir().join("home")
}

/// Machine JSON of a machine the service owns.
pub fn machine_json(name: &str) -> PathBuf {
    podman_home()
        .join(".config")
        .join("containers")
        .join("podman")
        .join("machine")
        .join("hyperv")
        .join(format!("{name}.json"))
}

/// How long [`ssh_answers`] waits for the server's greeting.
pub const SSH_BANNER_TIMEOUT: Duration = Duration::from_secs(5);

/// Whether an SSH server answers on `127.0.0.1:port`. A TCP connection is
/// not enough: gvproxy accepts connections even when the VM's sshd does not
/// answer, as after standby on 14.10.2026.
pub fn ssh_answers(port: u16, timeout: Duration) -> bool {
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, timeout) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let mut greeting = [0u8; 4];
    stream.read_exact(&mut greeting).is_ok() && &greeting == b"SSH-"
}

/// Sends one request to the service and waits for its answer, which for a
/// start can take minutes.
pub fn request(request: Request) -> Result<Response> {
    let mut pipe = open_pipe()?;
    let mut line = serde_json::to_string(&request)
        .map_err(|e| Error::Vmd(tr!("Anfrage kodieren: {e}", "encoding the request: {e}")))?;
    line.push('\n');
    pipe.write_all(line.as_bytes())
        .and_then(|()| pipe.flush())
        .map_err(|e| Error::Vmd(tr!("Anfrage senden: {e}", "sending the request: {e}")))?;
    let mut answer = String::new();
    BufReader::new(pipe)
        .take(64 * 1024)
        .read_line(&mut answer)
        .map_err(|e| Error::Vmd(tr!("Antwort lesen: {e}", "reading the answer: {e}")))?;
    serde_json::from_str(answer.trim()).map_err(|e| {
        Error::Vmd(tr!(
            "unverständliche Antwort ({e}): {}",
            "answer not understood ({e}): {}",
            answer.trim()
        ))
    })
}

/// Whether the service is installed and listening.
pub fn available() -> bool {
    open_pipe().is_ok()
}

/// Opens the service's named pipe, which is no file: the guard knows only
/// files and folders.
#[allow(clippy::disallowed_types, clippy::disallowed_methods)] // fsguard: allow(opens the VM service's named pipe, not a file)
fn open_pipe() -> Result<std::fs::File> {
    // All instances can be busy for a moment while the service accepts
    // another client.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match std::fs::OpenOptions::new() // fsguard: allow(opens the VM service's named pipe, not a file)
            .read(true)
            .write(true)
            .open(PIPE_NAME)
        {
            Ok(pipe) => return Ok(pipe),
            // ERROR_PIPE_BUSY
            Err(e) if e.raw_os_error() == Some(231) && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(100));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err(Error::Vmd(
                    tr(
                        "nicht installiert (einmalig: hearth vmd install)",
                        "not installed (once: hearth vmd install)",
                    )
                    .to_owned(),
                ));
            }
            Err(e) => {
                return Err(Error::Vmd(tr!(
                    "keine Verbindung: {e}",
                    "no connection: {e}"
                )));
            }
        }
    }
}

/// `S-1-5-21-<a>-<b>-<c>-<rid>`: a local or domain account. Anything else is
/// refused, so the value cannot inject entries into the pipe's SDDL.
pub fn is_user_sid(sid: &str) -> bool {
    let Some(rest) = sid.strip_prefix("S-1-5-21-") else {
        return false;
    };
    let parts: Vec<&str> = rest.split('-').collect();
    parts.len() == 4
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 10 && p.chars().all(|c| c.is_ascii_digit()))
}

/// Whether `path` is absolute and inside Program Files ([`program_files`],
/// never `%ProgramFiles%`), compared without regard to case.
pub fn below_program_files(path: &Path) -> bool {
    is_below(path, &program_files())
}

/// Whether `path` lies inside `folder`, compared as text without regard to
/// case; a `..` anywhere fails.
fn is_below(path: &Path, folder: &Path) -> bool {
    let text = path.to_string_lossy().to_lowercase().replace('/', "\\");
    let folder = folder.to_string_lossy().to_lowercase().replace('/', "\\");
    let root = format!("{}\\", folder.trim_end_matches('\\'));
    text.starts_with(&root) && !text.split('\\').any(|part| part == "..")
}

/// SID of the user running this process, e.g. `S-1-5-21-…-1001`.
#[cfg(windows)]
pub fn current_user_sid() -> Result<String> {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, LocalFree};
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::{GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let failed = |what: &str| Error::Vmd(format!("{what}: {}", std::io::Error::last_os_error()));
    let mut token: HANDLE = std::ptr::null_mut();
    // SAFETY: pseudo handle of this process and a valid out pointer.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(failed(tr(
            "Prozess-Token öffnen",
            "opening the process token",
        )));
    }
    let mut buffer = vec![0u64; 64];
    let mut needed = 0u32;
    // SAFETY: the buffer is 512 bytes, u64-aligned, enough for TOKEN_USER.
    let ok = unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            buffer.as_mut_ptr().cast(),
            (buffer.len() * 8) as u32,
            &mut needed,
        )
    };
    // SAFETY: opened above.
    unsafe { CloseHandle(token) };
    if ok == 0 {
        return Err(failed(tr(
            "Nutzer des Tokens lesen",
            "reading the token's user",
        )));
    }
    // SAFETY: GetTokenInformation filled a TOKEN_USER at the buffer's start.
    let sid = unsafe { (*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid };
    let mut text: windows_sys::core::PWSTR = std::ptr::null_mut();
    // SAFETY: valid SID; the string is allocated by Windows.
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return Err(failed(tr("SID umwandeln", "converting the SID")));
    }
    // SAFETY: NUL-terminated string from ConvertSidToStringSidW.
    let len = (0..).take_while(|&i| unsafe { *text.add(i) } != 0).count();
    let result = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, len) });
    // SAFETY: allocated with LocalAlloc by the conversion.
    unsafe { LocalFree(text.cast()) };
    Ok(result)
}

/// The VM service exists on Windows only: Hyper-V needs administrator
/// rights for every machine command, Podman on macOS and Linux does not.
#[cfg(not(windows))]
pub fn current_user_sid() -> Result<String> {
    Err(Error::Vmd(
        tr("gibt es nur unter Windows", "exists on Windows only").to_owned(),
    ))
}

/// SID of the owner of a file or folder, e.g. `S-1-5-32-544`.
#[cfg(windows)]
pub fn owner_sid(path: &std::path::Path) -> Result<String> {
    use std::os::windows::ffi::OsStrExt as _;

    use windows_sys::Win32::Foundation::{ERROR_SUCCESS, LocalFree};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, GetNamedSecurityInfoW, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID};

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut owner: PSID = std::ptr::null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    // SAFETY: NUL-terminated path and valid out pointers; the owner points
    // into the descriptor, which is freed below.
    let status = unsafe {
        GetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut descriptor,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(Error::Vmd(tr!(
            "Besitzer von {} lesen: {}",
            "Reading the owner of {}: {}",
            path.display(),
            std::io::Error::from_raw_os_error(status as i32)
        )));
    }
    let mut text: windows_sys::core::PWSTR = std::ptr::null_mut();
    // SAFETY: valid SID; the string is allocated by Windows.
    let converted = unsafe { ConvertSidToStringSidW(owner, &mut text) } != 0;
    let result = if converted {
        // SAFETY: NUL-terminated string from ConvertSidToStringSidW.
        let len = (0..).take_while(|&i| unsafe { *text.add(i) } != 0).count();
        let sid = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, len) });
        // SAFETY: allocated with LocalAlloc by the conversion.
        unsafe { LocalFree(text.cast()) };
        Ok(sid)
    } else {
        Err(Error::Vmd(format!(
            "SID: {}",
            std::io::Error::last_os_error()
        )))
    };
    // SAFETY: allocated by GetNamedSecurityInfoW.
    unsafe { LocalFree(descriptor.cast()) };
    result
}

/// Owners the service's data folder may have: SYSTEM and Administrators.
pub const TRUSTED_OWNERS: [&str; 2] = ["S-1-5-18", "S-1-5-32-544"];

/// See [`current_user_sid`]: there is no service folder to check.
#[cfg(not(windows))]
pub fn check_service_root(_root: &std::path::Path, _also: Option<&str>, _deep: bool) -> Result<()> {
    Err(Error::Vmd(
        tr("gibt es nur unter Windows", "exists on Windows only").to_owned(),
    ))
}

/// Checks the service's data folder (`C:\ProgramData\hearth`) before
/// anything runs as SYSTEM from it. Any user may create folders in
/// ProgramData: another account of a shared computer could prepare it
/// before the first install, with a junction inside that sends what the
/// installer writes, or what the service reads, elsewhere (security review
/// M8, 3.11.). A folder that does not exist yet passes.
///
/// `also` is an owner trusted besides [`TRUSTED_OWNERS`] (the installing
/// user, whose own old folder is taken over). Reparse points (junctions,
/// symlinks) fail anywhere in the tree with `deep`, else only on the way to
/// what the service reads (the service starts with that: after the install
/// only administrators can add anything).
///
/// It looks at the folder before it is registered with the file guard and
/// must see links instead of refusing them, so it reads owners and
/// attributes directly; it reads no content and changes nothing.
#[cfg(windows)]
#[allow(clippy::disallowed_methods)] // fsguard: allow(checks owners and links of the service folder before it is registered; reads no content)
pub fn check_service_root(root: &std::path::Path, also: Option<&str>, deep: bool) -> Result<()> {
    use std::os::windows::fs::MetadataExt as _;

    const REPARSE_POINT: u32 = 0x400;
    // fsguard: allow(checks owners and links of the service folder before it is registered; reads no content)
    let look = |path: &std::path::Path| std::fs::symlink_metadata(path);
    let Ok(meta) = look(root) else {
        return Ok(());
    };
    let owner = owner_sid(root)?;
    if !TRUSTED_OWNERS.contains(&owner.as_str()) && Some(owner.as_str()) != also {
        return Err(Error::Vmd(tr!(
            "{} gehört einem anderen Konto ({owner}). Bitte prüfen und als Administrator \
             löschen, dann neu einrichten.",
            "{} belongs to another account ({owner}). Please check it and delete it as \
             administrator, then set up again.",
            root.display()
        )));
    }
    let mut pending = vec![(root.to_path_buf(), meta)];
    if !deep {
        for path in [service_dir(), service_dir().join("vmd.toml")] {
            if path.starts_with(root)
                && let Ok(meta) = look(&path)
            {
                pending.push((path, meta));
            }
        }
    }
    while let Some((path, meta)) = pending.pop() {
        if meta.file_attributes() & REPARSE_POINT != 0 {
            return Err(Error::Vmd(tr!(
                "{} ist eine Verknüpfung (Junction oder Symlink); im Datenordner des Dienstes \
                 darf keine sein. Bitte prüfen und als Administrator löschen.",
                "{} is a link (junction or symlink); the service's data folder must not hold \
                 one. Please check it and delete it as administrator.",
                path.display()
            )));
        }
        // In depth the owners count too: another account's folder inside
        // keeps its own rights after the root is locked (review of 1.12.,
        // finding 35).
        if deep && path != root {
            let owner = owner_sid(&path)?;
            if !TRUSTED_OWNERS.contains(&owner.as_str()) && Some(owner.as_str()) != also {
                return Err(Error::Vmd(tr!(
                    "{} gehört einem anderen Konto ({owner}). Bitte prüfen und als Administrator löschen, dann neu einrichten.",
                    "{} belongs to another account ({owner}). Please check it and delete it as administrator, then set up again.",
                    path.display()
                )));
            }
        }
        let is_dir = meta.file_type().is_dir(); // fsguard: allow(FileType of the metadata above, not a path query)
        if is_dir && deep {
            let entries = std::fs::read_dir(&path) // fsguard: allow(checks owners and links of the service folder before it is registered; reads no content)
                .map_err(|error| Error::Vmd(format!("{}: {error}", path.display())))?;
            for entry in entries.flatten() {
                if let Ok(meta) = look(&entry.path()) {
                    pending.push((entry.path(), meta));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;

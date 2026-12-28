//! `hearth uninstall`: takes hearth off this computer again, everything
//! `hearth setup` and the installers put there (wish of the user, 23.12.:
//! "Uninstall" in the Windows settings should do it all by itself). The
//! settings run it through the entry [`register`] writes.
//!
//! In this order, so nothing is lost and nothing keeps running:
//! 1. work of agents in the sandbox that never reached the computer is
//!    saved as git bundles to `~/hearth-gesichert`, outside the folders
//!    that go; if that cannot be checked, nothing changes (unless the user
//!    says so on the terminal),
//! 2. the background service and its autostart,
//! 3. the pairing: the device is removed on the server, tokens are deleted,
//! 4. the sandbox: on Windows the VM service, the Hyper-V machine with its
//!    disk and the folders below ProgramData and Program Files (one UAC
//!    prompt); on macOS Podman's machine; on Linux hearth's containers,
//!    volumes, networks and images in the computer's Podman,
//! 5. configuration and data folders, PATH, start menu, the entry in the
//!    Windows settings, and the programs themselves.
//!
//! Project folders with their branches stay, and so do git, Podman and
//! Hyper-V.

use std::io::IsTerminal as _;
use std::path::{Path, PathBuf};

use anyhow::bail;
use hearth_core::config::ConfigDir;
use hearth_core::files::{self, Kind, Perms};
use hearth_core::lang::tr;
use hearth_core::project::ProjectName;
use hearth_core::provider::Provider as _;
use hearth_core::rescue;
use hearth_core::tr;

use crate::{daemon, login, project, vm};

/// The entry in the Windows settings, below `HKEY_CURRENT_USER`: hearth is
/// installed for the user, without administrator rights.
#[cfg(windows)]
const ENTRY_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Hearth";

/// Programs the installers put next to each other. Only these (and copies
/// an update left behind) leave the program folder, never anything else
/// in it: a folder like `target\debug` holds more.
#[cfg(windows)]
const PROGRAMS: &[&str] = &[
    "hearth.exe",
    "hearthd.exe",
    "hearth-app.exe",
    "hearth-vmd.exe",
];
#[cfg(not(windows))]
const PROGRAMS: &[&str] = &["hearth", "hearthd", "hearth-app"];

fn ok(text: impl AsRef<str>) {
    println!("✓ {}", text.as_ref());
}

fn warn(text: impl AsRef<str>) {
    println!("! {}", text.as_ref());
}

/// Whether `name` is one of hearth's programs, or a copy of one an update
/// left behind (`hearth.exe.old1`, `hearth.exe.new`, `.hearth.new`).
fn is_program(name: &str) -> bool {
    PROGRAMS.iter().any(|program| {
        let after = |name: &str| {
            name.strip_prefix(program)
                .is_some_and(|rest| rest.is_empty() || rest == ".new" || rest.starts_with(".old"))
        };
        after(name) || name.strip_prefix('.').is_some_and(after)
    })
}

/// Whether a credential's target is a device token of hearth: keyring
/// stores `<server URL>.hearth`, llm-harness (before 0.2.0) `.llm-harness`.
#[cfg_attr(not(windows), allow(dead_code))]
fn is_token_target(target: &str) -> bool {
    (target.starts_with("https://") || target.starts_with("http://"))
        && (target.ends_with(".hearth") || target.ends_with(".llm-harness"))
}

/// `hearth uninstall`. Returns whether everything went.
pub fn run(config: &ConfigDir, machine: &str, yes: bool) -> anyhow::Result<bool> {
    let result = uninstall(config, machine, yes);
    // Started from the Windows settings, the window closes with the last
    // line; the user should see what happened first.
    if !yes && owns_console() {
        if let Err(error) = &result {
            eprintln!("{} {error:#}", tr("Fehler:", "Error:"));
        }
        println!();
        print!(
            "{}",
            tr("Enter schließt das Fenster.", "Enter closes the window.")
        );
        std::io::Write::flush(&mut std::io::stdout())?;
        let _ = std::io::stdin().read_line(&mut String::new());
        return Ok(result.unwrap_or(false));
    }
    result
}

/// What there is of the sandbox here.
struct Sandbox {
    /// It may hold work of agents: check before deleting.
    check: bool,
    /// Something of it is there to remove.
    remove: bool,
}

fn sandbox(machine: &str) -> Sandbox {
    #[cfg(windows)]
    {
        let check = vm::sandbox_present(machine);
        Sandbox {
            check,
            remove: check || crate::vmd::needs_purge(machine),
        }
    }
    #[cfg(target_os = "macos")]
    {
        let present = vm::sandbox_present(machine);
        Sandbox {
            check: present,
            remove: present,
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = machine;
        let objects = hearth_core::podman::find_podman()
            .ok()
            .and_then(|podman| linux::objects(&podman).ok())
            .unwrap_or_default();
        Sandbox {
            check: !objects.volumes.is_empty(),
            remove: !objects.is_empty(),
        }
    }
}

fn uninstall(config: &ConfigDir, machine: &str, yes: bool) -> anyhow::Result<bool> {
    if !daemon::automatic() {
        bail!(tr(
            "`hearth uninstall` entfernt die Installation dieses Kontos und geht deshalb nicht \
             mit HEARTH_HOME",
            "`hearth uninstall` removes the installation of this account and therefore does not \
             work with HEARTH_HOME"
        ));
    }
    let interactive = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    if !yes && !interactive {
        bail!(tr(
            "Ohne Terminal nur mit --yes",
            "Without a terminal only with --yes"
        ));
    }
    let home = hearth_core::paths::home_dir()?;
    let rescue_dir = home.join(tr("hearth-gesichert", "hearth-saved"));
    let folders = program_folders();
    let sandbox = sandbox(machine);
    let server = config.global().ok().and_then(|global| global.server.url);

    println!(
        "{}",
        tr(
            "Hearth wird von diesem Rechner entfernt:",
            "Hearth is removed from this computer:"
        )
    );
    println!(
        "{}",
        tr(
            "- Hintergrunddienst und Autostart",
            "- background service and autostart"
        )
    );
    if let Some(url) = &server {
        println!(
            "{}",
            tr!(
                "- Kopplung mit {url}; der Rechner verschwindet auch aus der Web-App",
                "- pairing with {url}; the computer also disappears from the web app"
            )
        );
    }
    if sandbox.remove {
        println!(
            "{}",
            tr(
                "- die Sandbox mit allen Daten der Agents; was sie nicht übergeben haben, wird \
                 vorher gesichert",
                "- the sandbox with all data of the agents; what they did not hand over is saved \
                 first"
            )
        );
    }
    println!(
        "{}",
        tr!(
            "- Einstellungen und Projektliste in {}",
            "- settings and project list in {}",
            config.root().display()
        )
    );
    for folder in &folders {
        println!(
            "{}",
            tr!(
                "- die Programme in {}",
                "- the programs in {}",
                folder.display()
            )
        );
    }
    println!(
        "{}",
        tr(
            "Es bleiben: deine Projektordner samt Branches, git und Podman.",
            "What stays: your project folders with their branches, git and Podman."
        )
    );
    if !yes && !project::confirm(tr("Hearth jetzt entfernen?", "Remove Hearth now?"), false)? {
        println!("{}", tr("Abgebrochen.", "Cancelled."));
        return Ok(false);
    }
    println!();

    if sandbox.check && !save_agent_work(machine, &rescue_dir, !yes)? {
        println!(
            "{}",
            tr(
                "Nichts geändert. Läuft die Sandbox wieder, `hearth uninstall` erneut starten.",
                "Nothing changed. Once the sandbox runs again, start `hearth uninstall` again."
            )
        );
        return Ok(false);
    }

    if daemon::uninstall(config) {
        ok(tr(
            "Hintergrunddienst beendet, Autostart entfernt",
            "Background service stopped, autostart removed",
        ));
    } else {
        warn(tr(
            "Der Hintergrunddienst antwortet nicht; sein Autostart ist entfernt.",
            "The background service does not answer; its autostart is removed.",
        ));
    }
    // The tray and the desktop app hold files in the folders that go.
    #[cfg(windows)]
    sys::stop_programs(&folders);

    if let Err(error) = login::logout(config) {
        warn(tr!("Abmelden: {error:#}", "Signing out: {error:#}"));
    }
    #[cfg(windows)]
    {
        let deleted = sys::delete_tokens();
        if deleted > 0 {
            ok(tr!(
                "{deleted} gespeicherte Anmeldung(en) gelöscht",
                "{deleted} stored sign-in(s) deleted"
            ));
        }
    }

    if sandbox.remove && !remove_sandbox(machine) {
        println!(
            "{}",
            tr(
                "Die Sandbox ist nicht entfernt; Programme und Einstellungen bleiben deshalb. \
                 `hearth uninstall` erneut starten.",
                "The sandbox is not removed, so programs and settings stay. Start `hearth \
                 uninstall` again."
            )
        );
        return Ok(false);
    }

    let mut clean = remove_folders(config, &rescue_dir);
    clean &= remove_entries(&folders);
    clean &= remove_programs(&folders);

    println!();
    println!(
        "{}",
        tr(
            "Hearth ist entfernt. Deine Projektordner und ihre Branches sind geblieben.",
            "Hearth is removed. Your project folders and their branches stayed."
        )
    );
    if files::probe(&rescue_dir) == Some(Kind::Dir) {
        println!(
            "{}",
            tr!(
                "Gesicherte Arbeit der Agents liegt in {}. Zurückholen mit einem installierten \
                 hearth im Ordner des Projekts: hearth restore <bundle>; es prüft sie wie hearth \
                 merge. Ein einfaches git fetch übernähme sie ungeprüft.",
                "Saved work of the agents is in {}. To bring it back, with hearth installed, in \
                 the project's folder: hearth restore <bundle>; it checks the work like hearth \
                 merge. A plain git fetch would take it in unchecked.",
                rescue_dir.display()
            )
        );
    }
    Ok(clean)
}

/// Saves work of agents in the sandbox that never reached the computer.
/// Returns whether the sandbox may go: if the check fails, only an answer
/// on the terminal lets it.
fn save_agent_work(machine: &str, rescue_dir: &Path, ask: bool) -> anyhow::Result<bool> {
    println!(
        "{}",
        tr(
            "Prüfe, ob Agents in der Sandbox Arbeit haben, die nicht auf deinem Rechner ist …",
            "Checking whether agents in the sandbox have work that is not on your computer …"
        )
    );
    match check_and_save(machine, rescue_dir) {
        Ok(saved) if saved.is_empty() => {
            ok(tr(
                "Keine ungesicherte Arbeit in der Sandbox",
                "No unsaved work in the sandbox",
            ));
            Ok(true)
        }
        Ok(saved) => {
            for bundle in saved {
                ok(tr!(
                    "Arbeit gesichert: {}",
                    "Work saved: {}",
                    bundle.display()
                ));
            }
            Ok(true)
        }
        Err(error) => {
            warn(tr!(
                "Ob Agents noch Arbeit in der Sandbox haben, ließ sich nicht prüfen: {error:#}",
                "Whether agents still have work in the sandbox could not be checked: {error:#}"
            ));
            if ask {
                project::confirm(
                    tr(
                        "Die Sandbox trotzdem mit allen Daten löschen?",
                        "Delete the sandbox with all its data anyway?",
                    ),
                    false,
                )
            } else {
                Ok(false)
            }
        }
    }
}

fn check_and_save(machine: &str, rescue_dir: &Path) -> anyhow::Result<Vec<PathBuf>> {
    let provider = vm::provider(machine)?;
    let mut projects: Vec<String> = provider
        .volumes()?
        .iter()
        .filter_map(|volume| crate::vmd::volume_project(&volume.name).map(str::to_owned))
        .collect();
    projects.sort();
    projects.dedup();
    let mut saved = Vec::new();
    for name in projects {
        let Ok(project) = ProjectName::new(&name) else {
            continue;
        };
        let Some(work) = rescue::unsaved(&provider, &project)? else {
            continue;
        };
        if !work.any() {
            continue;
        }
        allow_rescue_dir(rescue_dir)?;
        let stamp = crate::connect::utc_stamp()
            .replace(' ', "_")
            .replace([':', 'Z'], "");
        let target = rescue_dir.join(format!("{name}-{stamp}.bundle"));
        rescue::save(&provider, &project, &target)?;
        saved.push(target);
    }
    Ok(saved)
}

/// Lets this process put rescued work into `rescue_dir`, made if missing:
/// new bundles only, nothing there is read, changed or deleted. Only once
/// there is something to save, so no empty folder is left otherwise.
fn allow_rescue_dir(rescue_dir: &Path) -> anyhow::Result<()> {
    files::allow_created(rescue_dir, Perms::CREATE)?;
    Ok(())
}

/// Removes the sandbox; returns whether it is gone.
fn remove_sandbox(machine: &str) -> bool {
    #[cfg(windows)]
    let result = crate::vmd::purge(machine);
    #[cfg(target_os = "macos")]
    let result = hearth_core::podman::find_podman()
        .map_err(anyhow::Error::from)
        .and_then(|podman| {
            Ok(std::process::Command::new(podman)
                .args(["machine", "rm", "--force", machine])
                .status()?
                .success())
        });
    #[cfg(all(unix, not(target_os = "macos")))]
    let result = {
        let _ = machine;
        hearth_core::podman::find_podman()
            .map_err(anyhow::Error::from)
            .and_then(|podman| linux::remove(&podman))
    };
    match result {
        Ok(true) => {
            ok(tr("Sandbox entfernt", "Sandbox removed"));
            true
        }
        Ok(false) => {
            warn(tr(
                "Die Sandbox ließ sich nicht entfernen.",
                "The sandbox could not be removed.",
            ));
            false
        }
        Err(error) => {
            warn(tr!(
                "Die Sandbox ließ sich nicht entfernen: {error:#}",
                "The sandbox could not be removed: {error:#}"
            ));
            false
        }
    }
}

/// Configuration and data folders. Bundles saved earlier (`hearth project
/// remove`, `hearth vmd clean`) move to `rescue_dir` first.
fn remove_folders(config: &ConfigDir, rescue_dir: &Path) -> bool {
    let mut clean = true;
    let saved = config.root().join("gesichert");
    if let Ok(entries) = files::guard().list_dir(&saved) {
        let _ = allow_rescue_dir(rescue_dir);
        for entry in entries {
            let target = rescue_dir.join(&entry.name);
            if files::guard().rename(&entry.path, &target).is_err()
                && files::guard().copy(&entry.path, &target).is_err()
            {
                warn(tr!(
                    "{} nicht verschoben; der Ordner bleibt",
                    "{} not moved; the folder stays",
                    entry.path.display()
                ));
                return false;
            }
        }
        ok(tr!(
            "Gesicherte Arbeit aus {} nach {} verschoben",
            "Saved work moved from {} to {}",
            saved.display(),
            rescue_dir.display()
        ));
    }
    let mut folders = vec![config.root().to_owned()];
    folders.extend(hearth_core::paths::local_data_dir());
    for folder in folders {
        // Only folders named like hearth's own; a stray setting must not
        // point this at anything else.
        let named = folder
            .file_name()
            .is_some_and(|name| name == ".hearth" || name == "hearth");
        if !named || files::probe(&folder).is_none() {
            continue;
        }
        // Both are roots of the guard since the start of the program.
        match crate::files::delete_root(&folder) {
            Ok(()) => ok(tr!("{} gelöscht", "{} deleted", folder.display())),
            Err(error) => {
                warn(tr!(
                    "{} nicht gelöscht: {error:#}",
                    "{} not deleted: {error:#}",
                    folder.display()
                ));
                clean = false;
            }
        }
    }
    clean
}

/// Folders hearth's programs are in: next to this program and, on
/// Windows, where the installers put them.
fn program_folders() -> Vec<PathBuf> {
    let mut folders: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        let exe = hearth_core::paths::canonical(&exe).unwrap_or(exe);
        #[cfg(target_os = "macos")]
        if let Some(bundle) = macos::bundle_of(&exe) {
            folders.push(bundle);
        }
        folders.extend(exe.parent().map(Path::to_owned));
    }
    #[cfg(windows)]
    {
        folders.extend(sys::get_string(ENTRY_KEY, "InstallLocation").map(PathBuf::from));
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            folders.push(PathBuf::from(local).join("Programs").join("hearth"));
        }
    }
    let mut unique: Vec<PathBuf> = Vec::new();
    for folder in folders {
        // Only whether it is there; what goes in it goes through the guard.
        if files::probe(&folder) == Some(Kind::Dir)
            && !unique
                .iter()
                .any(|known| hearth_core::paths::same_path(known, &folder))
        {
            unique.push(folder);
        }
    }
    unique
}

/// PATH, start menu and the entry in the Windows settings; the desktop
/// entry on Linux.
fn remove_entries(folders: &[PathBuf]) -> bool {
    let mut clean = true;
    #[cfg(windows)]
    {
        match crate::setup::remove_from_path(folders) {
            Ok(true) => ok(tr("PATH-Eintrag entfernt", "PATH entry removed")),
            Ok(false) => {}
            Err(error) => {
                warn(format!("{error:#}"));
                clean = false;
            }
        }
        if sys::delete_key(ENTRY_KEY) {
            ok(tr(
                "Eintrag in den Windows-Einstellungen entfernt",
                "Entry in the Windows settings removed",
            ));
        }
    }
    #[cfg(not(windows))]
    let _ = folders;
    if let Some(entry) = crate::setup::menu_entry().filter(|entry| files::probe(entry).is_some()) {
        // hearth's one file in the start menu (the applications folder on
        // Linux): a grant to delete just it.
        let removed = files::grant(&entry, Perms::DELETE)
            .map_err(anyhow::Error::from)
            .and_then(|_grant| Ok(files::guard().delete_file(&entry)?));
        match removed {
            Ok(()) => ok(tr!(
                "Startmenü-Eintrag {} entfernt",
                "Start menu entry {} removed",
                entry.display()
            )),
            Err(error) => {
                warn(tr!(
                    "{} nicht entfernt: {error:#}",
                    "{} not removed: {error:#}",
                    entry.display()
                ));
                clean = false;
            }
        }
    }
    clean
}

/// hearth's programs in `folders`, and each folder if that leaves it
/// empty. This program cannot delete itself on Windows while it runs; it
/// moves aside to the temporary folder and is deleted right after it ends.
fn remove_programs(folders: &[PathBuf]) -> bool {
    let me = std::env::current_exe().ok();
    let mut clean = true;
    for folder in folders {
        #[cfg(target_os = "macos")]
        if folder.extension().is_some_and(|ext| ext == "app") {
            clean &= macos::remove_bundle(folder);
            continue;
        }
        // Listing (`read`), deleting hearth's programs (`delete`) and moving
        // this one aside on Windows (`rename`); anything else in the folder
        // stays untouched (`is_program`).
        if files::allow(folder, Perms::READ | Perms::DELETE | Perms::RENAME).is_err() {
            continue;
        }
        let Ok(entries) = files::guard().list_dir(folder) else {
            continue;
        };
        for entry in entries {
            let name = entry.name.to_string_lossy().into_owned();
            if !is_program(&name) {
                continue;
            }
            let path = entry.path;
            #[cfg(windows)]
            if me
                .as_deref()
                .is_some_and(|me| hearth_core::paths::same_path(me, &path))
            {
                clean &= sys::remove_self(&path);
                continue;
            }
            if let Err(error) = files::guard().delete_file(&path) {
                warn(tr!(
                    "{} nicht gelöscht: {error}",
                    "{} not deleted: {error}",
                    path.display()
                ));
                clean = false;
            }
        }
        // Only a folder of hearth's own (`Programs\hearth`), never one like
        // `~/.local/bin` that happens to be empty now.
        let own = folder.file_name().is_some_and(|name| name == "hearth");
        if own && crate::files::remove_empty_root(folder).is_ok() {
            ok(tr!("{} gelöscht", "{} deleted", folder.display()));
        } else {
            ok(tr!(
                "Programme aus {} gelöscht",
                "Programs deleted from {}",
                folder.display()
            ));
        }
    }
    #[cfg(not(windows))]
    let _ = me;
    clean
}

/// Whether this process is the only one in its console window: started
/// from the Windows settings or by a double click, not from a terminal.
fn owns_console() -> bool {
    #[cfg(windows)]
    {
        sys::owns_console()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// The entry in the Windows settings (Apps, Installed apps) for the
/// programs next to this one: "Uninstall" there runs `hearth uninstall`,
/// the quiet variant `hearth uninstall --yes`. `hearth setup` writes it
/// after every install and update.
#[cfg(windows)]
pub fn register() -> anyhow::Result<()> {
    let exe = std::env::current_exe()?;
    let Some(dir) = exe.parent() else {
        bail!(tr("Kein Programmordner", "No program folder"));
    };
    // Reading the program folder: whether the app is there, and the size of
    // hearth's programs in it.
    files::allow(dir, Perms::READ)?;
    let app = dir.join("hearth-app.exe");
    let icon = if files::is_file(&app) {
        app
    } else {
        exe.clone()
    };
    let size: u64 = files::guard()
        .list_dir(dir)?
        .into_iter()
        .filter(|entry| is_program(&entry.name.to_string_lossy()))
        .filter_map(|entry| files::guard().metadata(&entry.path).ok())
        .map(|metadata| metadata.size)
        .sum();
    let strings = [
        ("DisplayName", "Hearth".to_owned()),
        ("DisplayVersion", env!("CARGO_PKG_VERSION").to_owned()),
        ("Publisher", "Hearth".to_owned()),
        ("DisplayIcon", icon.display().to_string()),
        ("InstallLocation", dir.display().to_string()),
        (
            "UninstallString",
            format!("\"{}\" uninstall", exe.display()),
        ),
        (
            "QuietUninstallString",
            format!("\"{}\" uninstall --yes", exe.display()),
        ),
        (
            "URLInfoAbout",
            "https://github.com/johnnyjack123/hearth".to_owned(),
        ),
    ];
    for (name, value) in strings {
        sys::set_string(ENTRY_KEY, name, &value)?;
    }
    sys::set_dword(ENTRY_KEY, "NoModify", 1)?;
    sys::set_dword(ENTRY_KEY, "NoRepair", 1)?;
    sys::set_dword(
        ENTRY_KEY,
        "EstimatedSize",
        u32::try_from(size / 1024).unwrap_or(u32::MAX),
    )?;
    Ok(())
}

#[cfg(windows)]
mod sys {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt as _;
    use std::os::windows::process::CommandExt as _;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use hearth_core::files::{self, MoveOptions, Perms};
    use hearth_core::tr;
    use windows_sys::Win32::Security::Credentials::{
        CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW, CredEnumerateW, CredFree,
    };
    use windows_sys::Win32::System::Console::GetConsoleProcessList;
    use windows_sys::Win32::System::Registry::{
        HKEY_CURRENT_USER, REG_DWORD, REG_SZ, RRF_RT_REG_SZ, RegDeleteTreeW, RegGetValueW,
        RegSetKeyValueW,
    };

    /// No console window for the helper that deletes this program; it
    /// outlives the window this one may have opened.
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
        text.as_ref().encode_wide().chain([0]).collect()
    }

    fn check(status: u32) -> std::io::Result<()> {
        if status == 0 {
            Ok(())
        } else {
            Err(std::io::Error::from_raw_os_error(status as i32))
        }
    }

    /// Writes a string value below `HKEY_CURRENT_USER`, creating the key.
    pub fn set_string(key: &str, name: &str, value: &str) -> std::io::Result<()> {
        let (key, name, data) = (wide(key), wide(name), wide(value));
        // SAFETY: terminated strings; the size counts the terminator.
        check(unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                name.as_ptr(),
                REG_SZ,
                data.as_ptr().cast(),
                u32::try_from(data.len() * 2).unwrap_or(u32::MAX),
            )
        })
    }

    /// Writes a number below `HKEY_CURRENT_USER`, creating the key.
    pub fn set_dword(key: &str, name: &str, value: u32) -> std::io::Result<()> {
        let (key, name) = (wide(key), wide(name));
        // SAFETY: terminated strings and four bytes of data.
        check(unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                name.as_ptr(),
                REG_DWORD,
                (&raw const value).cast(),
                4,
            )
        })
    }

    /// A string value below `HKEY_CURRENT_USER`.
    pub fn get_string(key: &str, name: &str) -> Option<String> {
        let (key, name) = (wide(key), wide(name));
        let mut buffer = vec![0u16; 4096];
        let mut size = u32::try_from(buffer.len() * 2).unwrap_or(u32::MAX);
        // SAFETY: the buffer and its size match.
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                key.as_ptr(),
                name.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buffer.as_mut_ptr().cast(),
                &mut size,
            )
        };
        if status != 0 {
            return None;
        }
        let len = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        Some(String::from_utf16_lossy(&buffer[..len])).filter(|text| !text.is_empty())
    }

    /// Deletes a key below `HKEY_CURRENT_USER` with all it holds; returns
    /// whether there was one.
    pub fn delete_key(key: &str) -> bool {
        let key = wide(key);
        // SAFETY: a terminated string.
        unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, key.as_ptr()) == 0 }
    }

    /// Deletes every device token of hearth in the credential manager,
    /// also those of other servers; returns how many.
    pub fn delete_tokens() -> usize {
        let mut count = 0u32;
        let mut list: *mut *mut CREDENTIALW = std::ptr::null_mut();
        // SAFETY: valid out pointers; the list is freed below.
        if unsafe { CredEnumerateW(std::ptr::null(), 0, &mut count, &mut list) } == 0 {
            return 0;
        }
        let mut targets: Vec<Vec<u16>> = Vec::new();
        for index in 0..count as usize {
            // SAFETY: CredEnumerateW returned `count` valid entries.
            let credential = unsafe { &**list.add(index) };
            if credential.Type != CRED_TYPE_GENERIC || credential.TargetName.is_null() {
                continue;
            }
            // SAFETY: TargetName is a terminated string.
            let target = unsafe {
                let mut len = 0;
                while *credential.TargetName.add(len) != 0 {
                    len += 1;
                }
                std::slice::from_raw_parts(credential.TargetName, len + 1).to_vec()
            };
            if super::is_token_target(&String::from_utf16_lossy(&target[..target.len() - 1])) {
                targets.push(target);
            }
        }
        // SAFETY: the list CredEnumerateW allocated.
        unsafe { CredFree(list as *const core::ffi::c_void) };
        targets
            .iter()
            // SAFETY: terminated strings.
            .filter(|target| unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) } != 0)
            .count()
    }

    /// Ends hearth's other programs from `folders` (tray, app), so their
    /// files can go. Folders go in through the environment.
    pub fn stop_programs(folders: &[PathBuf]) {
        const SCRIPT: &str = r#"
$self = [int]$env:HEARTH_SELF
$dirs = @($env:HEARTH_DIRS -split "`n" | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\') + '\' })
foreach ($p in Get-Process -Name 'hearth*' -ErrorAction SilentlyContinue) {
  if ($p.Id -eq $self -or -not $p.Path) { continue }
  foreach ($d in $dirs) {
    if ($p.Path.StartsWith($d, [StringComparison]::OrdinalIgnoreCase)) {
      Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    }
  }
}
"#;
        let dirs = folders
            .iter()
            .map(|folder| folder.display().to_string())
            .collect::<Vec<_>>()
            .join("\n");
        let _ = Command::new(powershell())
            .args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
            .env("HEARTH_SELF", std::process::id().to_string())
            .env("HEARTH_DIRS", dirs)
            .output();
        // Handles close a moment after the processes end.
        std::thread::sleep(std::time::Duration::from_millis(500));
    }

    /// Windows PowerShell, by its full path.
    fn powershell() -> PathBuf {
        let root = std::env::var_os("SystemRoot")
            .map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from);
        root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe")
    }

    /// Where Windows keeps temporary files.
    #[allow(clippy::disallowed_methods)] // fsguard: allow(only the path of the temporary folder; the move into it goes through the guard)
    fn temp_folder() -> PathBuf {
        std::env::temp_dir() // fsguard: allow(only the path of the temporary folder; the move into it goes through the guard)
    }

    /// Moves this running program to the temporary folder (renaming works
    /// while it runs, deleting does not) and has PowerShell delete it once
    /// this process has ended, also after waiting for Enter.
    pub fn remove_self(path: &Path) -> bool {
        let temp = temp_folder();
        let aside = temp.join(format!("hearth-{}.exe.old", std::process::id()));
        // The temporary folder for as long as the move takes: a new name,
        // or one an earlier process with the same id left there.
        let moved = files::grant(&temp, Perms::CREATE | Perms::MODIFY)
            .map_err(anyhow::Error::from)
            .and_then(|_grant| {
                let replace = MoveOptions { overwrite: true };
                Ok(files::guard().rename_with(path, &aside, replace)?)
            });
        if let Err(error) = moved {
            super::warn(tr!(
                "{} bleibt (läuft gerade): {error:#}",
                "{} stays (it is running): {error:#}",
                path.display()
            ));
            return false;
        }
        // Path and process go in through the environment.
        const SCRIPT: &str = "Wait-Process -Id ([int]$env:HEARTH_PID) -ErrorAction SilentlyContinue; \
             Start-Sleep -Milliseconds 500; \
             Remove-Item -LiteralPath $env:HEARTH_OLD -Force -ErrorAction SilentlyContinue";
        let _ = Command::new(powershell())
            .args(["-NoProfile", "-NonInteractive", "-Command", SCRIPT])
            .env("HEARTH_OLD", &aside)
            .env("HEARTH_PID", std::process::id().to_string())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
        true
    }

    /// Whether this process is alone in its console window.
    pub fn owns_console() -> bool {
        let mut ids = [0u32; 4];
        // SAFETY: the buffer holds four ids.
        unsafe { GetConsoleProcessList(ids.as_mut_ptr(), 4) == 1 }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::path::{Path, PathBuf};

    use hearth_core::files::{self, Perms};
    use hearth_core::tr;

    /// `Hearth.app` if `exe` lies in it (`Hearth.app/Contents/MacOS/hearth`).
    pub fn bundle_of(exe: &Path) -> Option<PathBuf> {
        let bundle = exe.parent()?.parent()?.parent()?;
        (bundle.file_name()? == "Hearth.app").then(|| bundle.to_owned())
    }

    /// Deletes the app bundle and the links `install.sh` put into
    /// `~/.local/bin` (or `HEARTH_PREFIX`).
    pub fn remove_bundle(bundle: &Path) -> bool {
        let mut bins: Vec<PathBuf> = std::env::var_os("HEARTH_PREFIX")
            .map(PathBuf::from)
            .into_iter()
            .collect();
        bins.extend(
            hearth_core::paths::home_dir()
                .ok()
                .map(|home| home.join(".local/bin")),
        );
        for bin in bins {
            for program in super::PROGRAMS {
                let link = bin.join(program);
                // Only install.sh's links into the bundle, never anything
                // else in the folder.
                if points_into(&link, bundle) && files::allow(&bin, Perms::DELETE).is_ok() {
                    let _ = files::guard().delete_file(&link);
                }
            }
        }
        match crate::files::delete_root(bundle) {
            Ok(()) => {
                super::ok(tr!("{} gelöscht", "{} deleted", bundle.display()));
                true
            }
            Err(error) => {
                super::warn(tr!(
                    "{} nicht gelöscht: {error:#}",
                    "{} not deleted: {error:#}",
                    bundle.display()
                ));
                false
            }
        }
    }

    /// Whether `link` is a link into `bundle`.
    #[allow(clippy::disallowed_methods)] // fsguard: allow(reads where a link of install.sh points, so only links into the bundle go; reads no content)
    fn points_into(link: &Path, bundle: &Path) -> bool {
        std::fs::read_link(link).is_ok_and(|target| target.starts_with(bundle)) // fsguard: allow(reads where a link of install.sh points; reads no content)
    }
}

/// hearth's objects in the computer's own Podman (the sandbox on Linux
/// has no VM of its own).
#[cfg(all(unix, not(target_os = "macos")))]
mod linux {
    use std::path::Path;
    use std::process::Command;

    use anyhow::bail;

    /// hearth's containers, volumes, networks and images.
    #[derive(Default)]
    pub struct Objects {
        pub containers: Vec<String>,
        pub volumes: Vec<String>,
        pub networks: Vec<String>,
        pub images: Vec<String>,
    }

    impl Objects {
        pub fn is_empty(&self) -> bool {
            self.containers.is_empty()
                && self.volumes.is_empty()
                && self.networks.is_empty()
                && self.images.is_empty()
        }
    }

    fn lines(podman: &Path, args: &[&str]) -> anyhow::Result<Vec<String>> {
        let output = Command::new(podman).args(args).output()?;
        if !output.status.success() {
            bail!(
                "podman {}: {}",
                args.join(" "),
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
        Ok(String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect())
    }

    /// Everything named like hearth's: `hearth-…` and `localhost/hearth/…`.
    pub fn objects(podman: &Path) -> anyhow::Result<Objects> {
        let ours = |prefix: &'static str| move |name: &String| name.starts_with(prefix);
        Ok(Objects {
            containers: lines(podman, &["ps", "--all", "--format", "{{.Names}}"])?
                .into_iter()
                .filter(ours("hearth-"))
                .collect(),
            volumes: lines(podman, &["volume", "ls", "--format", "{{.Name}}"])?
                .into_iter()
                .filter(ours("hearth-"))
                .collect(),
            networks: lines(podman, &["network", "ls", "--format", "{{.Name}}"])?
                .into_iter()
                .filter(ours("hearth-"))
                .collect(),
            images: lines(podman, &["images", "--format", "{{.Repository}}:{{.Tag}}"])?
                .into_iter()
                .filter(ours("localhost/hearth/"))
                .collect(),
        })
    }

    /// Removes all of them; returns whether none is left.
    pub fn remove(podman: &Path) -> anyhow::Result<bool> {
        let objects = objects(podman)?;
        let groups: [(&[&str], &Vec<String>); 4] = [
            (&["rm", "--force", "--time", "2"], &objects.containers),
            (&["volume", "rm", "--force"], &objects.volumes),
            (&["network", "rm", "--force"], &objects.networks),
            (&["rmi", "--force"], &objects.images),
        ];
        for (command, names) in groups {
            if names.is_empty() {
                continue;
            }
            let mut args: Vec<&str> = command.to_vec();
            args.extend(names.iter().map(String::as_str));
            lines(podman, &args)?;
        }
        Ok(self::objects(podman)?.is_empty())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_hearths_programs_leave_the_folder() {
        let program = PROGRAMS[0];
        assert!(is_program(program));
        assert!(is_program(&format!("{program}.old1")));
        assert!(is_program(&format!("{program}.new")));
        assert!(is_program(&format!(".{program}.new")));
        assert!(!is_program(&format!("{program}.pdb")));
        assert!(!is_program(&format!("my-{program}")));
        assert!(!is_program("build-script-build"));
        assert!(!is_program(".fingerprint"));
    }

    #[test]
    fn only_device_tokens_count() {
        assert!(is_token_target("https://hearth.example.org.hearth"));
        assert!(is_token_target("http://localhost:8080.llm-harness"));
        assert!(!is_token_target("git:https://github.com"));
        assert!(!is_token_target("https://example.org"));
        assert!(!is_token_target("MicrosoftAccount:user=someone.hearth"));
    }
}

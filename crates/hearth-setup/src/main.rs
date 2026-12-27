//! `hearth-setup.exe`: the one file to download. It carries hearth,
//! hearthd and hearth-vmd, puts them into
//! `%LOCALAPPDATA%\Programs\hearth` (no admin rights) and runs
//! `hearth setup`, which asks before everything else it changes. Run it
//! again to update: it stops the background service and waits for it and
//! its tray icon to end. A program still running after that (`hearth run`
//! in a terminal) is moved aside, which Windows allows, and keeps running
//! from there; the next start takes the new one.
//!
//! Every file it touches goes through its file guard ([`files`]), which
//! knows only that program folder.

#[macro_use]
mod lang;
mod files;

use std::io::{BufRead as _, Write as _};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use fsguard::{Guard, Kind, MoveOptions, OpenMode, WriteOptions};
use lang::tr;

/// The programs, embedded by `build.rs`; empty outside release builds.
const PROGRAMS: [(&str, &[u8]); 4] = [
    (
        "hearth.exe",
        include_bytes!(concat!(env!("OUT_DIR"), "/hearth.exe")),
    ),
    (
        "hearthd.exe",
        include_bytes!(concat!(env!("OUT_DIR"), "/hearthd.exe")),
    ),
    (
        "hearth-vmd.exe",
        include_bytes!(concat!(env!("OUT_DIR"), "/hearth-vmd.exe")),
    ),
    (
        "hearth-app.exe",
        include_bytes!(concat!(env!("OUT_DIR"), "/hearth-app.exe")),
    ),
];

fn target_dir() -> Option<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA")?;
    Some(PathBuf::from(local).join("Programs").join("hearth"))
}

/// How long the background service and its tray icon get to end.
const STOP_WAIT: Duration = Duration::from_secs(30);

/// How many names `replace` tries for a program it moves aside.
const ASIDE_NAMES: u32 = 100;

/// Replaces an existing file (a program by its new version).
const REPLACE: MoveOptions = MoveOptions { overwrite: true };

/// Whether a program file is running: Windows lets nobody open a running
/// program for writing. Read and write, so nothing is created or cut.
fn in_use(guard: &Guard, path: &Path) -> bool {
    files::is_file(guard, path) && guard.open(path, OpenMode::ReadWrite).is_err()
}

/// Waits until none of `paths` runs any more, at most `limit`. Returns
/// whether they all ended.
fn wait_until_free(guard: &Guard, paths: &[PathBuf], limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    loop {
        if !paths.iter().any(|path| in_use(guard, path)) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// Deletes programs moved aside by an earlier update, as far as they ended.
fn remove_old(guard: &Guard, dir: &Path) {
    let Ok(entries) = guard.list_dir(dir) else {
        return;
    };
    for entry in entries {
        if entry.kind == Kind::File && entry.name.to_string_lossy().contains(".exe.old") {
            files::delete_leftover(guard, &entry.path);
        }
    }
}

/// Writes `bytes` next to `path` and moves it over, so a failure never
/// leaves half a program behind. A running program cannot be replaced but
/// can be renamed: it moves aside and keeps running from there. Returns
/// whether it had to.
fn replace(guard: &Guard, path: &Path, bytes: &[u8]) -> Result<bool, String> {
    let fresh = path.with_extension("exe.new");
    // In place: `*.exe.new` is the staging file already, and a broken one
    // keeps the name the next run overwrites and `hearth uninstall` knows.
    let in_place = WriteOptions {
        atomic: false,
        ..WriteOptions::default()
    };
    guard
        .write_with(&fresh, bytes, in_place)
        .map_err(|e| e.to_string())?;
    if guard.rename_with(&fresh, path, REPLACE).is_ok() {
        return Ok(false);
    }
    // Only a name the guard says is free; any doubt takes the next one.
    let aside = (1..=ASIDE_NAMES)
        .map(|n| path.with_extension(format!("exe.old{n}")))
        .find(|candidate| matches!(guard.exists(candidate), Ok(false)));
    let moved = match aside {
        Some(aside) => guard
            .rename(path, &aside)
            .and_then(|()| guard.rename_with(&fresh, path, REPLACE))
            .map_err(|e| e.to_string()),
        None => Err(tr(
            "kein freier Name, um das laufende Programm beiseitezulegen",
            "no free name to move the running program aside",
        )
        .to_owned()),
    };
    if moved.is_err() {
        files::delete_leftover(guard, &fresh);
    }
    moved.map(|()| true)
}

/// Puts `programs` into `dir`, the program folder of `guard`; stops a
/// running background service of an earlier version first and waits for
/// it and its tray icon to end.
fn install_into(guard: &Guard, dir: &Path, programs: &[(&str, &[u8])]) -> Result<(), String> {
    let harness = dir.join("hearth.exe");
    if files::is_file(guard, &harness) {
        // The service holds its programs open; setup starts it again.
        let _ = Command::new(&harness).args(["daemon", "stop"]).status();
        let service = [harness.clone(), dir.join("hearthd.exe")];
        if service.iter().any(|program| in_use(guard, program)) {
            println!(
                "{}",
                tr(
                    "Warte, bis der Hintergrunddienst beendet ist …",
                    "Waiting for the background service to end …"
                )
            );
            if !wait_until_free(guard, &service, STOP_WAIT) {
                println!(
                    "{}",
                    tr(
                        "hearth läuft noch (etwa `hearth run` in einem Terminal). Es läuft mit \
                         der alten Version weiter, jeder neue Start nimmt die neue.",
                        "hearth is still running (e.g. `hearth run` in a terminal). It keeps \
                         running with the old version, every new start uses the new one."
                    )
                );
            }
        }
    }
    // The guard made the folder when it registered it.
    remove_old(guard, dir);
    for (name, bytes) in programs {
        replace(guard, &dir.join(name), bytes).map_err(|e| {
            tr!(
                "{name} lässt sich nicht ersetzen ({e}).",
                "{name} cannot be replaced ({e})."
            )
        })?;
    }
    Ok(())
}

fn install(guard: &Guard, dir: &Path) -> Result<(), String> {
    if PROGRAMS.iter().any(|(_, bytes)| bytes.is_empty()) {
        return Err(tr(
            "Dieser Build enthält keine Programme; das Einrichtungsprogramm kommt aus dem \
             Release (GitHub, Workflow „Windows“).",
            "This build contains no programs; the setup program comes from the release \
             (GitHub, workflow “Windows”).",
        )
        .to_owned());
    }
    install_into(guard, dir, &PROGRAMS)
}

/// Programs of `names` that are not in `dir`. Windows Defender sometimes
/// takes an unsigned program for malware (a guess of its machine learning,
/// `…!ml`) and deletes it, often a minute after it was written; setup then
/// cannot start, and the background service neither.
fn missing<'a>(guard: &Guard, dir: &Path, names: &[&'a str]) -> Vec<&'a str> {
    names
        .iter()
        .copied()
        .filter(|name| !files::is_file(guard, &dir.join(name)))
        .collect()
}

fn quarantine_hint(names: &[&str]) -> String {
    tr!(
        "✗ {} fehlt nach der Installation. Meist hat Windows Defender die Datei für \
         Schadsoftware gehalten und entfernt, ein Fehlalarm bei unsignierten Programmen \
         (etwa „Trojan:Win32/Bearfoos.A!ml“).\n  Windows-Sicherheit → Viren- & \
         Bedrohungsschutz → Schutzverlauf: den Eintrag öffnen, „Aktionen“ → \
         „Wiederherstellen“. Danach dieses Programm erneut starten.",
        "✗ {} is missing after the installation. Usually Windows Defender took it for \
         malware and removed it, a false alarm with unsigned programs (e.g. \
         “Trojan:Win32/Bearfoos.A!ml”).\n  Windows Security → Virus & threat protection \
         → Protection history: open the entry, “Actions” → “Restore”. Then start this \
         program again.",
        names.join(", ")
    )
}

fn program_names() -> Vec<&'static str> {
    PROGRAMS.iter().map(|(name, _)| *name).collect()
}

fn wait_for_enter() {
    print!(
        "{}",
        tr(
            "\nFenster mit Enter schließen. ",
            "\nPress Enter to close the window. "
        )
    );
    let _ = std::io::stdout().flush();
    let _ = std::io::stdin().lock().lines().next();
}

fn main() {
    println!(
        "{}",
        tr!(
            "Hearth {} – Einrichtung\n",
            "Hearth {} – setup\n",
            env!("CARGO_PKG_VERSION")
        )
    );
    let Some(dir) = target_dir() else {
        println!(
            "{}",
            tr(
                "LOCALAPPDATA ist nicht gesetzt; wohin installieren?",
                "LOCALAPPDATA is not set; where to install?"
            )
        );
        wait_for_enter();
        std::process::exit(1);
    };
    let guard = match files::guard(&dir) {
        Ok(guard) => guard,
        Err(error) => {
            println!(
                "✗ {}",
                tr!("{} anlegen: {error}", "Creating {}: {error}", dir.display())
            );
            wait_for_enter();
            std::process::exit(1);
        }
    };
    let code = run(&guard, &dir);
    // Removes fsguard's private temp folder, should anything have made one.
    let _ = guard.close();
    std::process::exit(code);
}

/// Installs into `dir` and runs `hearth setup`; returns the exit code.
fn run(guard: &Guard, dir: &Path) -> i32 {
    if let Err(error) = install(guard, dir) {
        println!("✗ {error}");
        wait_for_enter();
        return 1;
    }
    println!(
        "{}",
        tr!("✓ Programme in {}\n", "✓ Programs in {}\n", dir.display())
    );
    let gone = missing(guard, dir, &program_names());
    if !gone.is_empty() {
        println!("{}", quarantine_hint(&gone));
        wait_for_enter();
        return 1;
    }
    let status = Command::new(dir.join("hearth.exe")).arg("setup").status();
    let ok = status.is_ok_and(|s| s.success());
    // Defender may strike only once setup started the programs.
    let gone = missing(guard, dir, &program_names());
    if !gone.is_empty() {
        println!("\n{}", quarantine_hint(&gone));
    } else if !ok {
        println!(
            "{}",
            tr(
                "\nNoch nicht alles eingerichtet. Nach dem Beheben (etwa einem Neustart) dieses \
                 Programm oder `hearth setup` erneut starten.",
                "\nNot everything is set up yet. After fixing it (e.g. with a restart), start \
                 this program or `hearth setup` again."
            )
        );
    }
    wait_for_enter();
    i32::from(!ok || !gone.is_empty())
}

#[cfg(test)]
mod tests;

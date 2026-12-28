//! The `hearth` command.
//!
//! Without arguments it starts the default harness in the project of the
//! current folder, setting folder and VM up as needed. The subcommands
//! manage projects, their network and apps, images, the VM service and the
//! pairing with the server (docs/ROADMAP.md, Phase 2).

mod app;
mod app_request;
mod connect;
mod daemon;
mod doctor;
mod files;
mod host;
mod host_cmd;
mod idle;
mod jev_cache;
mod login;
mod merge_request;
mod net;
mod progress;
mod project;
mod restore;
mod review;
mod run;
mod setup;
mod status;
mod takeover;
mod terminal;
mod uninstall;
mod uploads;
mod vm;
mod vmd;
mod workspaces;

use std::process::ExitCode;

use anyhow::Context as _;
use clap::{Parser, Subcommand, ValueEnum};
use hearth_core::Provider;
use hearth_core::config::{ConfigDir, HostChange, HostWrites, RemoteChange};
use hearth_core::image::{BASE_IMAGE, BuildOptions, GATEWAY_IMAGE, IMAGES, ImageDefinition};
use hearth_core::lang::tr;
use hearth_core::tr;

// Help texts follow the user's language (hearth_core::lang), so they are
// attributes rather than doc comments.
#[derive(Parser)]
#[command(
    name = "hearth",
    version,
    about = tr(
        "Coding-Agents in isolierten Containern ausführen",
        "Run coding agents in isolated containers"
    )
)]
struct Cli {
    #[arg(long, global = true, help = tr(
        "Name der Podman-Machine (Standard: `machine` aus config.toml)",
        "Name of the Podman machine (default: `machine` from config.toml)"
    ))]
    machine: Option<String>,

    // Without a command: the default harness in this folder's project (like
    // `hearth run`; creates repository and project after asking).
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    #[command(about = tr(
        "Prüft Konfiguration, Machine, SSH-Verbindung, VM-Dienst und Images",
        "Checks configuration, machine, SSH connection, VM service and images"
    ))]
    Doctor,
    #[command(about = tr(
        "Richtet hearth auf diesem Rechner ein: Hyper-V, git, Podman, VM-Dienst, Images, Server, Autostart",
        "Sets hearth up on this computer: Hyper-V, git, Podman, VM service, images, server, autostart"
    ))]
    Setup {
        #[arg(long, help = tr(
            "Server, mit dem dieser Rechner gekoppelt wird (sonst fragt setup)",
            "Server to pair this computer with (otherwise setup asks)"
        ))]
        server: Option<String>,
        #[arg(long, help = tr(
            "Allen Schritten zustimmen, ohne zu fragen (Downloads, Administratorrechte)",
            "Agree to every step without asking (downloads, administrator rights)"
        ))]
        yes: bool,
        #[arg(long, help = tr(
            "Die Sandbox (VM) einrichten; ohne fragt setup, wenn es noch keine gibt",
            "Set the sandbox (VM) up; without, setup asks if there is none yet"
        ))]
        sandbox: bool,
    },
    #[command(about = tr(
        "Entfernt hearth von diesem Rechner: Dienst, Kopplung, Sandbox, Einstellungen, Programme (Projektordner bleiben)",
        "Removes hearth from this computer: service, pairing, sandbox, settings, programs (project folders stay)"
    ))]
    Uninstall {
        #[arg(long, help = tr(
            "Ohne Nachfrage (wie „Deinstallieren“ ohne Rückfragen in den Windows-Einstellungen)",
            "Without asking (like a quiet uninstall from the Windows settings)"
        ))]
        yes: bool,
    },
    #[command(about = tr("Images verwalten", "Manage images"))]
    Image {
        #[command(subcommand)]
        command: ImageCommand,
    },
    #[command(about = tr(
        "Projekt des aktuellen Git-Repositorys anzeigen oder verwalten",
        "Show or manage the project of the current Git repository"
    ))]
    Project {
        #[command(subcommand)]
        command: Option<ProjectCommand>,
    },
    #[command(about = tr(
        "Startet eine Harness (Standard: pi) in der Instanz des Projekts",
        "Starts a harness (default: pi) in the project's instance"
    ))]
    Run {
        #[arg(help = tr(
            "Harness, z. B. pi (Standard: aus der Projektdatei)",
            "Harness, e.g. pi (default: from the project file)"
        ))]
        harness: Option<String>,
        #[arg(last = true, help = tr(
            "Weitere Argumente für die Harness, nach `--`",
            "More arguments for the harness, after `--`"
        ))]
        args: Vec<String>,
    },
    #[command(visible_alias = "ssh", about = tr(
        "Öffnet eine Shell in der Instanz des Projekts (/workspace, mit micro und nano), auch als `hearth ssh <projekt>`",
        "Opens a shell in the project's instance (/workspace, with micro and nano), also as `hearth ssh <project>`"
    ))]
    Shell {
        #[arg(help = tr(
            "Projektname (Standard: Projekt des aktuellen Ordners)",
            "Project name (default: project of the current folder)"
        ))]
        project: Option<String>,
    },
    #[command(about = tr(
        "Holt die Commits des Agents als Branch agent/<projekt> ins Repository",
        "Fetches the agent's commits into the repository as branch agent/<project>"
    ))]
    Sync {
        #[arg(long, help = tr(
            "Auch einen umgeschriebenen Agent-Branch übernehmen",
            "Take over a rewritten agent branch as well"
        ))]
        force: bool,
    },
    #[command(about = tr(
        "Prüft die Änderungen des Agents und führt agent/<projekt> in den aktuellen Branch zusammen",
        "Checks the agent's changes and merges agent/<project> into the current branch"
    ))]
    Merge {
        #[arg(long, help = tr(
            "Auch bei schweren Funden der Prüfung übernehmen (nach eigener Prüfung)",
            "Take over even with severe findings of the review (after checking yourself)"
        ))]
        ignore_findings: bool,
        #[arg(long, value_name = "ID", conflicts_with = "ignore_findings", help = tr(
            "Gibt einen Merge frei, den ein Web-Chat wegen schwerer Funde angehalten hat (ID aus dem Chat)",
            "Approves a merge a web chat held for severe findings (ID from the chat)"
        ))]
        approve: Option<String>,
    },
    #[command(about = tr(
        "Prüft, was `hearth merge` übernehmen würde, ohne es zu übernehmen",
        "Checks what `hearth merge` would take over, without taking it over"
    ))]
    Review,
    #[command(about = tr(
        "Holt gesicherte Arbeit eines Agents aus einem Bundle von hearth, prüft sie wie `hearth merge` und übernimmt sie",
        "Fetches an agent's saved work from a bundle of hearth, checks it like `hearth merge` and takes it over"
    ))]
    Restore {
        #[arg(help = tr(
            "Bundle aus hearth-gesichert bzw. .hearth/gesichert",
            "Bundle from hearth-gesichert or .hearth/gesichert"
        ))]
        bundle: std::path::PathBuf,
        #[arg(long, help = tr(
            "Branch des Bundles (sonst der einzige agent/…-Branch)",
            "Branch of the bundle (else the only agent/… branch)"
        ))]
        branch: Option<String>,
        #[arg(long, help = tr(
            "Auch bei schweren Funden der Prüfung übernehmen (nach eigener Prüfung)",
            "Take over even with severe findings of the review (after checking yourself)"
        ))]
        ignore_findings: bool,
        #[arg(long, conflicts_with = "ignore_findings", help = tr(
            "Nur holen und prüfen, nicht übernehmen",
            "Only fetch and check, do not take over"
        ))]
        no_merge: bool,
    },
    #[command(about = tr(
        "Stoppt Instanz und Gateway des Projekts",
        "Stops the project's instance and gateway"
    ))]
    Stop,
    #[command(about = tr(
        "Zeigt, was für das Projekt läuft",
        "Shows what runs for the project"
    ))]
    Status,
    #[command(about = tr(
        "Koppelt diesen Rechner mit dem hearth-Server (LLM-Zugang mit deinen Keys)",
        "Pairs this computer with the hearth server (LLM access with your keys)"
    ))]
    Login {
        #[arg(help = tr(
            "Server-Adresse (Standard: aus config.toml, sonst http://localhost:8080)",
            "Server address (default: from config.toml, else http://localhost:8080)"
        ))]
        url: Option<String>,
        #[arg(long, help = tr(
            "Den Browser nicht öffnen, nur Code und Adresse anzeigen",
            "Do not open the browser, only show code and address"
        ))]
        no_browser: bool,
    },
    #[command(about = tr(
        "Entfernt die Kopplung mit dem Server",
        "Removes the pairing with the server"
    ))]
    Logout,
    #[command(about = tr(
        "Macht den aktuellen Ordner zum Projekt (mit Git, falls nötig) und bietet ihn den Web-Chats deines Kontos an",
        "Makes the current folder a project (with Git if needed) and offers it to the web chats of your account"
    ))]
    Init {
        #[arg(help = tr(
            "Ordner des Projekts (Standard: der aktuelle)",
            "Folder of the project (default: the current one)"
        ))]
        path: Option<std::path::PathBuf>,
        #[arg(help = tr(
            "Name der Umgebung in der Web-App (Standard: Ordnername); wird zu Kleinbuchstaben, Ziffern und '-'",
            "Name of the environment in the web app (default: folder name); becomes lowercase letters, digits and '-'"
        ))]
        name: Option<String>,
        #[arg(long, conflicts_with = "direct", help = tr(
            "Der Agent arbeitet in der Sandbox (VM) statt im Ordner",
            "The agent works in the sandbox (VM) instead of the folder"
        ))]
        sandbox: bool,
        #[arg(long, help = tr(
            "Der Agent arbeitet im Ordner (Direktmodus, Standard für neue Projekte)",
            "The agent works in the folder (direct mode, the default for new projects)"
        ))]
        direct: bool,
    },
    #[command(about = tr(
        "Hintergrunddienst für Web-Chats: Status, Start, Stopp, Autostart",
        "Background service for web chats: status, start, stop, autostart"
    ))]
    Daemon {
        #[command(subcommand)]
        command: Option<daemon::DaemonCommand>,
    },
    #[command(about = tr(
        "Verbindung für Web-Chats in diesem Terminal statt im Hintergrunddienst (zum Zuschauen, bis Strg+C)",
        "Connection for web chats in this terminal instead of the background service (to watch, until Ctrl+C)"
    ))]
    Connect,
    #[command(about = tr(
        "VM-Dienst: startet die VM ohne Admin-Fenster (einmalig: hearth vmd install)",
        "VM service: starts the VM without an admin window (once: hearth vmd install)"
    ))]
    Vmd {
        #[command(subcommand)]
        command: Option<vmd::VmdCommand>,
    },
    #[command(about = tr(
        "Netzwerk des Projekts: Voreinstellung, Freigaben, Gateway, Nachfragen",
        "The project's network: preset, permissions, gateway, questions"
    ))]
    Net {
        #[arg(long, global = true, help = tr(
            "Projektname (Standard: Projekt des aktuellen Git-Repositorys)",
            "Project name (default: project of the current Git repository)"
        ))]
        project: Option<String>,
        #[command(subcommand)]
        command: Option<net::NetCommand>,
    },
    #[command(about = tr(
        "Direktmodus: offene Freigaben anzeigen und beantworten, Protokoll",
        "Direct mode: show and answer waiting approvals, record"
    ))]
    Host {
        #[command(subcommand)]
        command: Option<host_cmd::HostCommand>,
    },
    #[command(about = tr(
        "Programme für den Agent (App-Katalog): anzeigen, pro Projekt ein- und ausschalten, installieren",
        "Programs for the agent (app catalog): show, switch on and off per project, install"
    ))]
    App {
        #[arg(long, global = true, help = tr(
            "Projektname (Standard: Projekt des aktuellen Git-Repositorys)",
            "Project name (default: project of the current Git repository)"
        ))]
        project: Option<String>,
        #[command(subcommand)]
        command: Option<app::AppCommand>,
    },
}

#[derive(Subcommand)]
enum ImageCommand {
    #[command(about = tr(
        "Baut die Images in der VM (Standard: alle)",
        "Builds the images in the VM (default: all)"
    ))]
    Build {
        #[arg(help = tr("Nur dieses Image", "Only this image"))]
        image: Option<ImageName>,
        #[arg(long, help = tr(
            "Neuere Versionen der Basis-Images holen",
            "Fetch newer versions of the base images"
        ))]
        pull: bool,
        #[arg(long, help = tr("Layer-Cache ignorieren", "Ignore the layer cache"))]
        no_cache: bool,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum ImageName {
    #[value(help = tr("Base-Image der Instanzen", "Base image of the instances"))]
    Base,
    #[value(help = tr("Netzwerk-Gateway", "Network gateway"))]
    Gateway,
}

#[derive(Subcommand)]
enum ProjectCommand {
    #[command(about = tr(
        "Zeigt die wirksamen Einstellungen des Projekts (Standard)",
        "Shows the project's effective settings (default)"
    ))]
    Show,
    #[command(about = tr(
        "Legt das aktuelle Git-Repository als Projekt an",
        "Adds the current Git repository as a project"
    ))]
    Add,
    #[command(about = tr(
        "Listet alle Projekte mit Ordner und Freigabe für Web-Chats",
        "Lists all projects with folder and availability for web chats"
    ))]
    List,
    #[command(about = tr(
        "Entfernt ein Projekt: Instanz, Gateway und (ohne --keep-data) die Daten des Agents in der VM; der Ordner bleibt",
        "Removes a project: instance, gateway and (without --keep-data) the agent's data in the VM; the folder stays"
    ))]
    Remove {
        #[arg(help = tr(
            "Projektname (Standard: Projekt des aktuellen Git-Repositorys)",
            "Project name (default: project of the current Git repository)"
        ))]
        name: Option<String>,
        #[arg(long, help = tr(
            "Arbeitskopie und Home des Agents in der VM behalten",
            "Keep the agent's working copy and home in the VM"
        ))]
        keep_data: bool,
        #[arg(long, help = tr("Ohne Nachfrage", "Without asking"))]
        yes: bool,
    },
    #[command(about = tr(
        "Für Web-Chats freigeben (hearth connect) oder die Freigabe zurücknehmen",
        "Offer to web chats (hearth connect) or withdraw the offer"
    ))]
    Remote {
        #[arg(help = tr(
            "on oder off; ohne Angabe nur anzeigen",
            "on or off; without, only show"
        ))]
        state: Option<Switch>,
        #[arg(long, conflicts_with = "confirm", help = tr(
            "Neue Chats ohne Bestätigung an diesem Rechner zulassen",
            "Allow new chats without confirmation on this computer"
        ))]
        no_confirm: bool,
        #[arg(long, help = tr(
            "Neue Chats wieder an diesem Rechner bestätigen (Standard)",
            "Confirm new chats on this computer again (default)"
        ))]
        confirm: bool,
        #[arg(long, conflicts_with = "no_merge", help = tr(
            "Web-Chats übernehmen die Arbeit des Agents ohne Freigabe hier (Autosync)",
            "Web chats take the agent's work over without an approval here (autosync)"
        ))]
        merge: bool,
        #[arg(long, help = tr(
            "Übernahmen aus Web-Chats wieder hier freigeben (Standard)",
            "Approve takeovers from web chats here again (default)"
        ))]
        no_merge: bool,
    },
    #[command(about = tr(
        "Direktmodus: Der Agent arbeitet ohne VM im Projektordner, Befehle und Zugriffe außerhalb nur mit Freigabe",
        "Direct mode: the agent works in the project folder without a VM, commands and access outside only with approval"
    ))]
    Host {
        #[arg(help = tr(
            "on oder off; ohne Angabe nur anzeigen",
            "on or off; without, only show"
        ))]
        state: Option<Switch>,
        #[arg(long, conflicts_with = "no_browser_approvals", help = tr(
            "Freigaben auch im Web-Chat erlauben (wer den Server kontrolliert, kann dann Befehle hier freigeben)",
            "Allow approvals in the web chat too (whoever controls the server can then approve commands here)"
        ))]
        browser_approvals: bool,
        #[arg(long, help = tr(
            "Freigaben nur an diesem Rechner (Standard)",
            "Approvals on this computer only (default)"
        ))]
        no_browser_approvals: bool,
        #[arg(long, value_enum, help = tr(
            "Schreiben im Projektordner: free (ohne Rückfrage, Standard) oder ask (jedes Mal fragen)",
            "Writing in the project folder: free (without asking, default) or ask (every time)"
        ))]
        writes: Option<WritesArg>,
    },
}

#[derive(Clone, Copy, ValueEnum)]
enum WritesArg {
    #[value(help = tr("ohne Rückfrage", "without asking"))]
    Free,
    #[value(help = tr("jedes Schreiben fragt", "every write asks"))]
    Ask,
}

#[derive(Clone, Copy, ValueEnum)]
enum Switch {
    #[value(help = tr("Einschalten", "Switch on"))]
    On,
    #[value(help = tr("Ausschalten", "Switch off"))]
    Off,
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    // Nothing touches a file before the guard knows hearth's own folders.
    let result = files::register_startup()
        .map_err(anyhow::Error::from)
        .and_then(|()| run(cli));
    // Removes the guard's temporary folder.
    let _ = hearth_core::files::guard().close();
    match result {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(error) => {
            eprintln!("{} {error:#}", tr("Fehler:", "Error:"));
            ExitCode::FAILURE
        }
    }
}

/// Takes the configuration of llm-harness (before 0.2.0) over once, unless
/// a test runs with its own `HEARTH_HOME`. The new folder is registered
/// (and made) already; hearth-core lets the old one be read for the copy.
fn adopt_old_config() {
    if std::env::var_os("HEARTH_HOME").is_some() {
        return;
    }
    let (Ok(home), Ok(root)) = (hearth_core::paths::home_dir(), ConfigDir::default_root()) else {
        return;
    };
    let old = home.join(hearth_core::legacy::OLD_CONFIG_DIR);
    match hearth_core::legacy::adopt_old_config(&old, &root) {
        Ok(true) => eprintln!(
            "{}",
            hearth_core::tr!(
                "Projekte und Einstellungen aus {} übernommen nach {}.",
                "Took projects and settings over from {} to {}.",
                old.display(),
                root.display()
            )
        ),
        Ok(false) => {}
        Err(error) => eprintln!(
            "{}",
            hearth_core::tr!(
                "Alte Konfiguration {} nicht übernommen: {error}",
                "Old configuration {} not taken over: {error}",
                old.display()
            )
        ),
    }
}

/// Returns whether the command succeeded; hard errors propagate.
fn run(cli: Cli) -> anyhow::Result<bool> {
    adopt_old_config();
    let config = ConfigDir::open_default()?;
    // The background service stops an idle VM; not while a command uses it.
    // The service itself counts its own sessions.
    let _in_use = match &cli.command {
        None
        | Some(
            Command::Run { .. }
            | Command::Shell { .. }
            | Command::Sync { .. }
            | Command::Stop
            | Command::Status
            | Command::Image { .. }
            | Command::Setup { .. }
            | Command::Net { .. }
            | Command::App {
                command:
                    Some(
                        app::AppCommand::Install { .. }
                        | app::AppCommand::Update { .. }
                        | app::AppCommand::Remove { .. },
                    ),
                ..
            }
            | Command::Project {
                command: Some(ProjectCommand::Remove { .. }),
            },
        ) => vm::mark_in_use(&machine_name(&config, cli.machine.clone())?),
        Some(_) => None,
    };
    let Some(command) = cli.command else {
        let machine = machine_name(&config, cli.machine)?;
        return run::run(&config, &machine, None, Vec::new());
    };
    match command {
        Command::Doctor => doctor::run(&config, cli.machine.as_deref()),
        Command::Setup {
            server,
            yes,
            sandbox,
        } => setup::run(
            &config,
            &machine_name(&config, cli.machine)?,
            setup::Options {
                server,
                yes,
                sandbox,
            },
        ),
        Command::Uninstall { yes } => {
            uninstall::run(&config, &machine_name(&config, cli.machine)?, yes)
        }
        Command::Image {
            command:
                ImageCommand::Build {
                    image,
                    pull,
                    no_cache,
                },
        } => {
            let machine = machine_name(&config, cli.machine)?;
            let images: &[ImageDefinition] = match image {
                None => IMAGES,
                Some(ImageName::Base) => &[BASE_IMAGE],
                Some(ImageName::Gateway) => &[GATEWAY_IMAGE],
            };
            build_images(&machine, images, BuildOptions { pull, no_cache })?;
            Ok(true)
        }
        Command::Project { command } => match command.unwrap_or(ProjectCommand::Show) {
            ProjectCommand::Show => project::show(&config),
            ProjectCommand::Add => project::add(&config),
            ProjectCommand::List => project::list(&config),
            ProjectCommand::Remove {
                name,
                keep_data,
                yes,
            } => project::remove(
                &config,
                &machine_name(&config, cli.machine)?,
                name.as_deref(),
                keep_data,
                yes,
            ),
            ProjectCommand::Remote {
                state,
                no_confirm,
                confirm,
                merge,
                no_merge,
            } => project::remote(
                &config,
                RemoteChange {
                    enabled: state.map(|s| matches!(s, Switch::On)),
                    confirm: (no_confirm || confirm).then_some(confirm),
                    merge: (merge || no_merge).then_some(merge),
                },
            ),
            ProjectCommand::Host {
                state,
                browser_approvals,
                no_browser_approvals,
                writes,
            } => host_cmd::project_host(
                &config,
                HostChange {
                    enabled: state.map(|s| matches!(s, Switch::On)),
                    browser_approvals: (browser_approvals || no_browser_approvals)
                        .then_some(browser_approvals),
                    writes: writes.map(|w| match w {
                        WritesArg::Free => HostWrites::Free,
                        WritesArg::Ask => HostWrites::Ask,
                    }),
                },
            ),
        },
        Command::Run { harness, args } => {
            let machine = machine_name(&config, cli.machine)?;
            run::run(&config, &machine, harness.as_deref(), args)
        }
        Command::Shell { project } => run::shell(
            &config,
            &machine_name(&config, cli.machine)?,
            project.as_deref(),
        ),
        Command::Sync { force } => run::sync(&config, &machine_name(&config, cli.machine)?, force),
        Command::Merge {
            approve: Some(id), ..
        } => takeover::approve(&config, &machine_name(&config, cli.machine)?, &id),
        Command::Merge {
            ignore_findings, ..
        } => run::merge(&config, ignore_findings),
        Command::Review => review::run(&config),
        Command::Restore {
            bundle,
            branch,
            ignore_findings,
            no_merge,
        } => restore::restore(
            &config,
            &restore::Restore {
                bundle: &bundle,
                branch: branch.as_deref(),
                ignore_findings,
                merge: !no_merge,
            },
        ),
        Command::Stop => run::stop(&config, &machine_name(&config, cli.machine)?),
        Command::Status => run::status(&config, &machine_name(&config, cli.machine)?),
        Command::Login { url, no_browser } => login::login(&config, url, !no_browser),
        Command::Logout => login::logout(&config),
        Command::Connect => connect::connect(&config, &machine_name(&config, cli.machine)?),
        Command::Init {
            path,
            name,
            sandbox,
            direct,
        } => project::init(
            &config,
            path.as_deref(),
            name.as_deref(),
            match (sandbox, direct) {
                (true, _) => Some(project::Mode::Sandbox),
                (_, true) => Some(project::Mode::Direct),
                _ => None,
            },
        ),
        Command::Daemon { command } => {
            daemon::run(&config, &machine_name(&config, cli.machine)?, command)
        }
        Command::Vmd { command } => {
            vmd::run(&config, &machine_name(&config, cli.machine)?, command)
        }
        Command::Net { project, command } => {
            let machine = machine_name(&config, cli.machine)?;
            net::run(&config, &machine, project.as_deref(), command)
        }
        Command::App { project, command } => {
            let machine = machine_name(&config, cli.machine)?;
            app::run(&config, &machine, project.as_deref(), command)
        }
        Command::Host { command } => host_cmd::run(&config, command),
    }
}

/// `--machine` if given, else the machine from `config.toml`.
fn machine_name(config: &ConfigDir, flag: Option<String>) -> anyhow::Result<String> {
    match flag {
        Some(machine) => Ok(machine),
        None => Ok(config.global()?.machine),
    }
}

fn build_images(
    machine: &str,
    images: &[ImageDefinition],
    options: BuildOptions,
) -> anyhow::Result<()> {
    let provider = vm::provider(machine)?;
    provider.ping().context(tr(
        "VM prüfen (hearth doctor zeigt Details)",
        "Checking the VM (hearth doctor shows details)",
    ))?;
    for image in images {
        let tag = image.tag;
        if image.prebuilt() {
            println!(
                "{}",
                tr!(
                    "Baue {tag} (Programm liegt bei, nichts zu kompilieren) …",
                    "Building {tag} (program included, nothing to compile) …"
                )
            );
        } else {
            println!("{}", tr!("Baue {tag} …", "Building {tag} …"));
        }
        image.build(&provider, options)?;
        println!("{}", tr!("{tag} gebaut.", "{tag} built."));
    }
    Ok(())
}

//! The agent attached to the user's terminal (`hearth run`, `hearth shell`).
//!
//! On Windows the agent runs on a pseudo console that hearth relays, so
//! the gateway's questions can appear in the same terminal: approvals are
//! decided on the host, never inside the container (CLAUDE.md). On Linux
//! and macOS it runs on a pseudo terminal of hearth's too, which only
//! filters its output; questions go to `hearth net watch` there. Both keep
//! escape sequences out that reach beyond the screen (`filter.rs`), and so
//! does a pipe when only stdout or stderr is a terminal. With
//! `HEARTH_DIRECT_TERMINAL=1` podman gets the terminal directly.

#[cfg(windows)]
mod console;
mod filter;
#[cfg(any(windows, test))]
mod screen;
#[cfg(windows)]
mod session;
#[cfg(unix)]
mod unix;

use hearth_core::Provider;
use hearth_core::config::{ConfigDir, Project};
use hearth_core::podman::PodmanProvider;
use hearth_core::provider::ExecSpec;

/// Turns the relay off, e.g. if a terminal misbehaves with it.
const DIRECT_ENV: &str = "HEARTH_DIRECT_TERMINAL";

/// Where answers to the gateway's questions go.
// Only the Windows relay answers in the terminal; elsewhere `hearth net watch` does.
#[cfg_attr(not(windows), allow(dead_code))]
pub struct Approvals<'a> {
    /// For answer "immer", which writes the project file.
    pub config: &'a ConfigDir,
    /// The project whose gateway asks.
    pub project: &'a Project,
}

/// Whether [`attach`] will show the gateway's questions itself.
pub fn shows_questions(spec: &ExecSpec) -> bool {
    cfg!(windows) && spec.tty && std::env::var_os(DIRECT_ENV).is_none()
}

#[cfg(unix)]
fn on_terminal() -> bool {
    use std::io::IsTerminal as _;
    std::io::stdin().is_terminal() && std::io::stdout().is_terminal()
}

/// Runs `spec` attached to this terminal and returns the exit code.
pub fn attach(
    provider: &PodmanProvider,
    spec: &ExecSpec,
    approvals: Option<Approvals<'_>>,
) -> anyhow::Result<i32> {
    #[cfg(windows)]
    if shows_questions(spec) {
        match session::run(provider, spec, approvals) {
            Ok(result) => return result,
            Err(session::NotStarted(reason)) => println!(
                "{}",
                hearth_core::tr!(
                    "Terminal direkt verbunden ({reason}). Rückfragen beantwortest du mit \
                     `hearth net watch`.",
                    "Terminal connected directly ({reason}). Answer questions with \
                     `hearth net watch`."
                )
            ),
        }
    }
    #[cfg(unix)]
    if spec.tty && std::env::var_os(DIRECT_ENV).is_none() && on_terminal() {
        match unix::run(provider, spec) {
            Ok(result) => return result,
            Err(unix::NotStarted(reason)) => println!(
                "{}",
                hearth_core::tr!(
                    "Terminal direkt verbunden ({reason}); Steuerfolgen aus der Sandbox gehen \
                     dann ungefiltert an dein Terminal.",
                    "Terminal connected directly ({reason}); control sequences from the \
                     sandbox then reach your terminal unfiltered."
                )
            ),
        }
    }
    #[cfg(not(windows))]
    let _ = approvals;
    // Without a TTY (stdin redirected) the output can still go to a
    // terminal; it passes the same filter then (security review of 28.12.,
    // finding 13). Streams that go elsewhere stay byte for byte.
    if !spec.tty && std::env::var_os(DIRECT_ENV).is_none() {
        use std::io::{IsTerminal as _, Write};
        let stdout: Option<Box<dyn Write + Send>> = std::io::stdout()
            .is_terminal()
            .then(|| Box::new(std::io::stdout()) as _);
        let stderr: Option<Box<dyn Write + Send>> = std::io::stderr()
            .is_terminal()
            .then(|| Box::new(std::io::stderr()) as _);
        if stdout.is_some() || stderr.is_some() {
            let command = provider.exec_command(spec)?;
            return Ok(filter::run_filtered(command, stdout, stderr)?);
        }
    }
    Ok(provider.exec(spec)?)
}

//! The agent attached to the user's terminal (`hearth run`, `hearth shell`).
//!
//! On Windows the agent runs on a pseudo console that hearth relays, so
//! the gateway's questions can appear in the same terminal: approvals are
//! decided on the host, never inside the container (CLAUDE.md). On Linux
//! and macOS it runs on a pseudo terminal of hearth's too, which only
//! filters its output; questions go to `hearth net watch` there. Both keep
//! escape sequences out that reach beyond the screen (`filter.rs`), and so
//! does a pipe when the output reaches a terminal without either in
//! between: stdin redirected, or the relay did not start (Git Bash's
//! mintty has no Windows console). With `HEARTH_DIRECT_TERMINAL=1` podman
//! gets the terminal directly.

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
use hearth_core::lang::{self, Lang};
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
            Err(session::NotStarted(reason)) => {
                println!("{}", not_started(&reason, true, lang::current()))
            }
        }
    }
    #[cfg(unix)]
    if spec.tty && std::env::var_os(DIRECT_ENV).is_none() && on_terminal() {
        match unix::run(provider, spec) {
            Ok(result) => return result,
            Err(unix::NotStarted(reason)) => {
                println!("{}", not_started(&reason, false, lang::current()))
            }
        }
    }
    #[cfg(not(windows))]
    let _ = approvals;
    // Without hearth's terminal in between (stdin redirected, or the relay
    // did not start) the output can still reach a terminal; it passes the
    // same filter then. Streams that go elsewhere stay byte for byte.
    use std::io::{IsTerminal as _, Write};
    if let Some((to_stdout, to_stderr)) = filtered_streams(
        std::env::var_os(DIRECT_ENV).is_some(),
        std::io::stdout().is_terminal(),
        std::io::stderr().is_terminal(),
    ) {
        let stdout: Option<Box<dyn Write + Send>> =
            to_stdout.then(|| Box::new(std::io::stdout()) as _);
        let stderr: Option<Box<dyn Write + Send>> =
            to_stderr.then(|| Box::new(std::io::stderr()) as _);
        let command = provider.exec_command(spec)?;
        return Ok(filter::run_filtered(command, stdout, stderr)?);
    }
    Ok(provider.exec(spec)?)
}

/// Which of stdout and stderr pass the filter when no terminal of hearth's
/// sits in between: each one that reaches a terminal, none with
/// [`DIRECT_ENV`]; `None` if neither does. Whether podman got a TTY does
/// not count: with stdin redirected (security review of 28.12., finding
/// 13) as when the relay did not start, e.g. in Git Bash's mintty, which
/// has no Windows console (re-check 28.12., hint 7: the output went to the
/// terminal unfiltered then).
fn filtered_streams(direct: bool, stdout: bool, stderr: bool) -> Option<(bool, bool)> {
    (!direct && (stdout || stderr)).then_some((stdout, stderr))
}

/// What hearth says in `lang` when its own terminal did not start, with
/// `reason`: the output still passes the filter, and on Windows the
/// gateway's questions go to `hearth net watch` (re-check 28.12., hint 7).
fn not_started(reason: &str, windows: bool, lang: Lang) -> String {
    if windows {
        hearth_core::tr!(in lang;
            "Ohne hearths Pseudo-Konsole verbunden ({reason}); die Ausgabe der Sandbox geht \
             weiter durch hearths Filter. Rückfragen beantwortest du mit `hearth net watch`.",
            "Connected without hearth's pseudo console ({reason}); the sandbox's output still \
             passes hearth's filter. Answer questions with `hearth net watch`."
        )
    } else {
        hearth_core::tr!(in lang;
            "Ohne hearths Pseudo-Terminal verbunden ({reason}); die Ausgabe der Sandbox geht \
             weiter durch hearths Filter.",
            "Connected without hearth's pseudo terminal ({reason}); the sandbox's output still \
             passes hearth's filter."
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Re-check of 28.12., hint 7: when the relay did not start, podman's
    /// output went to the terminal unfiltered.
    #[test]
    fn output_to_a_terminal_passes_the_filter_also_without_the_relay() {
        // A run whose relay did not start has stdout and stderr on the
        // terminal; both pass the filter.
        assert_eq!(filtered_streams(false, true, true), Some((true, true)));
        assert_eq!(filtered_streams(false, true, false), Some((true, false)));
        assert_eq!(filtered_streams(false, false, true), Some((false, true)));
        // Nothing on a terminal, or `HEARTH_DIRECT_TERMINAL`: as it is.
        assert_eq!(filtered_streams(false, false, false), None);
        assert_eq!(filtered_streams(true, true, true), None);

        for lang in [Lang::De, Lang::En] {
            for windows in [true, false] {
                let note = not_started("no console", windows, lang);
                assert!(note.contains("no console"), "{note}");
                assert!(note.contains("Filter") || note.contains("filter"), "{note}");
                assert!(
                    !note.contains("ungefiltert") && !note.contains("unfiltered"),
                    "{note}"
                );
                assert_eq!(note.contains("hearth net watch"), windows, "{note}");
            }
        }
    }
}

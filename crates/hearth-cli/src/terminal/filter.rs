//! Keeps escape sequences from the instance out of the user's terminal that
//! reach beyond the screen. Used by the relay on Windows (`session.rs`),
//! the pseudo terminal on Linux and macOS (`unix.rs`, review of 3.12.,
//! finding 10) and, without a pseudo terminal, wherever the output goes to
//! a terminal ([`run_filtered`]). Everything else passes unchanged, also
//! across chunks.
//!
//! OSC sequences pass only by an allowlist (security review of 28.12.,
//! finding 13): a blocklist missed every number a terminal learns later.
//! What passes only draws or asks about colors, and covers what pi sends
//! (pi-tui and pi-coding-agent 1.12): titles (0, 1, 2), colors and their
//! queries (4, 10, 11, 12) and resets (104, 110, 111, 112), prompt marks
//! (133) and progress in the tab (9 only as `9;4;…`; other OSC 9 forms are
//! notifications or, in ConEmu, macros). Dropped are, among others, the
//! clipboard (52), links that say one thing and open another (8), files
//! (1337, 5113, 5522), notifications (9, 99, 777), the working folder (7),
//! and pi's queries for program state and the command a terminal runs
//! after a restart (7501, 7577); pi sends those with a device attributes
//! query behind them and goes on without an answer. DCS, APC, PM and SOS
//! talk to the terminal itself (review of 1.12., finding 25) and never
//! pass: kitty's images and pi's own APC marks among them, which
//! terminals do not show anyway.

use std::io::{ErrorKind, Read, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// The filter, fed with the instance's output chunk by chunk.
#[derive(Default)]
pub(crate) struct OutputFilter {
    state: FilterState,
    number: Vec<u8>,
    /// What followed `ESC ] 9` so far, until it shows to be progress.
    progress: Vec<u8>,
    dropped: usize,
    /// A UTF-8 lead byte 0xC2 waits for the next byte: together they can be
    /// a C1 control (see [`OutputFilter::feed`]).
    lead: bool,
}

#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum FilterState {
    #[default]
    Text,
    Esc,
    OscNumber,
    Keep,
    KeepEsc,
    Progress,
    ProgressEsc,
    Drop,
    DropEsc,
}

/// OSC numbers that reach the terminal (see the module comment); OSC 9
/// only as progress ([`is_progress`]).
const ALLOWED_OSC: &[&[u8]] = &[
    b"0", b"1", b"2", b"4", b"10", b"11", b"12", b"104", b"110", b"111", b"112", b"133",
];

/// Digits an OSC number may have, leading zeros aside.
const MAX_OSC_DIGITS: usize = 6;

/// Bytes after `ESC ] 9` that a progress report may have.
const MAX_PROGRESS: usize = 12;

/// Bytes a dropped sequence may have before the filter gives up on it and
/// shows the rest as text (without its start it is harmless text then).
const MAX_DROPPED: usize = 1 << 20;

/// How long output may still arrive after the process ended; a process it
/// started and left running could hold the pipe open forever.
const OUTPUT_GRACE: Duration = Duration::from_secs(2);

const ESC: u8 = 0x1b;
const BEL: u8 = 0x07;
/// CAN and SUB end any sequence.
const CAN: u8 = 0x18;
const SUB: u8 = 0x1a;
/// First byte of U+0080 to U+00BF in UTF-8.
const C2: u8 = 0xc2;

impl OutputFilter {
    /// Appends what may be shown of `input` to `out`.
    pub(crate) fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) {
        for &byte in input {
            if self.lead {
                self.lead = false;
                // Terminals that read UTF-8 take U+009D as OSC, U+0090 as
                // DCS, U+009F as APC, U+009E as PM, U+0098 as SOS and
                // U+009C as ST, like their 7-bit forms; the filter reads
                // them as those.
                let seven_bit: &[u8] = match byte {
                    0x9d => b"\x1b]",
                    0x90 => b"\x1bP",
                    0x9f => b"\x1b_",
                    0x9e => b"\x1b^",
                    0x98 => b"\x1bX",
                    0x9c => b"\x1b\\",
                    _ => &[],
                };
                if seven_bit.is_empty() {
                    self.byte(C2, out);
                } else {
                    for &byte in seven_bit {
                        self.byte(byte, out);
                    }
                    continue;
                }
            }
            if byte == C2 {
                self.lead = true;
                continue;
            }
            self.byte(byte, out);
        }
    }

    fn byte(&mut self, byte: u8, out: &mut Vec<u8>) {
        self.state = self.step(byte, out);
    }

    fn step(&mut self, byte: u8, out: &mut Vec<u8>) -> FilterState {
        use FilterState::*;
        match self.state {
            Text if byte == ESC => Esc,
            Text => {
                out.push(byte);
                Text
            }
            Esc => match byte {
                b']' => {
                    self.number.clear();
                    OscNumber
                }
                // DCS, APC, PM, SOS.
                b'P' | b'_' | b'^' | b'X' => {
                    self.dropped = 0;
                    Drop
                }
                ESC => {
                    out.push(ESC);
                    Esc
                }
                other => {
                    out.extend_from_slice(&[ESC, other]);
                    Text
                }
            },
            OscNumber if byte.is_ascii_digit() => {
                // `052` is 52 to the terminal (review of 3.12., note 22),
                // however many zeros come first: they are never kept, so
                // no run of them pushes the digits that count out of view
                // (security review of 28.12., finding 2).
                if self.number == b"0" {
                    self.number.clear();
                }
                if self.number.len() >= MAX_OSC_DIGITS {
                    // No terminal knows a number this long; it is no
                    // sequence worth showing.
                    self.dropped = 0;
                    return Drop;
                }
                self.number.push(byte);
                OscNumber
            }
            OscNumber if self.number == b"9" && byte == b';' => {
                self.progress.clear();
                self.progress.push(byte);
                Progress
            }
            OscNumber => {
                // Numbers on the list, followed by what may follow a number.
                let ends = matches!(byte, b';' | BEL | ESC | CAN | SUB);
                if ends && ALLOWED_OSC.contains(&self.number.as_slice()) {
                    out.extend_from_slice(&[ESC, b']']);
                    out.extend_from_slice(&self.number);
                    self.state = Keep;
                    return self.step(byte, out);
                }
                self.dropped = 0;
                match byte {
                    BEL | CAN | SUB => Text,
                    ESC => DropEsc,
                    _ => Drop,
                }
            }
            Keep => match byte {
                ESC => KeepEsc,
                BEL | CAN | SUB => {
                    out.push(byte);
                    Text
                }
                _ => {
                    out.push(byte);
                    Keep
                }
            },
            KeepEsc if byte == b'\\' => {
                out.extend_from_slice(&[ESC, b'\\']);
                Text
            }
            KeepEsc => {
                // Any other ESC ends the string for the terminal and starts
                // a sequence of its own, `ESC ] 52` too. The string gets a
                // proper end, in case that sequence is dropped.
                out.extend_from_slice(&[ESC, b'\\']);
                self.state = Esc;
                self.step(byte, out)
            }
            Progress => match byte {
                BEL => {
                    self.show_progress(&[BEL], out);
                    Text
                }
                ESC => ProgressEsc,
                CAN | SUB => Text,
                b'0'..=b'9' | b';' if self.progress.len() < MAX_PROGRESS => {
                    self.progress.push(byte);
                    Progress
                }
                _ => {
                    self.dropped = 0;
                    Drop
                }
            },
            ProgressEsc => {
                // Like `KeepEsc`: any ESC ends the string.
                self.show_progress(&[ESC, b'\\'], out);
                if byte == b'\\' {
                    Text
                } else {
                    self.state = Esc;
                    self.step(byte, out)
                }
            }
            Drop | DropEsc if self.dropped >= MAX_DROPPED => {
                out.push(byte);
                Text
            }
            Drop => {
                self.dropped += 1;
                match byte {
                    ESC => DropEsc,
                    // BEL ends an OSC.
                    BEL | CAN | SUB => Text,
                    _ => Drop,
                }
            }
            DropEsc => {
                self.dropped += 1;
                match byte {
                    b'\\' => Text,
                    ESC => DropEsc,
                    // Dropping more than the terminal would only hides text.
                    _ => Drop,
                }
            }
        }
    }

    /// Shows the `ESC ] 9` sequence read so far with `end` if it is a
    /// progress report, and nothing otherwise.
    fn show_progress(&self, end: &[u8], out: &mut Vec<u8>) {
        if is_progress(&self.progress) {
            out.extend_from_slice(b"\x1b]9");
            out.extend_from_slice(&self.progress);
            out.extend_from_slice(end);
        }
    }
}

/// Whether `params`, what follows `ESC ] 9`, is a progress report:
/// `;4;<state>` and maybe `;<percent>` (Windows Terminal, ConEmu).
fn is_progress(params: &[u8]) -> bool {
    let Some(rest) = params.strip_prefix(b";4;") else {
        return false;
    };
    let number = |part: &[u8]| part.len() <= 3 && part.iter().all(u8::is_ascii_digit);
    let mut parts = rest.split(|&byte| byte == b';');
    let state = parts.next().unwrap_or_default();
    !state.is_empty() && number(state) && parts.next().is_none_or(number) && parts.next().is_none()
}

/// Runs `command` with stdin as it is and its stdout and stderr through a
/// filter each into `stdout` and `stderr`; a stream without a writer stays
/// as it is, byte for byte. For output that reaches a terminal without a
/// pseudo terminal of hearth's in between: stdin redirected, stdout not
/// (security review of 28.12., finding 13). Returns the exit code, 137 if
/// the process was killed.
pub(crate) fn run_filtered(
    mut command: Command,
    stdout: Option<Box<dyn Write + Send>>,
    stderr: Option<Box<dyn Write + Send>>,
) -> std::io::Result<i32> {
    let pipe = |to: &Option<_>| {
        if to.is_some() {
            Stdio::piped()
        } else {
            Stdio::inherit()
        }
    };
    command
        .stdin(Stdio::inherit())
        .stdout(pipe(&stdout))
        .stderr(pipe(&stderr));
    let mut child = command.spawn()?;
    let (done, finished) = mpsc::channel();
    let mut readers = 0;
    let from_out = child
        .stdout
        .take()
        .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>);
    let from_err = child
        .stderr
        .take()
        .map(|pipe| Box::new(pipe) as Box<dyn Read + Send>);
    for (from, to) in [(from_out, stdout), (from_err, stderr)] {
        if let (Some(from), Some(mut to)) = (from, to) {
            readers += 1;
            let done = done.clone();
            std::thread::spawn(move || {
                copy_filtered(from, &mut to);
                let _ = done.send(());
            });
        }
    }
    let status = child.wait()?;
    let deadline = Instant::now() + OUTPUT_GRACE;
    for _ in 0..readers {
        let left = deadline.saturating_duration_since(Instant::now());
        if finished.recv_timeout(left).is_err() {
            break;
        }
    }
    Ok(status.code().unwrap_or(137))
}

/// Copies `from` to `to` through a filter until `from` ends. Goes on
/// reading when writing fails, so the process never blocks on a full pipe.
fn copy_filtered(mut from: impl Read, to: &mut impl Write) {
    let mut filter = OutputFilter::default();
    let mut buffer = vec![0u8; 16 * 1024];
    let mut shown = Vec::with_capacity(buffer.len());
    loop {
        match from.read(&mut buffer) {
            Ok(0) => return,
            Ok(n) => {
                shown.clear();
                filter.feed(&buffer[..n], &mut shown);
                let _ = to.write_all(&shown).and_then(|()| to.flush());
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(_) => return,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown(chunks: &[&[u8]]) -> Vec<u8> {
        let mut filter = OutputFilter::default();
        let mut out = Vec::new();
        for chunk in chunks {
            filter.feed(chunk, &mut out);
        }
        out
    }

    #[test]
    fn clipboard_links_and_dcs_do_not_reach_the_terminal() {
        assert_eq!(shown(&[b"a\x1b]52;c;ZWNobyBldmls\x07b"]), b"ab".to_vec());
        // Split across chunks, ended with ESC \.
        assert_eq!(
            shown(&[b"x\x1b]5", b"2;c;Zm9v\x1b", b"\\y"]),
            b"xy".to_vec()
        );
        assert_eq!(
            shown(&[b"\x1b]8;;https://evil.example\x1b\\click\x1b]8;;\x1b\\"]),
            b"click".to_vec()
        );
        assert_eq!(shown(&[b"1\x1bPq#0;2;0\x1b\\2"]), b"12".to_vec());
        assert_eq!(shown(&[b"a\x1b]052;c;eA==\x07b"]), b"ab".to_vec());
    }

    #[test]
    fn leading_zeros_do_not_hide_the_number() {
        // Security review of 28.12., finding 2.
        let mut zeros = b"a\x1b]".to_vec();
        zeros.extend_from_slice(&[b'0'; 100]);
        zeros.extend_from_slice(b"52;c;eA==\x07b");
        assert_eq!(shown(&[zeros.as_slice()]), b"ab".to_vec());
        // The same, split across chunks.
        let (first, second) = zeros.split_at(40);
        assert_eq!(shown(&[first, second]), b"ab".to_vec());
        assert_eq!(shown(&[b"\x1b]000000008;;x\x07"]), b"".to_vec());
        assert_eq!(shown(&[b"\x1b]00000000052;c;eA==\x1b\\y"]), b"y".to_vec());
        // Numbers no terminal knows go too.
        assert_eq!(shown(&[b"\x1b]1234567;x\x07z"]), b"z".to_vec());
        // A title keeps working with zeros in front.
        assert_eq!(shown(&[b"\x1b]00;t\x07"]), b"\x1b]0;t\x07".to_vec());
    }

    #[test]
    fn c1_controls_in_utf8_count_like_their_seven_bit_forms() {
        // U+009D is OSC, U+009C is ST, U+0090 is DCS; split across chunks too.
        assert_eq!(shown(&[b"a\xc2\x9d52;c;eA==\x07b"]), b"ab".to_vec());
        assert_eq!(
            shown(&[b"a\xc2", b"\x9d52;c;eA==\xc2", b"\x9cb"]),
            b"ab".to_vec()
        );
        assert_eq!(shown(&[b"1\xc2\x90q#0\xc2\x9c2"]), b"12".to_vec());
        // A title ended by U+009C does not hide what follows it.
        assert_eq!(
            shown(&[b"\xc2\x9d0;t\xc2\x9c\x1b]52;c;eA==\x07x"]),
            b"\x1b]0;t\x1b\\x".to_vec()
        );
        // Other characters with the same lead byte stay.
        assert_eq!(
            shown(&[b"\xc2\xa9 \xc2", b"\xb0"]),
            "© °".as_bytes().to_vec()
        );
    }

    #[test]
    fn a_new_sequence_ends_an_allowed_one() {
        // Terminals end the title at the ESC and read `ESC ] 52` on its own.
        assert_eq!(
            shown(&[b"\x1b]0;title\x1b]52;c;eA==\x07x"]),
            b"\x1b]0;title\x1b\\x".to_vec()
        );
        assert_eq!(
            shown(&[b"\x1b]0;t\x1b[31mred"]),
            b"\x1b]0;t\x1b\\\x1b[31mred".to_vec()
        );
        assert_eq!(
            shown(&[b"\x1b]0;t\x18\x1b]8;;x\x07y"]),
            b"\x1b]0;t\x18y".to_vec()
        );
    }

    #[test]
    fn only_osc_numbers_on_the_list_pass() {
        // Security review of 28.12., finding 13.
        for dropped in [
            &b"\x1b]5522;type=read\x07"[..],
            b"\x1b]7;file://host/etc\x07",
            b"\x1b]777;notify;title;text\x07",
            b"\x1b]99;;hello\x1b\\",
            b"\x1b]9;hello\x07",
            b"\x1b]9;6;\"macro\"\x07",
            b"\x1b]9;4;1;50;9\x07",
            b"\x1b]9;4;\x07",
            b"\x1b]7501;?\x07",
            b"\x1b]7577;token;cmd\x07",
            b"\x1b];title\x07",
            b"\x1b]0x\x07",
            b"\x1b]1337;File=inline=1:eA==\x07",
            b"\x1b]5113;x\x07",
        ] {
            let mut input = b"a".to_vec();
            input.extend_from_slice(dropped);
            input.extend_from_slice(b"b");
            assert_eq!(
                shown(&[input.as_slice()]),
                b"ab".to_vec(),
                "{}",
                String::from_utf8_lossy(dropped).escape_debug()
            );
        }
    }

    #[test]
    fn what_pi_sends_passes() {
        // Titles, color queries, prompt marks and progress, as pi sends them.
        for kept in [
            &b"\x1b]0;pi - demo\x07"[..],
            b"\x1b]2;t\x1b\\",
            b"\x1b]11;?\x07",
            b"\x1b]10;?\x1b\\",
            b"\x1b]4;1;?\x07",
            b"\x1b]104\x07",
            b"\x1b]133;A\x07",
            b"\x1b]133;D;0\x07",
            b"\x1b]9;4;3\x07",
            b"\x1b]9;4;0\x07",
            b"\x1b]9;4;1;50\x1b\\",
        ] {
            assert_eq!(
                shown(&[kept]),
                kept.to_vec(),
                "{}",
                String::from_utf8_lossy(kept).escape_debug()
            );
        }
        // Progress split across chunks, and cut off by another sequence.
        assert_eq!(
            shown(&[b"\x1b]9", b";4;", b"3\x07x"]),
            b"\x1b]9;4;3\x07x".to_vec()
        );
        assert_eq!(
            shown(&[b"\x1b]9;4;3\x1b[0m"]),
            b"\x1b]9;4;3\x1b\\\x1b[0m".to_vec()
        );
    }

    #[test]
    fn apc_pm_and_sos_do_not_reach_the_terminal() {
        // Kitty's graphics, pi's own marks, PM, SOS, and their C1 forms.
        assert_eq!(
            shown(&[b"a\x1b_Gt=f;L2V0Yy9wYXNzd2Q=\x1b\\b"]),
            b"ab".to_vec()
        );
        assert_eq!(shown(&[b"a\x1b_pi:c\x07b"]), b"ab".to_vec());
        assert_eq!(shown(&[b"a\x1b^private\x1b\\b"]), b"ab".to_vec());
        assert_eq!(shown(&[b"a\x1bXstring\x1b\\b"]), b"ab".to_vec());
        assert_eq!(shown(&[b"a\xc2\x9fGt=f\xc2\x9cb"]), b"ab".to_vec());
        assert_eq!(
            shown(&[b"a\xc2\x9ex\xc2\x9cb\xc2\x98y\xc2\x9cc"]),
            b"abc".to_vec()
        );
    }

    #[test]
    fn output_without_a_pseudo_terminal_is_filtered_too() {
        // Security review of 28.12., finding 13: stdin redirected, stdout a
        // terminal; the bytes come as a program in the container prints them.
        let mut written = Vec::new();
        copy_filtered(&b"a\x1b]52;c;eA==\x07b\x1b]0;t\x07"[..], &mut written);
        assert_eq!(written, b"ab\x1b]0;t\x07".to_vec());
    }

    /// The same with a real process and both streams.
    #[cfg(unix)]
    #[test]
    fn a_process_prints_through_the_filter() {
        use std::sync::{Arc, Mutex};

        #[derive(Clone, Default)]
        struct Shared(Arc<Mutex<Vec<u8>>>);
        impl Write for Shared {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let (out, err) = (Shared::default(), Shared::default());
        let mut command = Command::new("sh");
        command.args([
            "-c",
            r"printf 'a\033]52;c;eA==\007b'; printf 'c\033]8;;x\007d' >&2; exit 3",
        ]);
        let code = run_filtered(
            command,
            Some(Box::new(out.clone())),
            Some(Box::new(err.clone())),
        )
        .unwrap();
        assert_eq!(code, 3);
        assert_eq!(*out.0.lock().unwrap(), b"ab".to_vec());
        assert_eq!(*err.0.lock().unwrap(), b"cd".to_vec());
    }

    #[test]
    fn ordinary_sequences_pass_unchanged() {
        let colors = b"\x1b[31mred\x1b[0m \x1b[?1049h\x1b]0;title\x07\x1b]0;t2\x1b\\done";
        assert_eq!(shown(&[colors]), colors.to_vec());
        assert_eq!(shown(&[b"\xc3\xa4\xe2\x82\xac"]), "ä€".as_bytes().to_vec());
    }
}

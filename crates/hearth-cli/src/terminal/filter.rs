//! Keeps escape sequences from the instance out of the user's terminal that
//! reach beyond the screen: OSC 52 sets the clipboard (a command pasted into
//! the next shell), OSC 8 makes links that say one thing and open another,
//! OSC 1337 and 5113 send files, DCS talks to the terminal itself (review of
//! 1.12., finding 25). Used by the relay on Windows (`session.rs`) and the
//! pseudo terminal on Linux and macOS (`unix.rs`, review of 3.12., finding
//! 10). Everything else passes unchanged, also across chunks.

/// The filter, fed with the instance's output chunk by chunk.
#[derive(Default)]
pub(crate) struct OutputFilter {
    state: FilterState,
    number: Vec<u8>,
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
    Drop,
    DropEsc,
}

/// OSC numbers that never reach the terminal.
const BLOCKED_OSC: &[&[u8]] = &[b"52", b"8", b"1337", b"5113"];

/// Digits an OSC number may have, leading zeros aside.
const MAX_OSC_DIGITS: usize = 6;

/// Bytes a dropped sequence may have before the filter gives up on it and
/// shows the rest as text (without its start it is harmless text then).
const MAX_DROPPED: usize = 1 << 20;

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
                // DCS and U+009C as ST, like their 7-bit forms; the filter
                // reads them as those.
                let seven_bit: &[u8] = match byte {
                    0x9d => b"\x1b]",
                    0x90 => b"\x1bP",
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
                b'P' => {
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
            OscNumber => {
                if BLOCKED_OSC.contains(&self.number.as_slice()) {
                    self.dropped = 0;
                    match byte {
                        BEL => Text,
                        ESC => DropEsc,
                        _ => Drop,
                    }
                } else {
                    out.extend_from_slice(&[ESC, b']']);
                    out.extend_from_slice(&self.number);
                    self.state = Keep;
                    self.step(byte, out)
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
}

#[cfg(test)]
mod tests {
    use super::OutputFilter;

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
    fn ordinary_sequences_pass_unchanged() {
        let colors = b"\x1b[31mred\x1b[0m \x1b[?1049h\x1b]0;title\x07\x1b]0;t2\x1b\\done";
        assert_eq!(shown(&[colors]), colors.to_vec());
        assert_eq!(shown(&[b"\xc3\xa4\xe2\x82\xac"]), "ä€".as_bytes().to_vec());
    }
}

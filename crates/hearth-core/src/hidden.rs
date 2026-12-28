//! Which characters change or hide what a person reads: one list for all
//! text hearth shows from an agent, a model or the browser.
//! `sync::sanitize` and the CLI's checks of program files from the
//! browser use it directly; the tray of `hearthd`, which does not link
//! hearth-core, includes this file by path. The web app keeps the same
//! lists as text (`apps/web/src/features/chat/hidden-text.ts`), and a test
//! compares the two (re-check 28.12., hint 6: the tray and the path check
//! had a shorter list than `sanitize`).
//!
//! Only `std` and no `crate::` paths, so `hearthd` can include it.

use std::cmp::Ordering;
use std::sync::OnceLock;

/// Format characters (direction marks, isolates and overrides, zero-width
/// characters, the byte order mark, the soft hyphen, annotation marks),
/// line and paragraph separators and the other default ignorables (the
/// combining grapheme joiner, Hangul fillers, Khmer vowels without a sound,
/// Mongolian selectors), as hex code points and inclusive ranges. All of
/// Unicode 17's `Cf`, `Zl` and `Zp` are in it, apart from the tags
/// ([`is_tag`]). Variation selectors are not: whether one hides anything
/// depends on what comes before it ([`is_invisible`]).
pub const INVISIBLE: &str = concat!(
    "00AD 034F 0600-0605 061C 06DD 070F 0890-0891 08E2 115F-1160 17B4-17B5 180B-180F ",
    "200B-200F 2028-202E 2060-206F 3164 FEFF FFA0 FFF0-FFFB 110BD 110CD 13430-1343F ",
    "1BCA0-1BCA3 1D173-1D17A E0080-E00FF E01F0-E0FFF",
);

/// Characters with an emoji and a text presentation, as hex code points
/// and inclusive ranges (`emoji-variation-sequences.txt` of Unicode 17).
/// Right after one of them a U+FE0E or U+FE0F picks how it looks
/// (`U+2764 U+FE0F`, the keycap `1 U+FE0F U+20E3`). Anywhere else a
/// variation selector changes nothing a person sees and can carry hidden
/// bytes, one per character of the text.
pub const VARIATION_BASES: &str = concat!(
    "0023 002A 0030-0039 00A9 00AE 203C 2049 2122 2139 2194-2199 21A9-21AA 231A-231B ",
    "2328 23CF 23E9-23F3 23F8-23FA 24C2 25AA-25AB 25B6 25C0 25FB-25FE 2600-2604 260E ",
    "2611 2614-2615 2618 261D 2620 2622-2623 2626 262A 262E-262F 2638-263A 2640 2642 ",
    "2648-2653 265F-2660 2663 2665-2666 2668 267B 267E-267F 2692-2697 2699 269B-269C ",
    "26A0-26A1 26A7 26AA-26AB 26B0-26B1 26BD-26BE 26C4-26C5 26C8 26CE-26CF 26D1 ",
    "26D3-26D4 26E9-26EA 26F0-26F5 26F7-26FA 26FD 2702 2705 2708-270D 270F 2712 2714 ",
    "2716 271D 2721 2728 2733-2734 2744 2747 274C 274E 2753-2755 2757 2763-2764 ",
    "2795-2797 27A1 27B0 27BF 2934-2935 2B05-2B07 2B1B-2B1C 2B50 2B55 3030 303D 3297 ",
    "3299 1F004 1F170-1F171 1F17E-1F17F 1F202 1F21A 1F22F 1F237 1F30D-1F30F 1F315 1F31C ",
    "1F321 1F324-1F32C 1F336 1F378 1F37D 1F393 1F396-1F397 1F399-1F39B 1F39E-1F39F 1F3A7 ",
    "1F3AC-1F3AE 1F3C2 1F3C4 1F3C6 1F3CA-1F3CE 1F3D4-1F3E0 1F3ED 1F3F3 1F3F5 1F3F7 1F408 ",
    "1F415 1F41F 1F426 1F43F 1F441-1F442 1F446-1F449 1F44D-1F44E 1F453 1F46A 1F47D 1F4A3 ",
    "1F4B0 1F4B3 1F4BB 1F4BF 1F4CB 1F4DA 1F4DF 1F4E4-1F4E6 1F4EA-1F4ED 1F4F7 1F4F9-1F4FB ",
    "1F4FD 1F508 1F50D 1F512-1F513 1F549-1F54A 1F550-1F567 1F56F-1F570 1F573-1F579 1F587 ",
    "1F58A-1F58D 1F590 1F5A5 1F5A8 1F5B1-1F5B2 1F5BC 1F5C2-1F5C4 1F5D1-1F5D3 1F5DC-1F5DE ",
    "1F5E1 1F5E3 1F5E8 1F5EF 1F5F3 1F5FA 1F610 1F687 1F68D 1F691 1F694 1F698 1F6AD 1F6B2 ",
    "1F6B9-1F6BA 1F6BC 1F6CB 1F6CD-1F6CF 1F6E0-1F6E5 1F6E9 1F6F0 1F6F3",
);

/// Unicode tag characters (U+E0000 to U+E007F): invisible, each stands for
/// one ASCII character.
pub fn is_tag(c: char) -> bool {
    ('\u{E0000}'..='\u{E007F}').contains(&c)
}

/// Variation selectors: U+FE00 to U+FE0F and the supplement (U+E0100 to
/// U+E01EF).
pub fn is_variation_selector(c: char) -> bool {
    ('\u{FE00}'..='\u{FE0F}').contains(&c) || ('\u{E0100}'..='\u{E01EF}').contains(&c)
}

/// Whether `c`, right after `previous` (`None` at the start of a text),
/// changes or hides what is shown: a character of [`INVISIBLE`], or a
/// variation selector, unless it is U+FE0E or U+FE0F right after a
/// character of [`VARIATION_BASES`]. Control characters and tags are left
/// to the caller, which shows them in its own way.
pub fn is_invisible(c: char, previous: Option<char>) -> bool {
    if is_variation_selector(c) {
        let picks_a_look = matches!(c, '\u{FE0E}' | '\u{FE0F}')
            && previous.is_some_and(|p| within(variation_bases(), p));
        return !picks_a_look;
    }
    within(invisible(), c)
}

/// Whether `c` after `previous` is anything a person does not see as it
/// is: a control character (line breaks and tabs included), a tag, or what
/// [`is_invisible`] marks.
pub fn hides(c: char, previous: Option<char>) -> bool {
    c.is_control() || is_tag(c) || is_invisible(c, previous)
}

/// The code point ranges of a list like [`INVISIBLE`], in its order.
/// Tokens that are no hex number or range are left out; a test makes sure
/// the lists have none.
pub fn ranges(list: &str) -> Vec<(u32, u32)> {
    list.split_whitespace()
        .filter_map(|token| {
            let (start, end) = token.split_once('-').unwrap_or((token, token));
            Some((
                u32::from_str_radix(start, 16).ok()?,
                u32::from_str_radix(end, 16).ok()?,
            ))
        })
        .collect()
}

fn invisible() -> &'static [(u32, u32)] {
    static RANGES: OnceLock<Vec<(u32, u32)>> = OnceLock::new();
    RANGES.get_or_init(|| ranges(INVISIBLE))
}

fn variation_bases() -> &'static [(u32, u32)] {
    static RANGES: OnceLock<Vec<(u32, u32)>> = OnceLock::new();
    RANGES.get_or_init(|| ranges(VARIATION_BASES))
}

/// Whether `c` lies in one of `ranges`, which are sorted and do not
/// overlap.
fn within(ranges: &[(u32, u32)], c: char) -> bool {
    let code = u32::from(c);
    ranges
        .binary_search_by(|&(start, end)| {
            if end < code {
                Ordering::Less
            } else if start > code {
                Ordering::Greater
            } else {
                Ordering::Equal
            }
        })
        .is_ok()
}

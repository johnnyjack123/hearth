/**
 * Characters that change what a person reads without being seen: control
 * characters, zero-width and direction marks, line and paragraph
 * separators, Unicode tags, the Hangul fillers that render as nothing and
 * variation selectors that pick no look. Text from the web, the model or
 * an agent shows them as code points (`RevealedText`), and the browser lets
 * nobody approve a command that has any (security review 1.12., finding
 * 13).
 */

/** A piece of text: plain, an invisible character, or text hidden in tag characters. */
export type RevealedPart = { type: 'text'; text: string } | { type: 'char'; code: string } | { type: 'tags'; text: string };

/**
 * Format characters (direction marks, isolates and overrides, zero-width
 * characters, the byte order mark, the soft hyphen, annotation marks),
 * line and paragraph separators and the other default ignorables, as hex
 * code points and inclusive ranges. The same list as `INVISIBLE` in
 * `crates/hearth-core/src/hidden.rs`, which hearth uses in the terminal,
 * the desktop app and the tray; a Rust test compares the two (re-check
 * 28.12., hint 6).
 */
const INVISIBLE = [
  '00AD 034F 0600-0605 061C 06DD 070F 0890-0891 08E2 115F-1160 17B4-17B5 180B-180F',
  '200B-200F 2028-202E 2060-206F 3164 FEFF FFA0 FFF0-FFFB 110BD 110CD 13430-1343F',
  '1BCA0-1BCA3 1D173-1D17A E0080-E00FF E01F0-E0FFF',
].join(' ');

/**
 * Characters with an emoji and a text presentation
 * (`emoji-variation-sequences.txt` of Unicode 17): only right after one of
 * them does U+FE0E or U+FE0F pick how it looks. Anywhere else a variation
 * selector shows nothing and can carry a hidden byte. The same list as
 * `VARIATION_BASES` in `hidden.rs`.
 */
const VARIATION_BASES = [
  '0023 002A 0030-0039 00A9 00AE 203C 2049 2122 2139 2194-2199 21A9-21AA 231A-231B',
  '2328 23CF 23E9-23F3 23F8-23FA 24C2 25AA-25AB 25B6 25C0 25FB-25FE 2600-2604 260E',
  '2611 2614-2615 2618 261D 2620 2622-2623 2626 262A 262E-262F 2638-263A 2640 2642',
  '2648-2653 265F-2660 2663 2665-2666 2668 267B 267E-267F 2692-2697 2699 269B-269C',
  '26A0-26A1 26A7 26AA-26AB 26B0-26B1 26BD-26BE 26C4-26C5 26C8 26CE-26CF 26D1',
  '26D3-26D4 26E9-26EA 26F0-26F5 26F7-26FA 26FD 2702 2705 2708-270D 270F 2712 2714',
  '2716 271D 2721 2728 2733-2734 2744 2747 274C 274E 2753-2755 2757 2763-2764',
  '2795-2797 27A1 27B0 27BF 2934-2935 2B05-2B07 2B1B-2B1C 2B50 2B55 3030 303D 3297',
  '3299 1F004 1F170-1F171 1F17E-1F17F 1F202 1F21A 1F22F 1F237 1F30D-1F30F 1F315 1F31C',
  '1F321 1F324-1F32C 1F336 1F378 1F37D 1F393 1F396-1F397 1F399-1F39B 1F39E-1F39F 1F3A7',
  '1F3AC-1F3AE 1F3C2 1F3C4 1F3C6 1F3CA-1F3CE 1F3D4-1F3E0 1F3ED 1F3F3 1F3F5 1F3F7 1F408',
  '1F415 1F41F 1F426 1F43F 1F441-1F442 1F446-1F449 1F44D-1F44E 1F453 1F46A 1F47D 1F4A3',
  '1F4B0 1F4B3 1F4BB 1F4BF 1F4CB 1F4DA 1F4DF 1F4E4-1F4E6 1F4EA-1F4ED 1F4F7 1F4F9-1F4FB',
  '1F4FD 1F508 1F50D 1F512-1F513 1F549-1F54A 1F550-1F567 1F56F-1F570 1F573-1F579 1F587',
  '1F58A-1F58D 1F590 1F5A5 1F5A8 1F5B1-1F5B2 1F5BC 1F5C2-1F5C4 1F5D1-1F5D3 1F5DC-1F5DE',
  '1F5E1 1F5E3 1F5E8 1F5EF 1F5F3 1F5FA 1F610 1F687 1F68D 1F691 1F694 1F698 1F6AD 1F6B2',
  '1F6B9-1F6BA 1F6BC 1F6CB 1F6CD-1F6CF 1F6E0-1F6E5 1F6E9 1F6F0 1F6F3',
].join(' ');

/**
 * Inclusive code point ranges of a list like {@link INVISIBLE}.
 *
 * @param list - Hex code points and ranges, separated by spaces.
 * @returns The ranges in the order of the list.
 */
function ranges(list: string): Array<[number, number]> {
  return list
    .split(' ')
    .filter((token) => token !== '')
    .map((token): [number, number] => {
      const [start = '', end = start] = token.split('-');
      return [Number.parseInt(start, 16), Number.parseInt(end, 16)];
    });
}

/**
 * A regular expression character class for `list`.
 *
 * @param list - Hex code points and ranges, as {@link INVISIBLE}.
 * @returns The class's content, without brackets.
 */
function characterClass(list: string): string {
  const escape = (code: number): string => `\\u{${code.toString(16)}}`;
  return ranges(list)
    .map(([start, end]) => (start === end ? escape(start) : `${escape(start)}-${escape(end)}`))
    .join('');
}

const BASES = ranges(VARIATION_BASES);

// Tag runs first, so they read as the ASCII text they spell; variation
// selectors are told apart afterwards, by what comes before them.
const HIDDEN = new RegExp(
  `([\\u{E0000}-\\u{E007F}]+)|([\\p{Cc}${characterClass(INVISIBLE)}\\u{FE00}-\\u{FE0F}\\u{E0100}-\\u{E01EF}])`,
  'gu',
);

/**
 * Whether a variation selector right after the character before it picks
 * how that character looks, rather than hiding a byte.
 *
 * @param selector - The variation selector.
 * @param text - The whole text.
 * @param index - Where the selector starts in `text`.
 * @returns True for U+FE0E or U+FE0F right after an emoji or symbol of
 *   {@link VARIATION_BASES}.
 */
function picksALook(selector: string, text: string, index: number): boolean {
  if (selector !== '\u{FE0E}' && selector !== '\u{FE0F}') {
    return false;
  }
  const before = Array.from(text.slice(Math.max(0, index - 2), index)).pop()?.codePointAt(0);
  if (before === undefined) {
    return false;
  }
  return BASES.some(([start, end]) => before >= start && before <= end);
}

/**
 * Splits text so invisible characters can be shown: each one as its code
 * point, a run of tag characters as the ASCII text it spells.
 *
 * @param text - Text from a finding, a command or a path.
 * @param options - `keep`: characters to leave as they are, e.g. the line
 *   breaks and tabs of a command that is shown with its lines.
 * @returns The parts in order.
 */
export function revealHidden(text: string, options: { keep?: string } = {}): RevealedPart[] {
  const parts: RevealedPart[] = [];
  let last = 0;
  for (const match of text.matchAll(HIDDEN)) {
    if (match[2] !== undefined && (options.keep?.includes(match[2]) || picksALook(match[2], text, match.index))) {
      continue;
    }
    if (match.index > last) {
      parts.push({ type: 'text', text: text.slice(last, match.index) });
    }
    if (match[1]) {
      const hidden = Array.from(match[1], (char) => (char.codePointAt(0) ?? 0) - 0xe0000)
        .filter((code) => code >= 0x20 && code < 0x7f)
        .map((code) => String.fromCharCode(code))
        .join('');
      parts.push({ type: 'tags', text: hidden });
    } else {
      const code = (match[2] ?? '').codePointAt(0) ?? 0;
      parts.push({ type: 'char', code: `U+${code.toString(16).toUpperCase().padStart(4, '0')}` });
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    parts.push({ type: 'text', text: text.slice(last) });
  }
  return parts;
}

/**
 * Text with invisible characters written out, for places that show plain
 * strings (a translated sentence with a name in it): each one as
 * `<U+XXXX>`, a run of tag characters as `<hidden: "…">`.
 *
 * @param text - A name or memory from a device or a model.
 * @returns The text, safe to show as it is.
 */
export function revealedString(text: string): string {
  return revealHidden(text)
    .map((part) => (part.type === 'text' ? part.text : part.type === 'tags' ? `<hidden: "${part.text}">` : `<${part.code}>`))
    .join('');
}

/**
 * Whether a command or path has characters a person cannot see as they
 * are. Line breaks and tabs do not count: a command shows its lines.
 *
 * @param text - The command or path.
 * @returns True if {@link revealHidden} would mark anything.
 */
export function hasHiddenCharacters(text: string): boolean {
  return revealHidden(text, { keep: '\n\t' }).some((part) => part.type !== 'text');
}

/**
 * The lines of a command as the shell runs them. Blank lines count: they
 * can push the part that runs out of sight.
 *
 * @param command - The command.
 * @returns At least 1.
 */
export function commandLines(command: string): number {
  return command.split('\n').length;
}

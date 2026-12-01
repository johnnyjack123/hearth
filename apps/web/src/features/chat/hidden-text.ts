/**
 * Characters that change what a person reads without being seen: control
 * characters, zero-width and direction marks, line and paragraph
 * separators, Unicode tags and the Hangul fillers that render as nothing.
 * Text from the web, the model or an agent shows them as code points
 * (`RevealedText`), and the browser lets nobody approve a command that has
 * any (security review 1.12., finding 13).
 */

/** A piece of text: plain, an invisible character, or text hidden in tag characters. */
export type RevealedPart = { type: 'text'; text: string } | { type: 'char'; code: string } | { type: 'tags'; text: string };

// Tag runs first, so they read as the ASCII text they spell.
const HIDDEN = /([\u{E0000}-\u{E007F}]+)|([\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{115F}\u{1160}\u{3164}\u{FFA0}])/gu;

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
    if (match[2] !== undefined && options.keep?.includes(match[2])) {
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

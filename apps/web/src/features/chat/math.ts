/** Opening line of a fenced code block: up to three spaces, then ``` or ~~~. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** A display formula alone on its lines: `\[ … \]`, possibly over several lines. */
const DISPLAY_BLOCK = /^([ \t]*)\\\[([\s\S]+?)\\\][ \t]*$/gm;

/** `\[ … \]` inside running text. */
const DISPLAY_INLINE = /\\\[([\s\S]+?)\\\]/g;

/** `\( … \)`. */
const INLINE = /\\\(([\s\S]+?)\\\)/g;

/**
 * Turns LaTeX's `\( … \)` and `\[ … \]` into the `$$ … $$` form the Markdown
 * renderer understands (remark-math). Many models write math that way
 * (DeepSeek does by default). A single `$` stays text on purpose, so amounts
 * like $5 are never read as formulas. Code blocks and inline code are left
 * as they are; an unclosed delimiter (still streaming) stays text until its
 * end arrives.
 *
 * @param markdown - Markdown of a reply.
 * @returns The same Markdown with those formulas in `$$` form.
 */
export function normalizeMath(markdown: string): string {
  if (!markdown.includes('\\(') && !markdown.includes('\\[')) {
    return markdown;
  }
  const out: string[] = [];
  let prose: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    if (prose.length > 0) {
      out.push(convert(prose.join('\n')));
      prose = [];
    }
  };
  for (const line of markdown.split('\n')) {
    const marker = FENCE.exec(line)?.[1];
    if (fence !== null) {
      out.push(line);
      // A fence closes with the same character, at least as long, alone.
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) {
        fence = null;
      }
      continue;
    }
    if (marker) {
      flush();
      fence = marker;
      out.push(line);
      continue;
    }
    prose.push(line);
  }
  flush();
  return out.join('\n');
}

/**
 * Converts the formulas of text without code blocks; inline code spans
 * (odd parts of the split) stay untouched.
 */
function convert(text: string): string {
  return text
    .split(/(`+[^`\n]*`+)/)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part
            .replace(DISPLAY_BLOCK, (_match, indent: string, body: string) => `${indent}$$\n${indent}${body.trim()}\n${indent}$$`)
            .replace(DISPLAY_INLINE, (_match, body: string) => `$$${body.trim()}$$`)
            .replace(INLINE, (_match, body: string) => `$$${body.trim()}$$`),
    )
    .join('');
}

/** A piece of quoted text: plain text, or a formula with its TeX. */
export type MathPiece = { text: string } | { tex: string; display: boolean };

/** `\( … \)`, `\[ … \]` or `$$ … $$`, the forms a quote carries formulas in. */
const FORMULA = /\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]|\$\$([\s\S]+?)\$\$/g;

/**
 * Splits plain text with formulas (a quoted passage, see `selection-text.ts`)
 * into text and formulas, in order. Unlike {@link normalizeMath} the text is
 * no Markdown: nothing else in it has a meaning.
 *
 * @param text - The text.
 * @returns Its pieces; empty text gives none.
 */
export function splitMath(text: string): MathPiece[] {
  const pieces: MathPiece[] = [];
  let at = 0;
  for (const match of text.matchAll(FORMULA)) {
    const tex = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (match.index > at) {
      pieces.push({ text: text.slice(at, match.index) });
    }
    pieces.push(tex ? { tex, display: match[1] === undefined } : { text: match[0] });
    at = match.index + match[0].length;
  }
  if (at < text.length) {
    pieces.push({ text: text.slice(at) });
  }
  return pieces;
}

/**
 * Bounds for KaTeX wherever it renders text from a model. KaTeX takes sizes
 * as written: `\rule{100000em}{100000em}` drew a box over the whole page.
 * Capped at 10 em (security review 1.12., finding 33).
 */
export const KATEX_LIMITS = { maxSize: 10, maxExpand: 100 } as const;

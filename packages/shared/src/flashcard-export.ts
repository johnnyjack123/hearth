/**
 * Flashcard decks as files for other programs: a text file Anki imports
 * (File → Import), a note for the Spaced Repetition plugin of Obsidian,
 * and a plain Markdown file anyone can read. Cards store formulas as
 * `\(…\)` and `\[…\]`, as the chat renders them; each format gets the
 * delimiters its program understands.
 */

/** A card as the exports read it. */
export interface ExportCard {
  front: string;
  back: string;
}

/** A fence that opens a code block: three or more backticks or tildes at the start of a line, in a quote too. */
const FENCE = /[ \t>]*(`{3,}|~{3,})([^\n]*)/y;

/** A run of backticks, or the end of a line, where a fence may follow. */
const NEXT = /`+|\n/g;

/** A run of backticks. */
const BACKTICKS = /`+/g;

/** A blank line, which ends a paragraph and so a code span. */
const BLANK_LINE = /\n[ \t>]*\n/;

/** Code in a text: a fenced block or a code span. */
interface CodeRange {
  start: number;
  end: number;
  block: boolean;
}

/**
 * Where code is in a text, about as CommonMark reads it: a fenced block
 * from a line of three or more backticks or tildes to a line of at least
 * as many of the same (or to the end), and a code span from a run of
 * backticks to the next run of exactly as many, across lines but not
 * across a blank line. Indented blocks are not code here.
 */
function codeRanges(text: string): CodeRange[] {
  const ranges: CodeRange[] = [];
  let index = 0;
  while (index < text.length) {
    if (index === 0 || text[index - 1] === '\n') {
      FENCE.lastIndex = index;
      const fence = FENCE.exec(text);
      const marks = fence?.[1];
      // Backticks in the info string make it a code span, not a fence.
      if (fence && marks && !(marks.startsWith('`') && fence[2]?.includes('`'))) {
        const closing = new RegExp(`\\n[ \\t>]*${marks[0] === '`' ? '`' : '~'}{${marks.length},}[ \\t]*(?=\\n|$)`, 'g');
        closing.lastIndex = FENCE.lastIndex;
        const end = closing.exec(text);
        const stop = end ? end.index + end[0].length : text.length;
        ranges.push({ start: index, end: stop, block: true });
        index = stop;
        continue;
      }
    }
    NEXT.lastIndex = index;
    const open = NEXT.exec(text);
    if (!open) {
      break;
    }
    const after = open.index + open[0].length;
    if (open[0] === '\n') {
      index = after;
      continue;
    }
    let close: RegExpExecArray | null = null;
    // An escaped backtick opens nothing.
    if (text[open.index - 1] !== '\\') {
      BACKTICKS.lastIndex = after;
      for (let next = BACKTICKS.exec(text); next; next = BACKTICKS.exec(text)) {
        if (next[0].length === open[0].length) {
          close = next;
          break;
        }
      }
    }
    if (close && !BLANK_LINE.test(text.slice(after, close.index))) {
      const stop = close.index + close[0].length;
      ranges.push({ start: open.index, end: stop, block: false });
      index = stop;
    } else {
      index = after;
    }
  }
  return ranges;
}

/** Splits text into code (fenced blocks, code spans) and the rest, and changes only the rest. */
function outsideCode(
  text: string,
  change: (prose: string) => string,
  inCode: (code: string, block: boolean) => string = (code) => code,
): string {
  let result = '';
  let at = 0;
  for (const { start, end, block } of codeRanges(text)) {
    result += change(text.slice(at, start)) + inCode(text.slice(start, end), block);
    at = end;
  }
  return result + change(text.slice(at));
}

/**
 * Formulas with dollar signs, as Obsidian and most Markdown programs read
 * them: `\(x\)` becomes `$x$`, `\[x\]` becomes `$$x$$`.
 *
 * @param text - A side of a card.
 * @returns The text with dollar formulas.
 */
export function withDollarMath(text: string): string {
  return outsideCode(text, (prose) =>
    prose
      .replace(/\\\[([\s\S]+?)\\\]/g, (_match, formula: string) => `$$${formula.trim()}$$`)
      .replace(/\\\(([\s\S]+?)\\\)/g, (_match, formula: string) => `$${formula.trim()}$`),
  );
}

/**
 * Formulas with backslash delimiters, as Anki's MathJax reads them: `$$x$$`
 * becomes `\[x\]`, `$x$` (no space inside the dollars, so prices stay)
 * becomes `\(x\)`.
 *
 * @param text - A side of a card.
 * @returns The text with backslash formulas.
 */
export function withBackslashMath(text: string): string {
  return outsideCode(text, (prose) =>
    prose
      .replace(/\$\$([\s\S]+?)\$\$/g, (_match, formula: string) => `\\[${formula.trim()}\\]`)
      .replace(/(?<!\$)\$(?![\s$])([^$\n]+?)(?<!\s)\$(?!\$)/g, (_match, formula: string) => `\\(${formula}\\)`),
  );
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * One side as an Anki field: HTML on one line, bold and code kept as markup.
 * No italics: a `*` in a formula would turn into one.
 */
function ankiField(text: string): string {
  const html = outsideCode(
    escapeHtml(withBackslashMath(text.trim())),
    (prose) => prose.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>'),
    (code, block) => {
      if (block) {
        const opening = /^[^\n]*\n?/.exec(code)?.[0] ?? '';
        return `<pre><code>${code.slice(opening.length).replace(/\n?[ \t>]*(?:`{3,}|~{3,})[ \t]*$/, '')}</code></pre>`;
      }
      const ticks = /^`+/.exec(code)?.[0].length ?? 1;
      const inner = code.slice(ticks, -ticks).replace(/\n/g, ' ');
      // CommonMark drops one space on each side, so a span can start with a backtick.
      return `<code>${/^ .* $/s.test(inner) && inner.trim() !== '' ? inner.slice(1, -1) : inner}</code>`;
    },
  );
  // A tab would start the next field, a line break the next card.
  return html.replace(/\t/g, '    ').replace(/\r?\n/g, '<br>');
}

/** One line without breaks or tabs, for headers and titles. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The deck as a text file for Anki's import: one note per line, front and
 * back separated by a tab, as HTML, into a deck named like this one. Anki
 * asks for the note type when importing (Basic, or "Einfach" in German).
 *
 * @param title - The deck's title, Anki's deck name.
 * @param cards - The cards.
 * @returns The file's text.
 */
export function toAnki(title: string, cards: readonly ExportCard[]): string {
  const header = ['#separator:tab', '#html:true', `#deck:${oneLine(title) || 'Hearth'}`, '#tags:hearth'];
  return `${[...header, ...cards.map((card) => `${ankiField(card.front)}\t${ankiField(card.back)}`)].join('\n')}\n`;
}

/**
 * A tag for Obsidian: letters, digits, `-` and `_`, as Obsidian allows them.
 *
 * @param title - The deck's title.
 * @returns The part after `#flashcards/`.
 */
export function deckTag(title: string): string {
  const tag = title
    .normalize('NFC')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  // A tag of digits only is no tag in Obsidian.
  return /\p{L}/u.test(tag) ? tag : `deck-${tag || 'hearth'}`;
}

/**
 * Text of a card that Obsidian shows but does not run. With the Dataview
 * plugin, code blocks marked `dataview` or `dataviewjs` run when the note
 * opens, and so does any code whose text starts with `=` or `$=`: inline,
 * fenced, indented or written as HTML. A model that wrote the cards could
 * have been told to plant such code (security review 28.12., hint 21).
 *
 * Such blocks become `text` blocks, and a backslash goes before `=` or `$=`
 * wherever code may start: after backticks, after a fence line, after
 * four spaces or a tab (an indented block, also in a list, quote or
 * footnote). In code it shows as it is; elsewhere Markdown reads `\=` as
 * `=`. It goes over the finished text, after the formulas got their
 * dollars: `\(= …\)` becomes `$= …$` there (re-check of the security
 * review 28.12., finding 3). `<code` written as HTML becomes text. The rules look at the text,
 * not at Markdown parsed by a second parser: one that saw a passage as
 * code where Obsidian does not would let it through. So they change more
 * than needed, never less: a formula with four spaces before an `=` gets
 * a backslash there, `<code` in code shows as `&lt;code`.
 *
 * @param text - A side of a card, or the deck's title.
 * @returns The text, defused.
 */
export function withoutQueries(text: string): string {
  return (
    text
      // Blocks the plugin runs by their language.
      .replace(/(`{3,}|~{3,})([ \t]*)dataview(?:js)?/gi, '$1$2text')
      // Code after backticks, also across lines and the `>` of a quote.
      .replace(/(`+)((?:\s|>)*)(?=\$?=)/g, '$1$2\\')
      // The first line of a fenced block, after its language.
      .replace(/((?:`{3,}|~{3,})[^\n]*\n)((?:\s|>)*)(?=\$?=)/g, '$1$2\\')
      // An indented code block, wherever its container puts it.
      .replace(/((?: {4}|\t)[^\S\n]*)(?=\$?=)/g, '$1\\')
      // HTML code elements, which the plugin reads too.
      .replace(/<(?=code[\s/>])/gi, '&lt;')
  );
}

/** One side of a card for the Spaced Repetition plugin: no blank lines (they end a card), no lone `?`. */
function srSide(text: string): string {
  return withoutQueries(withDollarMath(text.trim()))
    .replace(/\r?\n(\s*\r?\n)+/g, '\n')
    .split('\n')
    .map((line) => (/^\s*\?{1,2}\s*$/.test(line) ? line.replace('?', '\\?') : line.replace(/::/g, ':\\:')))
    .join('\n');
}

/**
 * The deck as a note for the Spaced Repetition plugin of Obsidian: tagged
 * `#flashcards/<title>`, so the plugin shows it as a deck; short cards as
 * `front::back`, longer ones with the front, a line `?`, the back.
 *
 * @param title - The deck's title.
 * @param cards - The cards.
 * @returns The note's text.
 */
export function toObsidianSr(title: string, cards: readonly ExportCard[]): string {
  const blocks = cards.map((card) => {
    const front = srSide(card.front);
    const back = srSide(card.back);
    return front.includes('\n') || back.includes('\n') ? `${front}\n?\n${back}` : `${front}::${back}`;
  });
  return `# ${withoutQueries(oneLine(title))}\n\n#flashcards/${deckTag(title)}\n\n${blocks.join('\n\n')}\n`;
}

/**
 * The deck as plain Markdown: frontmatter with the format's name, then each
 * card as a heading with its question and its answer below a label. Formulas
 * with dollar signs; Dataview queries defused like for Obsidian, which may
 * open the file too.
 *
 * @param title - The deck's title.
 * @param cards - The cards.
 * @param labels - Words for "card" and "answer" in the user's language.
 * @returns The file's text.
 */
export function toMarkdownDeck(title: string, cards: readonly ExportCard[], labels: { card: string; answer: string }): string {
  const front = ['---', `title: ${JSON.stringify(oneLine(title))}`, 'format: hearth-flashcards/1', `cards: ${cards.length}`, '---'];
  const body = cards.map(
    (card, index) =>
      `## ${labels.card} ${index + 1}\n\n${withoutQueries(withDollarMath(card.front.trim()))}\n\n**${labels.answer}:**\n\n${withoutQueries(withDollarMath(card.back.trim()))}`,
  );
  return `${front.join('\n')}\n\n# ${withoutQueries(oneLine(title))}\n\n${body.join('\n\n')}\n`;
}

/**
 * A file name for an exported deck.
 *
 * @param title - The deck's title.
 * @param extension - `txt` or `md`.
 * @returns Letters, digits, `-`, `_` and `.` only.
 */
export function deckFileName(title: string, extension: string): string {
  const base = title
    .normalize('NFKD')
    .replace(/[\u{0300}-\u{036f}]/gu, '')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return `${base || 'deck'}.${extension}`;
}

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

/** Splits text into code (fenced blocks, inline code) and the rest, and changes only the rest. */
function outsideCode(text: string, change: (prose: string) => string, inCode: (code: string) => string = (code) => code): string {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((piece, index) => (index % 2 === 1 ? inCode(piece) : change(piece)))
    .join('');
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
    (code) =>
      code.startsWith('```')
        ? `<pre><code>${code.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '')}</code></pre>`
        : `<code>${code.slice(1, -1)}</code>`,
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
 * `=`. `<code` written as HTML becomes text. The rules look at the text,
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
  return withDollarMath(withoutQueries(text.trim()))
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
      `## ${labels.card} ${index + 1}\n\n${withDollarMath(withoutQueries(card.front.trim()))}\n\n**${labels.answer}:**\n\n${withDollarMath(withoutQueries(card.back.trim()))}`,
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

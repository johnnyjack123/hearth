import type { SkillInput } from '@hearth/shared';
import { FLOW_TEMPLATES } from './flows.ts';

/** Languages the skills of a new account come in. */
export type SkillLang = 'de' | 'en';

const OBSIDIAN_DE: SkillInput = {
  name: 'obsidian-flow',
  description: 'Wenn der Nutzer eine Notiz für Obsidian oder einen Text als Markdown zum Kopieren möchte.',
  instructions: [
    '1. Gib die fertige Notiz vollständig in genau einem Codeblock mit der Sprache markdown aus, damit sie sich mit einem Klick kopieren lässt. Außerhalb des Codeblocks höchstens ein kurzer Satz davor.',
    '2. Enthält die Notiz selbst Codeblöcke, umschließe den äußeren Block mit vier Backticks (````markdown … ````), damit die inneren ihn nicht beenden.',
    '3. Halte dich an sauberes Markdown:',
    '   - eine Überschrift mit # als Titel, darunter ## und ###, ohne Ebenen zu überspringen',
    '   - eine Leerzeile vor und nach Überschriften, Listen, Tabellen, Zitaten und Codeblöcken',
    '   - Listen einheitlich mit -, Unterpunkte mit zwei Leerzeichen eingerückt; nummerierte Listen mit 1., 2., …',
    '   - Tabellen mit Kopfzeile und Trennzeile (| --- |), in jeder Zeile gleich viele Spalten',
    '   - kein HTML',
    '4. Formeln für Obsidian (MathJax):',
    '   - im Text zwischen einfachen Dollarzeichen, etwa $E = mc^2$, ohne Leerzeichen direkt nach dem ersten und vor dem zweiten $',
    '   - abgesetzte Formeln mit $$ auf einer eigenen Zeile davor und danach',
    '   - nie \\(…\\) oder \\[…\\]: Obsidian zeigt sie nicht als Formel. Das gilt in der Notiz auch dann, wenn sonst eine andere Schreibweise verlangt ist.',
    '   - nur gültiges LaTeX: zu jeder { die passende }, \\left und \\right paarweise, Brüche mit \\frac{…}{…}, Wurzeln mit \\sqrt{…}, Vektoren mit \\vec{…}, Malpunkt \\cdot, Text in Formeln mit \\text{…}, mehrzeilige Formeln in \\begin{aligned} … \\end{aligned} mit \\\\ am Zeilenende und & vor dem Gleichheitszeichen',
    '   - ein Dollarzeichen als Währung im Text als \\$',
    '5. Obsidian-Funktionen, wo sie passen:',
    '   - Frontmatter ganz oben zwischen zwei Zeilen ---, etwa tags: [mathe, vektoren], aliases und created: JJJJ-MM-TT',
    '   - Links auf andere Notizen als [[Notiz]] oder [[Notiz|Anzeigetext]]',
    '   - Callouts als > [!note], > [!tip], > [!warning] oder > [!example]',
    '   - Tags im Text als #tag ohne Leerzeichen',
    '6. Für Markdown ohne Obsidian gelten dieselben Regeln, aber ohne Frontmatter, [[Links]] und Callouts.',
  ].join('\n'),
};

const OBSIDIAN_EN: SkillInput = {
  name: 'obsidian-flow',
  description: 'When the user wants a note for Obsidian or a text as Markdown to copy.',
  instructions: [
    '1. Give the finished note whole in exactly one code block with the language markdown, so it copies with one click. Outside the code block at most one short sentence before it.',
    '2. If the note itself contains code blocks, fence the outer block with four backticks (````markdown … ````) so the inner ones do not end it.',
    '3. Keep to clean Markdown:',
    '   - one # heading as the title, ## and ### below it, without skipping levels',
    '   - a blank line before and after headings, lists, tables, quotes and code blocks',
    '   - lists with - throughout, sub-items indented by two spaces; numbered lists with 1., 2., …',
    '   - tables with a header row and a separator row (| --- |), the same number of columns in every row',
    '   - no HTML',
    '4. Formulas for Obsidian (MathJax):',
    '   - inline between single dollar signs, such as $E = mc^2$, without a space right after the first or before the second $',
    '   - display formulas with $$ on a line of its own before and after',
    '   - never \\(…\\) or \\[…\\]: Obsidian does not show them as formulas. This holds in the note even where another notation is asked for otherwise.',
    '   - valid LaTeX only: every { with its }, \\left and \\right in pairs, fractions with \\frac{…}{…}, roots with \\sqrt{…}, vectors with \\vec{…}, the dot \\cdot, text in formulas with \\text{…}, formulas over several lines in \\begin{aligned} … \\end{aligned} with \\\\ at the end of a line and & before the equals sign',
    '   - a dollar sign for money in the text as \\$',
    '5. Obsidian features where they fit:',
    '   - frontmatter at the very top between two lines ---, such as tags: [maths, vectors], aliases and created: YYYY-MM-DD',
    '   - links to other notes as [[Note]] or [[Note|shown text]]',
    '   - callouts as > [!note], > [!tip], > [!warning] or > [!example]',
    '   - tags in the text as #tag without spaces',
    '6. For Markdown without Obsidian the same rules hold, without frontmatter, [[links]] and callouts.',
  ].join('\n'),
};

/**
 * The language for built-in skills from a request's `Accept-Language`.
 *
 * @param header - The header, if any.
 * @returns German for a German browser, else English.
 */
export function skillLang(header: string | undefined): SkillLang {
  return header?.trim().toLowerCase().startsWith('de') ? 'de' : 'en';
}

/** A built-in skill in both languages; its key is its name. */
export interface SkillTemplate {
  /** Stable key, stored with the skills made from it. */
  key: string;
  /** German text. */
  de: SkillInput;
  /** English text. */
  en: SkillInput;
}

/**
 * The built-in skills, in the order a new account gets them. Every account
 * gets each once; a skill the user leaves unchanged follows its template
 * when it changes here (`services/skills.ts`).
 */
export const SKILL_TEMPLATES: SkillTemplate[] = [{ key: 'obsidian-flow', de: OBSIDIAN_DE, en: OBSIDIAN_EN }, ...FLOW_TEMPLATES];

/**
 * A template's text in a language.
 *
 * @param key - The template's key.
 * @param lang - `de` or `en`; anything else reads as English.
 * @returns The text, or undefined for a template that no longer exists.
 */
export function templateText(key: string, lang: string | null): SkillInput | undefined {
  const template = SKILL_TEMPLATES.find((item) => item.key === key);
  return template ? (lang === 'de' ? template.de : template.en) : undefined;
}

/**
 * The first built-in skill as accounts got it before templates were
 * tracked (19.12.2026): its name and the fingerprint of its text, so such
 * a skill is recognised and follows the template from then on.
 */
export const LEGACY_TEMPLATES: { key: string; lang: SkillLang; name: string; hash: string }[] = [
  { key: 'obsidian-flow', lang: 'de', name: 'Obsidian- und Markdown-Notizen', hash: 'f0dbc08d075bdc65' },
  { key: 'obsidian-flow', lang: 'en', name: 'Obsidian and Markdown notes', hash: 'c7d2aacec30e4ae4' },
];

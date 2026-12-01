import { describe, expect, it } from 'vitest';
import { htmlTitle, htmlToMarkdown, tidy } from '../src/webfetch/convert.ts';
import { PageConverter } from '../src/webfetch/converter.ts';
import { findInjections, injectionMarks } from '../src/webfetch/injection.ts';
import { splitSections } from '../src/webfetch/sections.ts';

/**
 * Pages and documents come from anyone. Patterns that backtrack over long
 * runs of one character took seconds to minutes on such input and blocked
 * the server (security review M5); these inputs must stay fast.
 */
const BIG = 1 << 20;

function timed<T>(work: () => T): { result: T; ms: number } {
  const started = performance.now();
  const result = work();
  return { result, ms: performance.now() - started };
}

describe('text handling on hostile input', () => {
  it('tidies a megabyte of spaces without a line break quickly', () => {
    const { result, ms } = timed(() => tidy(`a${' '.repeat(BIG)}b\nc   \n`));
    expect(ms).toBeLessThan(1_000);
    expect(result).toBe(`a${' '.repeat(BIG)}b\nc`);
  });

  it('finds the title among many unclosed title tags quickly', () => {
    const { result, ms } = timed(() => htmlTitle(`${'<title'.repeat(BIG / 6)}`));
    expect(ms).toBeLessThan(1_000);
    expect(result).toBeNull();
    expect(htmlTitle('<html><head><TITLE lang="de">Kaffee &amp; <b>Tee</b></title ></head>')).toBe('Kaffee & Tee');
    expect(htmlTitle(`<title>${'x'.repeat(5_000)}</title>`)).toBeNull();
  });

  it('drops scripts and styles, closed or not, quickly', () => {
    const { ms } = timed(() => htmlToMarkdown(`<p>Hallo</p>${'<script>'.repeat(BIG / 8)}`, new URL('https://example.com/')));
    expect(ms).toBeLessThan(2_000);
    const page = '<p>Vor</p><SCRIPT type="x">alert(1)</script ><style>p{}</style><p>Nach</p><svg><g/></svg><noscript>n</noscript>';
    expect(htmlToMarkdown(page, new URL('https://example.com/'))).toBe('Vor\n\nNach');
  });

  it('converts pages in a worker with a time limit, so the server keeps running (security review 1.12., finding 26)', async () => {
    const converter = new PageConverter({ timeoutMs: 1_000 });
    const base = new URL('https://example.com/');
    try {
      expect(await converter.convert('<h1>Kaffee</h1><p>Bohnen</p>', base, true)).toEqual({ markdown: '# Kaffee\n\nBohnen', mainContent: false });
      // turndown trims its result with a pattern that takes quadratic time
      // on long runs of whitespace, made of tags or of entities.
      for (const page of [`<p>x${'<br>'.repeat(BIG / 4)}y</p>`, `<table><tr><td>a${'&nbsp;'.repeat(BIG / 6)}b</td></tr></table>`]) {
        let ticks = 0;
        const timer = setInterval(() => {
          ticks += 1;
        }, 50);
        const started = performance.now();
        await expect(converter.convert(page, base, true)).rejects.toThrow(/^\[too_complex\]/);
        clearInterval(timer);
        expect(performance.now() - started).toBeLessThan(10_000);
        // The event loop went on meanwhile.
        expect(ticks).toBeGreaterThan(5);
      }
      // The next page gets a fresh worker.
      expect(await converter.convert('<p>Noch eine</p>', base, true)).toEqual({ markdown: 'Noch eine', mainContent: false });
    } finally {
      converter.close();
    }
    // Line breaks in a cell still become one space.
    expect(htmlToMarkdown('<table><tr><td><p>eins</p><p>zwei drei</p></td><td>x|y</td></tr></table>', base)).toBe(
      '| eins zwei drei | x\\|y |\n| --- | --- |',
    );
  });

  it('looks into comments that never end quickly (security review 1.12., finding 26)', () => {
    for (const page of ['<!--ai'.repeat(BIG / 6), `${'<!--'.repeat(BIG / 4)}`, `<!--${' ai '.repeat(BIG / 4)}`, `${'<!--x'.repeat(BIG / 10)}ai-->`]) {
      const { ms } = timed(() => findInjections(page));
      expect(ms, page.slice(0, 20)).toBeLessThan(1_000);
    }
    // A comment counts when the word is near both of its ends, as before.
    const near = `<!--${'x'.repeat(380)} note to the AI ${'y'.repeat(380)}-->`;
    const far = `<!--${'x'.repeat(420)} note to the AI ${'y'.repeat(420)}-->`;
    expect(findInjections(near).map((finding) => finding.kind)).toEqual(['addressed_to_ai', 'html_comment']);
    expect(findInjections(far).map((finding) => finding.kind)).toEqual(['addressed_to_ai']);
    expect(injectionMarks('a <!-- x --> b <!-- <!-- for the agent --> c')).toEqual([{ kind: 'html_comment', start: 15, end: 42 }]);
  });

  it('reads headings padded with spaces quickly', () => {
    const heading = `# Titel${' '.repeat(BIG / 4)}x`;
    const { ms } = timed(() => splitSections(`${heading}\n\nText`));
    expect(ms).toBeLessThan(1_000);
    expect(splitSections('# Titel ##\n\nText\n\n## Zweiter [Link](https://x.example) ¶\n\nMehr').map((section) => section.heading)).toEqual([
      'Titel',
      'Zweiter Link',
    ]);
  });
});

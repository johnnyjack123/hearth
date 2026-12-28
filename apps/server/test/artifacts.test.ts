import {
  type ArtifactSummary,
  type ConversationDetail,
  type ConversationSummary,
  deckFileName,
  deckTag,
  type Flashcard,
  type FlashcardDeck,
  type ProviderCredential,
  toAnki,
  toMarkdownDeck,
  toObsidianSr,
  withBackslashMath,
  withDollarMath,
  withoutQueries,
} from '@hearth/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/services/conversations.ts';
import { createScriptedLlm, createTestServer, DIALECTS, ORIGIN, readChunks, type Step, type TestServer } from './helpers.ts';

describe('flashcard exports', () => {
  const cards = [
    { front: 'Was ist \\(\\vec v\\)?', back: 'Ein Vektor mit Betrag \\(|\\vec v|\\).' },
    { front: 'Satz des Pythagoras', back: 'Für ein rechtwinkliges Dreieick gilt\n\n\\[a^2 + b^2 = c^2\\]\n\nmit **c** als Hypotenuse.' },
    { front: 'HTML <b> & "Zitat"\tmit Tab', back: 'Code: `a < b` und\n```js\nx::y\n```' },
  ];

  it('turn formulas into the delimiters each program reads', () => {
    expect(withDollarMath('A \\(x^2\\) und \\[ y \\] und `\\(code\\)`')).toBe('A $x^2$ und $$y$$ und `\\(code\\)`');
    expect(withBackslashMath('A $x^2$, $$y$$ und 5 $ bis 6 $')).toBe('A \\(x^2\\), \\[y\\] und 5 $ bis 6 $');
  });

  it('write a text file Anki imports: a note per line, HTML, the deck by name', () => {
    const lines = toAnki('Mathe\tGrundlagen', cards).trimEnd().split('\n');
    expect(lines.slice(0, 4)).toEqual(['#separator:tab', '#html:true', '#deck:Mathe Grundlagen', '#tags:hearth']);
    expect(lines).toHaveLength(7);
    expect(lines[4]).toBe('Was ist \\(\\vec v\\)?\tEin Vektor mit Betrag \\(|\\vec v|\\).');
    expect(lines[5]).toBe(
      'Satz des Pythagoras\tFür ein rechtwinkliges Dreieick gilt<br><br>\\[a^2 + b^2 = c^2\\]<br><br>mit <b>c</b> als Hypotenuse.',
    );
    // Every field has exactly one tab between front and back.
    expect(lines.slice(4).every((line) => line.split('\t').length === 2)).toBe(true);
    expect(lines[6]).toBe('HTML &lt;b&gt; &amp; &quot;Zitat&quot;    mit Tab\tCode: <code>a &lt; b</code> und<br><pre><code>x::y</code></pre>');
  });

  it('write a note the Spaced Repetition plugin of Obsidian reads as a deck', () => {
    const note = toObsidianSr('Mathe: Grundlagen 1', cards);
    expect(note.startsWith('# Mathe: Grundlagen 1\n\n#flashcards/Mathe-Grundlagen-1\n\n')).toBe(true);
    const blocks = note.trimEnd().split('\n\n').slice(2);
    // A card ends at a blank line: none inside a card.
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toBe('Was ist $\\vec v$?::Ein Vektor mit Betrag $|\\vec v|$.');
    expect(blocks[1]).toBe('Satz des Pythagoras\n?\nFür ein rechtwinkliges Dreieick gilt\n$$a^2 + b^2 = c^2$$\nmit **c** als Hypotenuse.');
    // "::" would split a line card.
    expect(blocks[2]).toContain('x:\\:y');
    expect(deckTag('2024')).toBe('deck-2024');
    expect(deckTag('Übersetzen à la carte')).toBe('Übersetzen-à-la-carte');
  });

  it('write plain Markdown with its format in the frontmatter', () => {
    const text = toMarkdownDeck('Vektoren', cards.slice(0, 1), { card: 'Karte', answer: 'Antwort' });
    expect(text).toBe(
      '---\ntitle: "Vektoren"\nformat: hearth-flashcards/1\ncards: 1\n---\n\n# Vektoren\n\n## Karte 1\n\nWas ist $\\vec v$?\n\n**Antwort:**\n\nEin Vektor mit Betrag $|\\vec v|$.\n',
    );
    expect(deckFileName('Mathe: Grundlagen', 'txt')).toBe('Mathe-Grundlagen.txt');
  });

  it('show Dataview queries in the Obsidian and Markdown exports instead of running them (security review 28.12., hint 21)', () => {
    // Blocks the plugin runs by their language.
    expect(withoutQueries('```dataviewjs\ndv.pages()\n```')).toBe('```text\ndv.pages()\n```');
    expect(withoutQueries('~~~ DataView\nLIST\n~~~')).toBe('~~~ text\nLIST\n~~~');
    // Code starting with = or $=: inline, across lines in a quote, fenced, indented, as HTML.
    expect(withoutQueries('Name: `= this.file.name`, Zahl: `$= dv.pages().length`')).toBe('Name: `\\= this.file.name`, Zahl: `\\$= dv.pages().length`');
    expect(withoutQueries('> `\n> = this.file.name`')).toBe('> `\n> \\= this.file.name`');
    expect(withoutQueries('```js\n\n$= dv.pages()\n```')).toBe('```js\n\n\\$= dv.pages()\n```');
    expect(withoutQueries('Text\n\n    = this.file.name')).toBe('Text\n\n    \\= this.file.name');
    expect(withoutQueries('- Punkt\n\n      $= dv.pages()')).toBe('- Punkt\n\n      \\$= dv.pages()');
    expect(withoutQueries('-     $= dv.pages()')).toBe('-     \\$= dv.pages()');
    expect(withoutQueries('<code>= 1</code> und <CODE class="x"><b></b>$= 2</CODE>')).toBe('&lt;code>= 1</code> und &lt;CODE class="x"><b></b>$= 2</CODE>');
    // Ordinary cards stay as they are.
    for (const card of cards) {
      expect(withoutQueries(card.front)).toBe(card.front);
      expect(withoutQueries(card.back)).toBe(card.back);
    }
    expect(withoutQueries('Es gilt \\(a = b\\), `x == y` und ```js\nconst a = 1;\n```')).toBe('Es gilt \\(a = b\\), `x == y` und ```js\nconst a = 1;\n```');

    // Both exports for Obsidian go through it, titles too.
    const planted = [{ front: '`= this.file.name`', back: '```dataview\nLIST\n```' }];
    expect(toObsidianSr('Abfragen `$= dv.pages()`', planted)).toBe(
      '# Abfragen `\\$= dv.pages()`\n\n#flashcards/Abfragen-dvpages\n\n`\\= this.file.name`\n?\n```text\nLIST\n```\n',
    );
    expect(toMarkdownDeck('Abfragen', [{ front: '`$= dv.pages()`', back: 'Liste:\n\n    = this.file.name' }], { card: 'Karte', answer: 'Antwort' })).toBe(
      '---\ntitle: "Abfragen"\nformat: hearth-flashcards/1\ncards: 1\n---\n\n# Abfragen\n\n## Karte 1\n\n`\\$= dv.pages()`\n\n**Antwort:**\n\nListe:\n\n    \\= this.file.name\n',
    );
  });

  it('defuse Dataview code that turning formulas into dollars would make (re-check of the security review 28.12., finding 3)', () => {
    // Code Dataview would run: after backticks, a fence line or an indent, text starting with = or $=.
    const runnable = /(?:`+|(?:`{3,}|~{3,})[^\n]*\n|(?:^|\n)(?: {4}|\t))(?:\s|>)*\$?=/;
    const planted = [
      '``\\(= dv.paragraph("x"); var a\\)``',
      '`\n\\(= dv.paragraph("x")\\)`',
      '~~~\n\\(= dv.paragraph("x")\\)\n~~~',
      'Text\n\n    \\(= dv.paragraph("x")\\)',
    ];
    for (const text of planted) {
      const cards = [{ front: text, back: text }];
      expect(toObsidianSr('Karten', cards)).not.toMatch(runnable);
      expect(toMarkdownDeck('Karten', cards, { card: 'Karte', answer: 'Antwort' })).not.toMatch(runnable);
    }
    expect(toObsidianSr('Karten', [{ front: planted[0] as string, back: 'x' }])).toContain('``\\(= dv.paragraph("x"); var a\\)``::x');

    // Formulas in code of any kind stay as written.
    expect(withDollarMath('``\\(x\\)`` und `a\n\\(y\\)` und\n~~~\n\\(z\\)\n~~~\nund \\(w\\)')).toBe('``\\(x\\)`` und `a\n\\(y\\)` und\n~~~\n\\(z\\)\n~~~\nund $w$');
    // A run of backticks ends only at a run as long, and never past a blank line.
    expect(withDollarMath('`` a ` \\(x\\)`` \\(y\\)')).toBe('`` a ` \\(x\\)`` $y$');
    expect(withDollarMath('`a\n\n\\(x\\)`')).toBe('`a\n\n$x$`');
    // Anki shows such code as code.
    expect(toAnki('Karten', [{ front: '`` a ` b ``', back: '~~~\nx < y\n~~~' }]).trimEnd().split('\n')[4]).toBe(
      '<code>a ` b</code>\t<pre><code>x &lt; y</code></pre>',
    );
  });
});

describe.each(DIALECTS)('flashcard decks on %s', (kind) => {
  let server: TestServer;
  let llm: ReturnType<typeof createScriptedLlm>;
  let script: Step[] = [];
  let cookie: string;
  let credential: ProviderCredential;

  beforeEach(async () => {
    llm = createScriptedLlm(() => script);
    server = await createTestServer(kind, { llm });
    cookie = await server.signUp('alice@example.com');
    credential = (await (
      await server.request('POST', '/api/providers', { cookie, body: { kind: 'openai', label: 'Work', apiKey: 'sk-test-0123456789abcdef' } })
    ).json()) as ProviderCredential;
  });

  afterEach(async () => {
    await server.close();
  });

  async function newChat(): Promise<string> {
    return ((await (await server.request('POST', '/api/conversations', { cookie, body: {} })).json()) as ConversationSummary).id;
  }

  async function chat(conversationId: string, text: string) {
    const response = await server.app.request(`/api/conversations/${conversationId}/chat`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: { id: `m-${Math.random().toString(36).slice(2)}`, role: 'user', parts: [{ type: 'text', text }] },
        credentialId: credential.id,
        modelId: 'mock-1',
      }),
    });
    expect(response.status).toBe(200);
    return readChunks(response);
  }

  async function artifacts(as = cookie): Promise<ArtifactSummary[]> {
    return (await (await server.request('GET', '/api/artifacts', { cookie: as })).json()) as ArtifactSummary[];
  }

  async function deck(id: string): Promise<FlashcardDeck> {
    return (await (await server.request('GET', `/api/artifacts/${id}`, { cookie })).json()) as FlashcardDeck;
  }

  const vectors = [
    { front: 'Was ist ein Vektor?', back: 'Eine Größe mit Betrag und Richtung.' },
    { front: 'Betrag von \\((3, 4)\\)?', back: '\\(5\\)' },
  ];

  it('save the deck a chat model writes, and let the user study, edit and delete it', async () => {
    const id = await newChat();
    script = [{ tool: 'flashcards', input: { title: 'Vektoren', cards: vectors } }, { text: 'Zwei Karten zu Vektoren.' }];
    await chat(id, 'Mach mir Lernkarten zu Vektoren.');
    expect(llm.calls[0]?.tools).toContain('flashcards');
    expect(llm.calls[0]?.system).toContain('flashcards tool');
    expect(JSON.stringify(llm.calls[1]?.prompt)).toContain('Saved the deck \\"Vektoren\\" with 2 cards');

    const [summary] = await artifacts();
    expect(summary).toMatchObject({ kind: 'flashcards', title: 'Vektoren', conversationId: id, count: 2, learned: 0 });
    const detail = (await (await server.request('GET', `/api/conversations/${id}`, { cookie })).json()) as ConversationDetail<ChatMessage>;
    const part = detail.messages[1]?.parts.find((candidate) => candidate.type === 'tool-flashcards') as { output?: { deck: string } } | undefined;
    expect(part?.output?.deck).toBe(summary?.id);

    // Studying: knew it moves a card up, did not know sets it back.
    const saved = await deck(summary?.id ?? '');
    const first = saved.cards[0] as Flashcard;
    for (const known of [true, true, false, true]) {
      await server.request('POST', `/api/artifacts/${saved.id}/review`, { cookie, body: { card: first.id, known } });
    }
    expect((await deck(saved.id)).cards[0]).toMatchObject({ id: first.id, box: 1 });
    expect((await server.request('POST', `/api/artifacts/${saved.id}/review`, { cookie, body: { card: 'nope', known: true } })).status).toBe(404);

    // Edited by hand: a kept card keeps its progress, a new one starts at 0.
    const edited = (await (
      await server.request('PATCH', `/api/artifacts/${saved.id}`, {
        cookie,
        body: { title: 'Vektoren (Grundlagen)', cards: [{ id: first.id, front: 'Was ist ein Vektor? (neu)', back: first.back }, { front: 'Neu', back: 'Ja' }] },
      })
    ).json()) as FlashcardDeck;
    expect(edited.title).toBe('Vektoren (Grundlagen)');
    expect(edited.cards.map((card) => [card.front, card.box])).toEqual([
      ['Was ist ein Vektor? (neu)', 1],
      ['Neu', 0],
    ]);
    expect((await (await server.request('POST', `/api/artifacts/${saved.id}/reset`, { cookie })).json()) as FlashcardDeck).toMatchObject({
      cards: [{ box: 0 }, { box: 0 }],
    });

    // Nobody else sees it.
    const bob = await server.signUp('bob@example.com');
    expect(await artifacts(bob)).toEqual([]);
    expect((await server.request('GET', `/api/artifacts/${saved.id}`, { cookie: bob })).status).toBe(404);
    expect((await server.request('DELETE', `/api/artifacts/${saved.id}`, { cookie: bob })).status).toBe(404);

    // The deck outlives its chat.
    expect((await server.request('DELETE', `/api/conversations/${id}`, { cookie })).status).toBe(204);
    expect((await artifacts())[0]).toMatchObject({ id: saved.id, conversationId: null });
    expect((await server.request('DELETE', `/api/artifacts/${saved.id}`, { cookie })).status).toBe(204);
    expect(await artifacts()).toEqual([]);
  });

  it('let the model replace a deck of its own chat only, keeping what the user learned', async () => {
    const id = await newChat();
    script = [{ tool: 'flashcards', input: { title: 'Vektoren', cards: vectors } }, { text: 'Fertig.' }];
    await chat(id, 'Lernkarten bitte.');
    const [summary] = await artifacts();
    const saved = await deck(summary?.id ?? '');
    await server.request('POST', `/api/artifacts/${saved.id}/review`, { cookie, body: { card: saved.cards[1]?.id, known: true } });

    script = [{ tool: 'flashcards', input: { title: 'Vektoren', cards: [...vectors, { front: 'Skalarprodukt?', back: '\\(a \\cdot b\\)' }], deck: saved.id } }, { text: 'Ergänzt.' }];
    await chat(id, 'Noch eine Karte zum Skalarprodukt.');
    const replaced = await deck(saved.id);
    expect(replaced.cards.map((card) => card.box)).toEqual([0, 1, 0]);
    expect(await artifacts()).toHaveLength(1);

    // Another chat cannot touch it.
    const other = await newChat();
    script = [{ tool: 'flashcards', input: { title: 'Fremd', cards: vectors, deck: saved.id } }, { text: 'Ok.' }];
    const chunks = await chat(other, 'Ändere den Stapel.');
    expect(JSON.stringify(chunks)).toContain(`There is no deck \\"${saved.id}\\" from this chat`);
    expect((await deck(saved.id)).title).toBe('Vektoren');
  });

  it('leave the tool out when the user switched it off, and turn earlier calls into text', async () => {
    const id = await newChat();
    script = [{ tool: 'flashcards', input: { title: 'Vektoren', cards: vectors } }, { text: 'Fertig.' }];
    await chat(id, 'Lernkarten bitte.');
    expect((await server.request('PATCH', '/api/features', { cookie, body: { flashcards: false } })).status).toBe(200);
    script = [{ text: 'Ok.' }];
    await chat(id, 'Und jetzt?');
    expect(llm.calls.at(-1)?.tools).not.toContain('flashcards');
    expect(JSON.stringify(llm.calls.at(-1)?.prompt)).toContain('[Earlier, flashcards: Saved the deck');
  });
});

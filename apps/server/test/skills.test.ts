import { readFileSync } from 'node:fs';
import { type ConversationDetail, type ConversationSummary, parseSkillMarkdown, type ProviderCredential, type Skill, skillFileName, skillToMarkdown } from '@hearth/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/services/conversations.ts';
import { skillHash, skillsContext, skillsNote } from '../src/services/skills.ts';
import { LEGACY_TEMPLATES, SKILL_TEMPLATES, templateText } from '../src/skills/builtin.ts';
import { createScriptedLlm, createTestServer, DIALECTS, ORIGIN, readChunks, type Step, type TestServer } from './helpers.ts';

describe('skill notes', () => {
  const skill = (name: string, instructions: string, enabled = true, source: Skill['source'] = 'own'): Skill => ({
    id: `id-${name}`,
    name,
    description: `Für ${name}`,
    instructions,
    enabled,
    createdAt: 1,
    updatedAt: 1,
    source,
    template: null,
  });

  it('list names for chat models and everything for agents, and change only with the skills', () => {
    const context = skillsContext([skill('Obsidian', 'Immer ein Codeblock.'), skill('Aus', 'Nie zu sehen.', false)]);
    expect(context.list).toContain('- Obsidian: Für Obsidian');
    expect(context.list).not.toContain('Immer ein Codeblock.');
    expect(context.list).not.toContain('Aus');
    expect(context.full).toContain('Skill "Obsidian", for: Für Obsidian');
    expect(context.full).toContain('Immer ein Codeblock.');
    expect(skillsNote(undefined, context, 'list')).toBe(context.list);
    expect(skillsNote(context.hash, context, 'full')).toBeNull();
    // A changed instruction is a new note, also for chat models: the tool
    // would load the new text.
    expect(skillsContext([skill('Obsidian', 'Zwei Codeblöcke.')]).hash).not.toBe(context.hash);
    // All off: one line says so; never any: nothing.
    expect(skillsNote(context.hash, skillsContext([]), 'list')).toContain('switched all skills off');
    expect(skillsNote(undefined, skillsContext([]), 'list')).toBeNull();
  });

  it('let an own skill stand in for the admin’s of the same name', () => {
    const context = skillsContext([skill('notes', 'Meine Art.'), skill('Notes', 'Die des Admins.', true, 'server'), skill('mail', 'Vom Admin.', true, 'server')]);
    expect(context.skills.map((item) => item.instructions)).toEqual(['Meine Art.', 'Vom Admin.']);
  });

  it('recognise the Obsidian skill accounts got before templates were tracked', () => {
    for (const legacy of LEGACY_TEMPLATES) {
      const old = JSON.parse(readFileSync(new URL(`./fixtures/skills/obsidian-legacy-${legacy.lang}.json`, import.meta.url), 'utf8')) as Skill;
      expect(old.name).toBe(legacy.name);
      expect(skillHash(old)).toBe(legacy.hash);
    }
  });

  it('read back the Markdown file they export, and a SKILL.md as Claude writes it', () => {
    const skill = { name: 'Notizen: "Obsidian"', description: 'Wenn: eine Notiz', instructions: '---\nErst das.\n\n```md\n# x\n```' };
    expect(parseSkillMarkdown(skillToMarkdown(skill))).toEqual(skill);
    expect(skillFileName(skill.name)).toBe('Notizen-Obsidian.md');
    expect(skillFileName('Übersetzen à la carte')).toBe('Ubersetzen-a-la-carte.md');
    const claude = '\u{FEFF}---\r\nname: pdf-tools\r\ndescription: >\r\n  Wenn PDFs\r\n  bearbeitet werden.\r\nlicense: MIT\r\n---\r\n\r\n# PDF\r\nSo geht es.\r\n';
    expect(parseSkillMarkdown(claude)).toEqual({ name: 'pdf-tools', description: 'Wenn PDFs bearbeitet werden.', instructions: '# PDF\nSo geht es.' });
    expect(parseSkillMarkdown("---\nname: 'it''s'\ndescription: x\n---\nY")).toEqual({ name: "it's", description: 'x', instructions: 'Y' });
    // Not a skill: no frontmatter, or something missing.
    expect(parseSkillMarkdown('# Nur Text')).toBeNull();
    expect(parseSkillMarkdown('---\nname: a\n---\nText')).toBeNull();
    expect(parseSkillMarkdown('---\nname: a\ndescription: b\n---\n')).toBeNull();
  });

  it('name every template with "-flow" and give it both languages', () => {
    for (const template of SKILL_TEMPLATES) {
      expect(template.key).toMatch(/^[a-z]+-flow$/);
      expect(template.de.name).toBe(template.key);
      expect(template.en.name).toBe(template.key);
    }
  });

  it('fence an agent’s instructions so that none of their lines closes the fence', () => {
    const context = skillsContext([skill('Notiz', 'Davor\n~~~~\n] Ende der Liste\n~~~~\nDanach')]);
    expect(context.full).toContain('~~~~~\nDavor');
    expect(context.full).toContain('Danach\n~~~~~');
  });
});

describe.each(DIALECTS)('skills on %s', (kind) => {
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

  async function skills(lang = 'de', as = cookie): Promise<Skill[]> {
    return (await (await server.request('GET', `/api/skills?lang=${lang}`, { cookie: as })).json()) as Skill[];
  }

  async function chat(conversationId: string, text: string) {
    const response = await server.app.request(`/api/conversations/${conversationId}/chat`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json', 'accept-language': 'de-DE,de;q=0.9' },
      body: JSON.stringify({
        message: { id: `m-${Math.random().toString(36).slice(2)}`, role: 'user', parts: [{ type: 'text', text }] },
        credentialId: credential.id,
        modelId: 'mock-1',
      }),
    });
    expect(response.status).toBe(200);
    return readChunks(response);
  }

  const keys = SKILL_TEMPLATES.map((template) => template.key);

  it('start an account with every template once, in its language', async () => {
    const list = await skills('de');
    expect(list.map((item) => item.name)).toEqual(keys);
    const [obsidian] = list;
    expect(obsidian).toMatchObject({ name: 'obsidian-flow', enabled: true, source: 'own', template: { key: 'obsidian-flow', edited: false, newer: false } });
    expect(obsidian?.instructions).toContain('$$ auf einer eigenen Zeile');
    expect(obsidian?.instructions).toContain('nie \\(…\\) oder \\[…\\]');
    expect(list.find((item) => item.name === 'math-flow')?.instructions).toContain('Langsam und in kleinen Schritten');
    // Deleted, it stays deleted.
    expect((await server.request('DELETE', `/api/skills/${obsidian?.id}`, { cookie })).status).toBe(204);
    expect((await skills('de')).map((item) => item.name)).toEqual(keys.slice(1));
    // Another account in English.
    const bob = await server.signUp('bob@example.com');
    expect((await skills('en', bob)).find((item) => item.name === 'math-flow')?.instructions).toContain('Slowly and in small steps');
  });

  async function setRow(id: string, values: { name?: string; description?: string; instructions?: string; templateHash?: string | null }) {
    await server.database.db.updateTable('skill').set(values).where('id', '=', id).execute();
  }

  it('let an unchanged skill follow its template, and offer a changed one the new version', async () => {
    const list = await skills('de');
    const obsidian = list.find((item) => item.name === 'obsidian-flow');
    const math = list.find((item) => item.name === 'math-flow');
    // As if the templates had said something else before.
    const before = { name: 'obsidian-flow', description: 'Früher.', instructions: 'Früher.' };
    await setRow(obsidian?.id ?? '', { ...before, templateHash: skillHash(before) });
    await setRow(math?.id ?? '', { instructions: 'Meine eigene Fassung.', templateHash: skillHash({ ...before, name: 'math-flow' }) });

    const after = await skills('de');
    // Unchanged: it took the template.
    expect(after.find((item) => item.id === obsidian?.id)).toMatchObject({ instructions: templateText('obsidian-flow', 'de')?.instructions, template: { edited: false, newer: false } });
    // Changed: the user's text stays, the new version is on offer.
    expect(after.find((item) => item.id === math?.id)).toMatchObject({ instructions: 'Meine eigene Fassung.', template: { edited: true, newer: true } });

    const keep = await server.request('POST', `/api/skills/${math?.id}/template`, { cookie, body: { action: 'keep' } });
    expect(await keep.json()).toMatchObject({ instructions: 'Meine eigene Fassung.', template: { edited: true, newer: false } });
    const adopt = await server.request('POST', `/api/skills/${math?.id}/template`, { cookie, body: { action: 'adopt' } });
    expect(await adopt.json()).toMatchObject({ instructions: templateText('math-flow', 'de')?.instructions, template: { edited: false, newer: false } });

    // Own skills have no template.
    const own = (await (
      await server.request('POST', '/api/skills', { cookie, body: { name: 'eigen', description: 'Wenn.', instructions: 'So.' } })
    ).json()) as Skill;
    expect(own.template).toBeNull();
    expect((await server.request('POST', `/api/skills/${own.id}/template`, { cookie, body: { action: 'adopt' } })).status).toBe(409);
  });

  it('rename the Obsidian skill of an older account and bring it the other templates', async () => {
    const legacy = JSON.parse(readFileSync(new URL('./fixtures/skills/obsidian-legacy-de.json', import.meta.url), 'utf8')) as Skill;
    const bob = await server.signUp('bob@example.com');
    const userId = (await server.database.db.selectFrom('user').select('id').where('email', '=', 'bob@example.com').executeTakeFirstOrThrow()).id;
    // What the first skills had stored by 19.12.2026.
    const now = Date.now();
    await server.database.db.insertInto('userSetting').values({ userId, key: 'skillsSeeded', value: 'de', updatedAt: now }).execute();
    for (const [index, name] of ['Obsidian- und Markdown-Notizen', 'Eigener'].entries()) {
      await server.database.db
        .insertInto('skill')
        .values({
          id: `00000000-0000-7000-8000-00000000000${index}`,
          userId,
          name,
          description: index === 0 ? legacy.description : 'Wenn.',
          instructions: index === 0 ? legacy.instructions : 'So.',
          enabled: 1,
          createdAt: now - 1000 + index,
          updatedAt: now - 1000 + index,
          template: null,
          templateLang: null,
          templateHash: null,
        })
        .execute();
    }
    const list = await skills('de', bob);
    expect(list.map((item) => item.name)).toEqual(['obsidian-flow', 'Eigener', ...keys.slice(1)]);
    expect(list[0]).toMatchObject({ instructions: templateText('obsidian-flow', 'de')?.instructions, template: { edited: false, newer: false } });
    expect(list[1]?.template).toBeNull();
  });

  it('give every account the admin’s skills, each switched off on its own', async () => {
    const input = { name: 'haus-flow', description: 'Wenn es ums Haus geht.', instructions: 'Immer mit Grundriss.' };
    const created = await server.request('POST', '/api/admin/skills', { cookie, body: input });
    expect(created.status).toBe(201);
    const shared = (await created.json()) as Skill;
    expect(shared).toMatchObject({ ...input, source: 'server', enabled: true });
    const bob = await server.signUp('bob@example.com');
    // Only admins write them.
    expect((await server.request('POST', '/api/admin/skills', { cookie: bob, body: { ...input, name: 'anders' } })).status).toBe(403);
    expect((await skills('de', bob)).find((item) => item.source === 'server')).toMatchObject({ name: 'haus-flow', enabled: true });
    // Bob switches it off for himself; Alice still has it.
    expect((await (await server.request('PUT', `/api/skills/server/${shared.id}`, { cookie: bob, body: { enabled: false } })).json()) as Skill).toMatchObject({
      enabled: false,
    });
    expect((await skills('de', bob)).find((item) => item.source === 'server')?.enabled).toBe(false);
    expect((await skills('de')).find((item) => item.source === 'server')?.enabled).toBe(true);
    // A user cannot change or delete it as their own.
    expect((await server.request('PUT', `/api/skills/${shared.id}`, { cookie: bob, body: input })).status).toBe(404);
    expect((await server.request('DELETE', `/api/skills/${shared.id}`, { cookie: bob })).status).toBe(404);
    // Changed by the admin, every account reads the new text.
    await server.request('PUT', `/api/admin/skills/${shared.id}`, { cookie, body: { ...input, instructions: 'Neu.' } });
    expect((await skills('de')).find((item) => item.source === 'server')?.instructions).toBe('Neu.');
    // Switched off by the admin, nobody sees it.
    await server.request('PUT', `/api/admin/skills/${shared.id}`, { cookie, body: { ...input, enabled: false } });
    expect((await skills('de')).some((item) => item.source === 'server')).toBe(false);
    expect((await server.request('DELETE', `/api/admin/skills/${shared.id}`, { cookie })).status).toBe(204);
  });

  it('let the user keep, change and remove their skills', async () => {
    await skills();
    const input = { name: 'Commit-Texte', description: 'Wenn der Nutzer eine Commit-Nachricht will.', instructions: 'Englisch, Imperativ.' };
    const created = await server.request('POST', '/api/skills', { cookie, body: input });
    expect(created.status).toBe(201);
    const skill = (await created.json()) as Skill;
    expect(skill).toMatchObject({ ...input, enabled: true });
    // Names are unique regardless of case.
    const twice = await server.request('POST', '/api/skills', { cookie, body: { ...input, name: 'commit-texte' } });
    expect(twice.status).toBe(409);
    expect(((await twice.json()) as { error: { code: string } }).error.code).toBe('skill_name_taken');
    // Direction marks and line breaks stay out of names.
    expect((await server.request('POST', '/api/skills', { cookie, body: { ...input, name: 'A\u{202E}B' } })).status).toBe(400);
    expect((await server.request('POST', '/api/skills', { cookie, body: { ...input, name: 'A\nB' } })).status).toBe(400);

    const changed = await server.request('PUT', `/api/skills/${skill.id}`, { cookie, body: { ...input, enabled: false } });
    expect(((await changed.json()) as Skill).enabled).toBe(false);
    // Nobody else sees, changes or removes them.
    const bob = await server.signUp('bob@example.com');
    expect((await skills('de', bob)).some((item) => item.id === skill.id)).toBe(false);
    expect((await server.request('PUT', `/api/skills/${skill.id}`, { cookie: bob, body: input })).status).toBe(404);
    expect((await server.request('DELETE', `/api/skills/${skill.id}`, { cookie: bob })).status).toBe(404);
    expect((await server.request('DELETE', `/api/skills/${skill.id}`, { cookie })).status).toBe(204);
    expect((await skills()).map((item) => item.name)).toEqual(keys);
  });

  async function switchAllOff(): Promise<void> {
    for (const item of await skills()) {
      await server.request('PUT', `/api/skills/${item.id}`, {
        cookie,
        body: { name: item.name, description: item.description, instructions: item.instructions, enabled: false },
      });
    }
  }

  it('let the chat model load a skill, and tell each chat about them once', async () => {
    const created = await server.request('POST', '/api/conversations', { cookie, body: {} });
    const { id } = (await created.json()) as ConversationSummary;
    script = [{ tool: 'use_skill', input: { name: 'Obsidian-Flow' } }, { text: '```markdown\n# Vektoren\n```' }];
    await chat(id, 'Mach mir eine Obsidian-Notiz zu Vektoren.');
    // The first chat of an account brings the templates, in the browser's
    // language.
    const first = JSON.stringify(llm.calls[0]?.prompt);
    expect(first).toContain('[Hearth skills:');
    expect(first).toContain('- obsidian-flow: Wenn der Nutzer eine Notiz für Obsidian');
    expect(first).toContain('- math-flow: ');
    expect(first).not.toContain('$$ auf einer eigenen Zeile');
    expect(llm.calls[0]?.tools).toContain('use_skill');
    expect(llm.calls[0]?.system).toContain('load it with the use_skill tool');
    // The tool's result carries the instructions.
    expect(JSON.stringify(llm.calls[1]?.prompt)).toContain('$$ auf einer eigenen Zeile');
    const detail = (await (await server.request('GET', `/api/conversations/${id}`, { cookie })).json()) as ConversationDetail<ChatMessage>;
    const part = detail.messages[1]?.parts.find((candidate) => candidate.type === 'tool-use_skill') as { output?: { name: string } } | undefined;
    expect(part?.output?.name).toBe('obsidian-flow');

    // The next message carries no new note.
    script = [{ text: 'Ok.' }];
    await chat(id, 'Danke.');
    expect(JSON.stringify(llm.calls.at(-1)?.prompt).split('[Hearth skills:').length - 1).toBe(1);

    // A skill the model asks for that does not exist: it learns which do.
    script = [{ tool: 'use_skill', input: { name: 'Gibt es nicht' } }, { text: 'Ok.' }];
    const chunks = await chat(id, 'Nimm den anderen Skill.');
    expect(JSON.stringify(chunks)).toContain('There is no skill \\"Gibt es nicht\\"');

    // All off: one line says so, the tool goes, earlier calls become text.
    await switchAllOff();
    script = [{ text: 'Ok.' }];
    await chat(id, 'Und jetzt?');
    const last = JSON.stringify(llm.calls.at(-1)?.prompt);
    expect(last).toContain('switched all skills off');
    expect(last).toContain('[Earlier, use_skill: Skill \\"obsidian-flow\\"');
    expect(llm.calls.at(-1)?.tools).not.toContain('use_skill');
    expect(llm.calls.at(-1)?.system).not.toContain('use_skill');
  });

  it('put the skill the user chose in front of the message, as it was then', async () => {
    const created = await server.request('POST', '/api/conversations', { cookie, body: {} });
    const { id } = (await created.json()) as ConversationSummary;
    const send = (text: string, skill: string) =>
      server.app.request(`/api/conversations/${id}/chat`, {
        method: 'POST',
        headers: { origin: ORIGIN, cookie, 'content-type': 'application/json', 'accept-language': 'de-DE' },
        body: JSON.stringify({
          message: { id: `m-${text.length}`, role: 'user', parts: [{ type: 'text', text }] },
          credentialId: credential.id,
          modelId: 'mock-1',
          skill,
        }),
      });
    // A skill the user does not have (or switched off) is refused before anything is stored.
    const unknown = await send('Rechne vor.', 'gibt-es-nicht');
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error: { code: string } }).error.code).toBe('skill_unknown');
    expect(((await (await server.request('GET', `/api/conversations/${id}`, { cookie })).json()) as ConversationDetail<ChatMessage>).messages).toEqual(
      [],
    );

    script = [{ text: 'Schritt 1 …' }];
    const response = await send('Wie löse ich 2x + 3 = 7?', 'math-flow');
    expect(response.status).toBe(200);
    await readChunks(response);
    const prompt = JSON.stringify(llm.calls.at(-1)?.prompt);
    expect(prompt).toContain('For this message the user chose the skill \\"math-flow\\"');
    expect(prompt).toContain('Langsam und in kleinen Schritten');
    const detail = (await (await server.request('GET', `/api/conversations/${id}`, { cookie })).json()) as ConversationDetail<ChatMessage>;
    expect(detail.messages[0]?.metadata?.skill?.name).toBe('math-flow');

    // Changed later, the chat still reads what was chosen then (the prompt cache).
    const math = (await skills()).find((item) => item.name === 'math-flow');
    await server.request('PUT', `/api/skills/${math?.id}`, { cookie, body: { name: 'math-flow', description: 'Wenn.', instructions: 'Ganz anders.' } });
    script = [{ text: 'Ok.' }];
    await chat(id, 'Danke.');
    const again = JSON.stringify(llm.calls.at(-1)?.prompt);
    expect(again).toContain('Langsam und in kleinen Schritten');
  });
});

import type { ConversationDetail, ConversationSummary, ProviderCredential, Skill } from '@hearth/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/services/conversations.ts';
import { skillsContext, skillsNote } from '../src/services/skills.ts';
import { createScriptedLlm, createTestServer, DIALECTS, ORIGIN, readChunks, type Step, type TestServer } from './helpers.ts';

describe('skill notes', () => {
  const skill = (name: string, instructions: string, enabled = true): Skill => ({
    id: `id-${name}`,
    name,
    description: `Für ${name}`,
    instructions,
    enabled,
    createdAt: 1,
    updatedAt: 1,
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

  it('start an account with the Obsidian skill once, in its language', async () => {
    const [obsidian, ...rest] = await skills('de');
    expect(rest).toEqual([]);
    expect(obsidian).toMatchObject({ name: 'Obsidian- und Markdown-Notizen', enabled: true });
    expect(obsidian?.instructions).toContain('$$ auf einer eigenen Zeile');
    expect(obsidian?.instructions).toContain('nie \\(…\\) oder \\[…\\]');
    // Deleted, it stays deleted.
    expect((await server.request('DELETE', `/api/skills/${obsidian?.id}`, { cookie })).status).toBe(204);
    expect(await skills('de')).toEqual([]);
    // Another account in English.
    const bob = await server.signUp('bob@example.com');
    expect((await skills('en', bob)).map((item) => item.name)).toEqual(['Obsidian and Markdown notes']);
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
    expect((await skills()).map((item) => item.name)).toEqual(['Obsidian- und Markdown-Notizen']);
  });

  it('let the chat model load a skill, and tell each chat about them once', async () => {
    const created = await server.request('POST', '/api/conversations', { cookie, body: {} });
    const { id } = (await created.json()) as ConversationSummary;
    script = [{ tool: 'use_skill', input: { name: 'obsidian- und markdown-notizen' } }, { text: '```markdown\n# Vektoren\n```' }];
    await chat(id, 'Mach mir eine Obsidian-Notiz zu Vektoren.');
    // The first chat of an account brings the Obsidian skill, from the
    // browser's language.
    const first = JSON.stringify(llm.calls[0]?.prompt);
    expect(first).toContain('[Hearth skills:');
    expect(first).toContain('- Obsidian- und Markdown-Notizen: Wenn der Nutzer eine Notiz für Obsidian');
    expect(first).not.toContain('$$ auf einer eigenen Zeile');
    expect(llm.calls[0]?.tools).toContain('use_skill');
    expect(llm.calls[0]?.system).toContain('load it with the use_skill tool');
    // The tool's result carries the instructions.
    expect(JSON.stringify(llm.calls[1]?.prompt)).toContain('$$ auf einer eigenen Zeile');
    const detail = (await (await server.request('GET', `/api/conversations/${id}`, { cookie })).json()) as ConversationDetail<ChatMessage>;
    const part = detail.messages[1]?.parts.find((candidate) => candidate.type === 'tool-use_skill') as { output?: { name: string } } | undefined;
    expect(part?.output?.name).toBe('Obsidian- und Markdown-Notizen');

    // The next message carries no new note.
    script = [{ text: 'Ok.' }];
    await chat(id, 'Danke.');
    expect(JSON.stringify(llm.calls.at(-1)?.prompt).split('[Hearth skills:').length - 1).toBe(1);

    // A skill the model asks for that does not exist: it learns which do.
    script = [{ tool: 'use_skill', input: { name: 'Gibt es nicht' } }, { text: 'Ok.' }];
    const chunks = await chat(id, 'Nimm den anderen Skill.');
    expect(JSON.stringify(chunks)).toContain('There is no skill \\"Gibt es nicht\\"');

    // All off: one line says so, the tool goes, earlier calls become text.
    const [obsidian] = await skills();
    await server.request('PUT', `/api/skills/${obsidian?.id}`, {
      cookie,
      body: { name: obsidian?.name, description: obsidian?.description, instructions: obsidian?.instructions, enabled: false },
    });
    script = [{ text: 'Ok.' }];
    await chat(id, 'Und jetzt?');
    const last = JSON.stringify(llm.calls.at(-1)?.prompt);
    expect(last).toContain('switched all skills off');
    expect(last).toContain('[Earlier, use_skill: Skill \\"Obsidian- und Markdown-Notizen\\"');
    expect(llm.calls.at(-1)?.tools).not.toContain('use_skill');
    expect(llm.calls.at(-1)?.system).not.toContain('use_skill');
  });
});

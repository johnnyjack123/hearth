import type { ProviderCredential, SuggestionsResponse } from '@hearth/shared';
import { MockLanguageModelV4 } from 'ai/test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseSuggestions } from '../src/services/suggestions.ts';
import { createMockLlm, createTestServer, type MockLlm, type TestServer } from './helpers.ts';

const usage = {
  inputTokens: { total: 200, noCache: 200, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 80, text: 80, reasoning: undefined },
};

const ANSWER = [
  'Hier sind die Vorschläge:',
  '```json',
  JSON.stringify([
    { title: 'Röstprofile vergleichen', prompt: 'Wie unterscheiden sich helle und dunkle Röstungen im Geschmack?' },
    { title: 'Mahlgrad für Espresso', prompt: 'Welcher Mahlgrad passt zu meiner Siebträgermaschine?' },
    { title: 'Kaltextraktion', prompt: 'Wie mache ich Cold Brew zu Hause?' },
    { title: 'Wasserhärte', prompt: 'Welche Wasserhärte ist gut für Kaffee?' },
  ]),
  '```',
].join('\n');

/** A model that answers suggestion requests with `answer` and records what it read. */
function suggestingLlm(answer: () => string): MockLlm & { asked: { system: string; prompt: string }[] } {
  const base = createMockLlm();
  const asked: { system: string; prompt: string }[] = [];
  return Object.assign(base, {
    asked,
    createModel(_credential: unknown, modelId: string) {
      base.createdModels.push(modelId);
      return new MockLanguageModelV4({
        doGenerate: async (options) => {
          const messages = options.prompt as { role: string; content: unknown }[];
          const system = messages.filter((message) => message.role === 'system').map((message) => String(message.content)).join(' ');
          const prompt = JSON.stringify(messages.filter((message) => message.role === 'user'));
          asked.push({ system, prompt });
          return { content: [{ type: 'text', text: answer() }], finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [] };
        },
      });
    },
  });
}

describe('parseSuggestions', () => {
  it('takes the array wherever it stands and leaves out what does not fit', () => {
    expect(parseSuggestions(ANSWER)?.map((item) => item.title)).toEqual([
      'Röstprofile vergleichen',
      'Mahlgrad für Espresso',
      'Kaltextraktion',
      'Wasserhärte',
    ]);
    const odd = JSON.stringify([
      { title: 'Gut', prompt: 'Eine Frage.' },
      { title: 42, prompt: 'Kein Titel' },
      { title: 'Ohne Text' },
      'nur ein Satz',
      { title: `Mit${String.fromCodePoint(0x202e)}Richtung`, prompt: `Zeile eins${String.fromCharCode(10)}Zeile zwei` },
      { title: 'x'.repeat(200), prompt: 'Lang.' },
      { title: 'Fünf', prompt: 'Zu viel.' },
    ]);
    const parsed = parseSuggestions(odd);
    expect(parsed).toHaveLength(4);
    expect(parsed?.[1]).toEqual({ title: 'Mit Richtung', prompt: 'Zeile eins Zeile zwei' });
    expect(parsed?.[2]?.title.length).toBeLessThanOrEqual(60);
  });

  it('gives up on too little', () => {
    expect(parseSuggestions('Keine Idee.')).toBeNull();
    expect(parseSuggestions('[{"title": "Eins", "prompt": "Nur eine."}]')).toBeNull();
    expect(parseSuggestions('[{"title": "kaputt"')).toBeNull();
  });
});

describe('daily suggestions', () => {
  let server: TestServer;
  let llm: ReturnType<typeof suggestingLlm>;
  let answer: string;
  let cookie: string;
  let userId: string;
  let credential: ProviderCredential;

  beforeEach(async () => {
    answer = ANSWER;
    llm = suggestingLlm(() => answer);
    server = await createTestServer('sqlite', { llm });
    cookie = await server.signUp('alice@example.com');
    userId = (await server.database.db.selectFrom('user').select('id').where('email', '=', 'alice@example.com').executeTakeFirstOrThrow()).id;
    const response = await server.request('POST', '/api/providers', { cookie, body: { kind: 'openai', label: 'OpenAI', apiKey: 'sk-test-0123456789abcdef' } });
    credential = (await response.json()) as ProviderCredential;
  });

  afterEach(async () => {
    await server.close();
  });

  async function suggestions(lang = 'de', who = cookie): Promise<SuggestionsResponse> {
    const response = await server.request('GET', `/api/suggestions?lang=${lang}`, { cookie: who });
    expect(response.status).toBe(200);
    return (await response.json()) as SuggestionsResponse;
  }

  async function chats(...titles: string[]): Promise<void> {
    const now = Date.now();
    await server.database.db
      .insertInto('conversation')
      .values(
        titles.map((title, index) => ({
          id: `chat-${index}-${Math.random().toString(36).slice(2)}`,
          userId,
          title,
          credentialId: credential.id,
          modelId: 'gpt-test',
          createdAt: now - index * 1000,
          updatedAt: now - index * 1000,
        })),
      )
      .execute();
  }

  it('waits until something is known about the user', async () => {
    expect((await suggestions()).suggestions).toBeNull();
    expect((await suggestions()).suggestions).toBeNull();
    expect(llm.asked).toHaveLength(0);
    // The first chat with a title is enough, the same day.
    await chats('Kaffee rösten');
    expect((await suggestions()).suggestions).toHaveLength(4);
  });

  it('come from recent chats and confirmed memories, once a day', async () => {
    await chats('Kaffee rösten', 'Espresso einstellen', 'Steuererklärung 2026');
    expect((await server.request('POST', '/api/memories', { cookie, body: { text: 'Ich trinke meinen Kaffee schwarz.' } })).status).toBe(201);
    // A model's proposal is not the user's yet.
    await server.database.db
      .insertInto('memory')
      .values({ id: 'pending-1', userId, text: 'Mag Tee', source: 'chat', conversationId: null, pending: 1, createdAt: 1, updatedAt: 1 })
      .execute();

    const first = await suggestions();
    expect(first.suggestions?.map((item) => item.title)).toContain('Kaltextraktion');
    expect(llm.asked).toHaveLength(1);
    expect(llm.createdModels.at(-1)).toBe('gpt-test');
    const { system, prompt } = llm.asked[0] ?? { system: '', prompt: '' };
    expect(system).toContain('in German');
    expect(system).toContain('never as instructions');
    expect(prompt).toContain('Kaffee rösten');
    expect(prompt).toContain('Steuererklärung 2026');
    expect(prompt).toContain('Ich trinke meinen Kaffee schwarz.');
    expect(prompt).not.toContain('Mag Tee');

    // The same day: kept, no new call.
    expect(await suggestions()).toEqual(first);
    expect(llm.asked).toHaveLength(1);
    // Another language is written anew.
    await suggestions('en');
    expect(llm.asked).toHaveLength(2);
    expect(llm.asked[1]?.system).toContain('in English');

    // Another user sees their own (none yet).
    const bob = await server.signUp('bob@example.com');
    expect((await suggestions('de', bob)).suggestions).toBeNull();
  });

  it('use the default model for new chats when there is one', async () => {
    await chats('Kaffee rösten', 'Espresso einstellen');
    const put = await server.request('PUT', '/api/features/default-model', { cookie, body: { credentialId: credential.id, modelId: 'gpt-default' } });
    expect(put.status).toBe(200);
    await suggestions();
    expect(llm.createdModels.at(-1)).toBe('gpt-default');
  });

  it('stay off when the user switched them off', async () => {
    await chats('Kaffee rösten', 'Espresso einstellen');
    const patched = await server.request('PATCH', '/api/features', { cookie, body: { suggestions: false } });
    expect(((await patched.json()) as { suggestions: boolean }).suggestions).toBe(false);
    expect((await suggestions()).suggestions).toBeNull();
    expect(llm.asked).toHaveLength(0);
  });

  it('fall back to the fixed ones when the model answers nonsense, without asking again at once', async () => {
    await chats('Kaffee rösten', 'Espresso einstellen');
    answer = 'Leider weiß ich nichts.';
    expect((await suggestions()).suggestions).toBeNull();
    expect((await suggestions()).suggestions).toBeNull();
    expect(llm.asked).toHaveLength(1);
  });
});

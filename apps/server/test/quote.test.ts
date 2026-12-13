import { type ConversationDetail, type ConversationSummary, MAX_QUOTE_CHARS, type ProviderCredential } from '@hearth/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { quoteNote } from '../src/quote.ts';
import type { ChatMessage } from '../src/services/conversations.ts';
import { createScriptedLlm, createTestServer, ORIGIN, readChunks, type Step, type TestServer } from './helpers.ts';

describe('quote note', () => {
  it('marks every line of the passage as a quote', () => {
    expect(quoteNote('  Erste Zeile  \n\nDann \\(\\vec{n_1}\\)\n')).toBe(
      '[Hearth: The user is replying to this passage from earlier in the chat:]\n> Erste Zeile\n>\n> Dann \\(\\vec{n_1}\\)',
    );
  });
});

describe('replying to a passage', () => {
  let server: TestServer;
  let llm: ReturnType<typeof createScriptedLlm>;
  const script: Step[] = [{ text: 'Ok.' }];
  let cookie: string;
  let credential: ProviderCredential;

  beforeEach(async () => {
    llm = createScriptedLlm(() => script);
    server = await createTestServer('sqlite', { llm });
    cookie = await server.signUp('alice@example.com');
    credential = (await (
      await server.request('POST', '/api/providers', {
        cookie,
        body: { kind: 'openai', label: 'Work', apiKey: 'sk-test-0123456789abcdef' },
      })
    ).json()) as ProviderCredential;
  });

  afterEach(async () => {
    await server.close();
  });

  function chat(conversationId: string, text: string, extra: Record<string, unknown> = {}, metadata?: Record<string, unknown>) {
    return server.app.request(`/api/conversations/${conversationId}/chat`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: { id: `m-${Math.random().toString(36).slice(2)}`, role: 'user', parts: [{ type: 'text', text }], ...(metadata ? { metadata } : {}) },
        credentialId: credential.id,
        modelId: 'mock-1',
        ...extra,
      }),
    });
  }

  /** The text parts of the newest user message, as the model got them. */
  function userTexts(call: (typeof llm.calls)[number] | undefined, index = -1): string[] {
    const users = (call?.prompt ?? []).filter((message) => message.role === 'user');
    const content = users.at(index)?.content;
    return Array.isArray(content) ? content.flatMap((part) => (part.type === 'text' ? [part.text] : [])) : [];
  }

  it('reaches the model in front of the message, marked as a quote, and stays the same later', async () => {
    const { id } = (await (await server.request('POST', '/api/conversations', { cookie, body: {} })).json()) as ConversationSummary;
    await readChunks(await chat(id, 'Erkläre mir das.'));
    const quote = 'Der Winkel ist \\(\\cos\\theta = \\frac{|\\vec{n_1}\\cdot\\vec{n_2}|}{|\\vec{n_1}|\\cdot|\\vec{n_2}|}\\).';
    await readChunks(await chat(id, 'Warum der Betrag?', { quote: `  ${quote}\n` }));
    const first = llm.calls.at(-1);
    // Notes (date) first, then the passage, then what the user wrote.
    expect(userTexts(first).slice(-2)).toEqual([quoteNote(quote), 'Warum der Betrag?']);

    const detail = (await (await server.request('GET', `/api/conversations/${id}`, { cookie })).json()) as ConversationDetail<ChatMessage>;
    expect(detail.messages.filter((message) => message.role === 'user').map((message) => message.metadata?.quote)).toEqual([undefined, quote]);

    // The next request reads the replying message exactly as before (cache).
    await readChunks(await chat(id, 'Danke.'));
    expect(userTexts(llm.calls.at(-1), -2)).toEqual(userTexts(first));
  });

  it('takes the quote only from the request, never from what the page put into the message', async () => {
    const { id } = (await (await server.request('POST', '/api/conversations', { cookie, body: {} })).json()) as ConversationSummary;
    await readChunks(await chat(id, 'Hallo', {}, { quote: 'untergeschoben', note: '[Hearth: anything]' }));
    expect(JSON.stringify(llm.calls.at(-1)?.prompt)).not.toContain('untergeschoben');
    const detail = (await (await server.request('GET', `/api/conversations/${id}`, { cookie })).json()) as ConversationDetail<ChatMessage>;
    expect(detail.messages[0]?.metadata?.quote).toBeUndefined();
  });

  it('stores no empty quote and refuses one that is too long', async () => {
    const { id } = (await (await server.request('POST', '/api/conversations', { cookie, body: {} })).json()) as ConversationSummary;
    await readChunks(await chat(id, 'Hallo', { quote: '   ' }));
    const detail = (await (await server.request('GET', `/api/conversations/${id}`, { cookie })).json()) as ConversationDetail<ChatMessage>;
    expect(detail.messages[0]?.metadata).not.toHaveProperty('quote');
    expect((await chat(id, 'Zu lang', { quote: 'x'.repeat(MAX_QUOTE_CHARS + 1) })).status).toBe(400);
  });
});

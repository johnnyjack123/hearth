import type { ConversationDetail, ConversationSummary, ProviderCredential } from '@hearth/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../src/services/conversations.ts';
import { createScriptedLlm, createTestServer, ORIGIN, readChunks, type Step, type TestServer } from './helpers.ts';

describe('the last step of a reply', () => {
  let server: TestServer;
  let llm: ReturnType<typeof createScriptedLlm>;
  let script: Step[] = [];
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

  it('answers instead of ending on a tool call when the steps run out', async () => {
    const { id } = (await (await server.request('POST', '/api/conversations', { cookie, body: {} })).json()) as ConversationSummary;
    // A model that would never stop calculating on its own.
    script = Array.from({ length: 30 }, (_, index) => ({ tool: 'calculate', input: { expressions: [`${index} + 1`] } }));
    const response = await server.app.request(`/api/conversations/${id}/chat`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: { id: 'm-steps', role: 'user', parts: [{ type: 'text', text: 'Rechne immer weiter' }] },
        credentialId: credential.id,
        modelId: 'mock-1',
      }),
    });
    expect(response.status).toBe(200);
    const chunks = await readChunks(response);
    expect(chunks.some((chunk) => chunk.type === 'error')).toBe(false);

    // Six calls in a normal chat; only the last one rules tools out and asks for the answer.
    expect(llm.calls).toHaveLength(6);
    expect(llm.calls.slice(0, -1).every((call) => call.toolChoice !== 'none')).toBe(true);
    const last = llm.calls.at(-1);
    expect(last?.toolChoice).toBe('none');
    // Same tools as before, so the provider's cache still holds.
    expect(last?.tools).toEqual(llm.calls[0]?.tools);
    expect(JSON.stringify(last?.prompt.at(-1))).toContain('This is the last step of this reply');
    // Everything before the note is what the call before it read, plus its tool round.
    expect(JSON.stringify(last?.prompt.slice(0, llm.calls[4]?.prompt.length))).toBe(JSON.stringify(llm.calls[4]?.prompt));

    const detail = (await (await server.request('GET', `/api/conversations/${id}`, { cookie })).json()) as ConversationDetail<ChatMessage>;
    const parts = detail.messages[1]?.parts ?? [];
    expect(parts.at(-1)).toMatchObject({ type: 'text', text: 'fertig ohne Werkzeuge' });
    // The note is not part of the stored chat.
    expect(JSON.stringify(detail.messages)).not.toContain('last step of this reply');
  });

  it('leaves a reply that answers early alone', async () => {
    const { id } = (await (await server.request('POST', '/api/conversations', { cookie, body: {} })).json()) as ConversationSummary;
    script = [{ tool: 'calculate', input: { expressions: ['1 + 1'] } }, { text: 'Zwei.' }];
    const response = await server.app.request(`/api/conversations/${id}/chat`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: { id: 'm-early', role: 'user', parts: [{ type: 'text', text: 'Was ist 1 + 1?' }] },
        credentialId: credential.id,
        modelId: 'mock-1',
      }),
    });
    await readChunks(response);
    expect(llm.calls).toHaveLength(2);
    expect(llm.calls.every((call) => call.toolChoice !== 'none')).toBe(true);
    expect(JSON.stringify(llm.calls.at(-1)?.prompt)).not.toContain('last step of this reply');
  });
});

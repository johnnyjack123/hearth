import type { ConversationSearchResult, ConversationSummary, LiveEvent, ProviderCredential } from '@hearth/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LiveEvents } from '../src/events.ts';
import { ActiveStreams } from '../src/streams.ts';
import { createScriptedLlm, createTestServer, DIALECTS, eventually, ORIGIN, readChunks, type TestServer } from './helpers.ts';

describe.each(DIALECTS)('replies running and unseen in the chat list on %s', (kind) => {
  let server: TestServer;
  let cookie: string;
  let credential: ProviderCredential;
  const streams = new ActiveStreams();
  const events = new LiveEvents();

  beforeEach(async () => {
    server = await createTestServer(kind, { llm: createScriptedLlm(() => [{ text: 'Antwort mit Kaffee.' }]), streams, events });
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

  /** Sends a message and reads the reply; returns the reply's id from the stream. */
  async function send(conversationId: string, text: string): Promise<string> {
    const response = await server.app.request(`/api/conversations/${conversationId}/chat`, {
      method: 'POST',
      headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: { id: `m-${Math.random().toString(36).slice(2)}`, role: 'user', parts: [{ type: 'text', text }] },
        credentialId: credential.id,
        modelId: 'mock-1',
      }),
    });
    const chunks = await readChunks(response);
    const start = chunks.find((chunk) => chunk.type === 'start');
    return String(start?.messageId);
  }

  async function listed(id: string): Promise<ConversationSummary | undefined> {
    const list = (await (await server.request('GET', '/api/conversations', { cookie })).json()) as ConversationSummary[];
    return list.find((conversation) => conversation.id === id);
  }

  async function newChat(): Promise<string> {
    return ((await (await server.request('POST', '/api/conversations', { cookie, body: {} })).json()) as ConversationSummary).id;
  }

  it('marks a finished reply until the page says it showed it', async () => {
    const id = await newChat();
    expect(await listed(id)).toMatchObject({ replying: false, unseen: false });

    const reply = await send(id, 'Hallo');
    // The id the page got with the stream is the stored one.
    await eventually(async () => (await listed(id))?.unseen === true);
    const own: LiveEvent[] = [];
    const user = await server.database.db.selectFrom('user').select('id').where('email', '=', 'alice@example.com').executeTakeFirstOrThrow();
    const stop = events.subscribe(user.id, (event) => own.push(event));
    const before = (await listed(id))?.updatedAt;

    const seen = await server.request('POST', `/api/conversations/${id}/seen`, { cookie, body: { reply }, headers: { 'x-hearth-client': 'laptop-tab' } });
    stop();
    expect(seen.status).toBe(204);
    expect(await listed(id)).toMatchObject({ unseen: false, updatedAt: before });
    // The other pages drop the mark too.
    expect(own).toEqual([{ type: 'list', source: 'laptop-tab' }]);

    // The next reply is new again.
    await send(id, 'Und noch?');
    await eventually(async () => (await listed(id))?.unseen === true);
  });

  it('takes a reply the page saw before it was stored', async () => {
    const id = await newChat();
    // A page that read the stream to its end may say so before the server
    // stored the reply; the id is the same then.
    const reply = await send(id, 'Hallo');
    await server.request('POST', `/api/conversations/${id}/seen`, { cookie, body: { reply } });
    await server.request('POST', `/api/conversations/${id}/seen`, { cookie, body: { reply: 'later-reply' } });
    await server.database.db.updateTable('conversation').set({ lastReply: 'later-reply' }).where('id', '=', id).execute();
    expect(await listed(id)).toMatchObject({ unseen: false });
  });

  it('says which chats are writing a reply right now, in the list and the search', async () => {
    const id = await newChat();
    await send(id, 'Kaffee bitte');
    let finish: () => void = () => {};
    streams.add(
      id,
      new ReadableStream<string>({
        start(controller) {
          finish = () => controller.close();
        },
      }),
      () => {},
    );
    expect(await listed(id)).toMatchObject({ replying: true });
    const search = (await (await server.request('GET', '/api/conversations/search?q=kaffee', { cookie })).json()) as ConversationSearchResult;
    expect(search.hits.map((hit) => [hit.conversation.id, hit.conversation.replying])).toEqual([[id, true]]);

    finish();
    await eventually(async () => (await listed(id))?.replying === false);
  });

  it('marks only the own chats, and only with a reply id', async () => {
    const id = await newChat();
    const bob = await server.signUp('bob@example.com');
    expect((await server.request('POST', `/api/conversations/${id}/seen`, { cookie: bob, body: { reply: 'r1' } })).status).toBe(404);
    expect((await server.request('POST', `/api/conversations/${id}/seen`, { cookie, body: { reply: '../x' } })).status).toBe(400);
    expect((await server.request('POST', `/api/conversations/${id}/seen`, { cookie, body: { reply: 'r1', more: 1 } })).status).toBe(400);
  });
});

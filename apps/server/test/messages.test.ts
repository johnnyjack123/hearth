import type { ConversationDetail, ConversationSummary } from '@hearth/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type ChatMessage, saveMessage } from '../src/services/conversations.ts';
import { createTestServer, DIALECTS, type TestServer } from './helpers.ts';

describe.each(DIALECTS)('storing messages on %s', (kind) => {
  let server: TestServer;
  let cookie: string;

  beforeEach(async () => {
    server = await createTestServer(kind);
    cookie = await server.signUp('owner@example.com');
  });

  afterEach(async () => {
    await server.close();
  });

  it('stores parallel messages into one chat one after the other (Postgres broke the unique index, 23.12.)', async () => {
    const id = ((await (await server.request('POST', '/api/conversations', { cookie, body: {} })).json()) as ConversationSummary).id;
    const texts = Array.from({ length: 20 }, (_, index) => `Nachricht ${index}`);
    await Promise.all(
      texts.map((text, index) =>
        saveMessage(server.database.db, id, {
          id: `m-${index}`,
          role: 'user',
          parts: [{ type: 'text', text }],
          metadata: { createdAt: 1_700_000_000_000 + index },
        } as ChatMessage),
      ),
    );
    const rows = await server.database.db.selectFrom('message').select(['id', 'seq']).where('conversationId', '=', id).execute();
    expect(rows).toHaveLength(texts.length);
    expect(new Set(rows.map((row) => Number(row.seq))).size).toBe(texts.length);
    const detail = (await (await server.request('GET', `/api/conversations/${id}`, { cookie })).json()) as ConversationDetail<ChatMessage>;
    expect(detail.messages.map((message) => message.parts[0])).toHaveLength(texts.length);
  });
});

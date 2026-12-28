import { exportChatsRequestSchema, importChatRequestSchema } from '@hearth/shared';
import { Hono } from 'hono';
import { clientSource, LiveEvents } from '../events.ts';
import { fileStore } from '../files/store.ts';
import type { AppDeps, AppEnv } from '../http/context.ts';
import { notFound } from '../http/errors.ts';
import { importChat, planExport, writeExport } from '../services/chat-transfer.ts';
import { DEFAULT_IMPORT_MB_PER_DAY, ImportQuota } from '../services/import-quota.ts';
import { saveUpload, uploadLimit } from './files.ts';

/**
 * Moving chats between servers (`/api/transfer`): export some of the
 * user's chats as one file, and bring chats of such a file in, one by one.
 * An import uploads each file of a chat first (`/files`), then sends the
 * chat itself (`/chats`), so no request has to carry a whole export.
 *
 * @param deps - Application dependencies.
 * @returns Router to mount under `/api/transfer`.
 */
export function transferRoutes(deps: AppDeps) {
  const { db } = deps.database;
  const store = fileStore(db, deps.config);
  const events = deps.events ?? new LiveEvents();
  const imports = deps.importQuota ?? new ImportQuota((deps.config.importMbPerDay ?? DEFAULT_IMPORT_MB_PER_DAY) * 1024 * 1024);
  return (
    new Hono<AppEnv>()
      // The file comes out in pieces: files' bytes are read one at a time.
      .post('/export', async (c) => {
        const user = c.get('user');
        const { ids } = exportChatsRequestSchema.parse(await c.req.json());
        const plan = await planExport(db, user.id, ids);
        if (plan.chats.length === 0) {
          throw notFound('Conversation');
        }
        const pieces = writeExport(db, store, user.id, plan);
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const next = await pieces.next();
              if (next.done) {
                controller.close();
              } else {
                controller.enqueue(encoder.encode(next.value));
              }
            } catch (error) {
              console.warn('[transfer] export failed:', error instanceof Error ? error.message : error);
              controller.error(error);
            }
          },
          async cancel() {
            await pieces.return(undefined);
          },
        });
        const day = new Date().toISOString().slice(0, 10);
        return c.body(body, 200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="hearth-chats-${day}.json"`,
          'cache-control': 'no-store',
        });
      })
      // One file of a chat to import: the raw bytes, the name in
      // `X-File-Name`. Checked like an upload; a document keeps no text
      // until its chat comes in with the text from the export.
      .post('/files', uploadLimit, async (c) => {
        const bytes = new Uint8Array(await c.req.arrayBuffer());
        const file = await saveUpload(deps, { userId: c.get('user').id, name: c.req.header('x-file-name'), bytes }, 'later');
        return c.json(file, 201);
      })
      // One chat at a time per account, counted against its daily quota
      // before it is parsed (security review 28.12., finding 7). The slot
      // comes after the body is read: a client that sends slowly would
      // otherwise hold one of the server's few (re-check 28.12., hint 5).
      .post('/chats', async (c) => {
        const user = c.get('user');
        const received = imports.receive(user.id);
        try {
          const bytes = await c.req.arrayBuffer();
          const end = imports.begin(user.id);
          try {
            imports.take(user.id, bytes.byteLength);
            const request = importChatRequestSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
            const result = await importChat(db, store, user.id, request);
            events.list(user.id, clientSource(c));
            return c.json(result, 201);
          } finally {
            end();
          }
        } finally {
          received();
        }
      })
  );
}

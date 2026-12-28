import { type ChatFile, MAX_FILE_BYTES, MAX_FILE_TEXT_CHARS } from '@hearth/shared';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { type DocumentConverter, markitdownConverter } from '../files/convert.ts';
import { cleanFileName, decodeText, detectFile } from '../files/detect.ts';
import { fileStore } from '../files/store.ts';
import type { AppDeps, AppEnv } from '../http/context.ts';
import { HttpError, notFound } from '../http/errors.ts';

/**
 * The converter the server uses for documents, if any.
 *
 * @param deps - Application dependencies.
 * @returns The converter, or null without one.
 */
export function documentConverter(deps: AppDeps): DocumentConverter | null {
  if (deps.converter !== undefined) {
    return deps.converter;
  }
  return deps.config.markitdownUrl ? markitdownConverter(deps.config.markitdownUrl) : null;
}

/** What the uploads of one account may take on the server's disk. */
const MAX_USER_FILE_BYTES = 1024 * 1024 * 1024;

/** Refuses a body over {@link MAX_FILE_BYTES} before a route reads it. */
export const uploadLimit = bodyLimit({
  maxSize: MAX_FILE_BYTES,
  onError: () => {
    throw new HttpError(413, 'file_too_large', `Files may have at most ${MAX_FILE_BYTES} bytes`);
  },
});

/**
 * Checks and stores an upload: not empty, within the account's quota, of a
 * kind the server supports (judged by the contents), with the text the
 * model reads.
 *
 * @param deps - Application dependencies.
 * @param upload - Who uploads, the file's name as sent (URL-encoded) and
 *   its bytes.
 * @param documents - `convert`: documents go through the converter now;
 *   `later`: they are stored without text, which an import sets from its
 *   export file (the converter may be missing on this server).
 * @returns The stored file, not yet in any chat.
 * @throws {HttpError} 413, 415, 422 or 503 as the upload route answers.
 */
export async function saveUpload(
  deps: AppDeps,
  upload: { userId: string; name: string | undefined; bytes: Uint8Array },
  documents: 'convert' | 'later',
): Promise<ChatFile> {
  const { bytes } = upload;
  const name = cleanFileName(upload.name);
  if (bytes.length === 0) {
    throw new HttpError(422, 'file_empty', 'The file is empty');
  }
  // Files without end would fill the server's disk for every
  // account (security review 1.12., finding 37).
  const used = await deps.database.db
    .selectFrom('file')
    .select((eb) => eb.fn.sum<number | string | null>('size').as('bytes'))
    .where('userId', '=', upload.userId)
    .executeTakeFirst();
  if (Number(used?.bytes ?? 0) + bytes.length > MAX_USER_FILE_BYTES) {
    throw new HttpError(413, 'file_quota', `Uploads of an account may take at most ${MAX_USER_FILE_BYTES} bytes`);
  }
  const detected = detectFile(name, bytes);
  if (!detected) {
    throw new HttpError(415, 'file_unsupported', 'This kind of file is not supported');
  }
  let text: string | null = null;
  if (detected.kind === 'text') {
    text = decodeText(bytes);
  } else if (detected.kind === 'document' && documents === 'convert') {
    const converter = documentConverter(deps);
    if (!converter) {
      throw new HttpError(503, 'converter_unavailable', 'No document converter is set up (MARKITDOWN_URL)');
    }
    text = await converter.convert(name, bytes);
  }
  if (text !== null && !text.trim()) {
    // A scanned PDF has pages but no text layer.
    throw new HttpError(422, detected.kind === 'document' ? 'no_text' : 'file_empty', 'The file has no readable text');
  }
  const truncated = text !== null && text.length > MAX_FILE_TEXT_CHARS;
  return fileStore(deps.database.db, deps.config).save(
    {
      userId: upload.userId,
      name,
      mediaType: detected.mediaType,
      kind: detected.kind,
      text: truncated ? (text as string).slice(0, MAX_FILE_TEXT_CHARS) : text,
      truncated,
    },
    bytes,
  );
}

/**
 * Routes for uploads (`/api/files`): upload one file, read it back, read
 * the text the model gets.
 *
 * @param deps - Application dependencies.
 * @returns The router.
 */
export function fileRoutes(deps: AppDeps) {
  const store = fileStore(deps.database.db, deps.config);

  return (
    new Hono<AppEnv>()
      // The raw file as the body, its name in `X-File-Name` (URL-encoded).
      .post('/', uploadLimit, async (c) => {
        const bytes = new Uint8Array(await c.req.arrayBuffer());
        const file = await saveUpload(deps, { userId: c.get('user').id, name: c.req.header('x-file-name'), bytes }, 'convert');
        return c.json(file, 201);
      })
      .get('/:id', async (c) => {
        const file = await store.find(c.get('user').id, c.req.param('id'));
        if (!file) {
          throw notFound('File');
        }
        const bytes = await store.read(file.id);
        const image = file.kind === 'image';
        // Images show in the chat; anything else only downloads, under a
        // type the browser does not interpret, sandboxed as well.
        return c.body(new Uint8Array(bytes), 200, {
          'content-type': image ? file.mediaType : 'application/octet-stream',
          'content-disposition': `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
          'content-security-policy': "default-src 'none'; sandbox",
          'x-content-type-options': 'nosniff',
          // Ids are never reused, so the contents never change.
          'cache-control': 'private, max-age=86400, immutable',
        });
      })
      .get('/:id/text', async (c) => {
        const file = await store.find(c.get('user').id, c.req.param('id'));
        if (!file || file.text === null) {
          throw notFound('File text');
        }
        return c.body(file.text, 200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-security-policy': "default-src 'none'; sandbox",
          'x-content-type-options': 'nosniff',
        });
      })
  );
}

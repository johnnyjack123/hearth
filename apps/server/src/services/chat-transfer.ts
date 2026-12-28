import {
  CHAT_EXPORT_FORMAT,
  type ChatExport,
  chatFileId,
  chatFileUrl,
  type ExportedArtifact,
  type ExportedChat,
  type ExportedCredential,
  type ExportedFile,
  type ExportedMessage,
  type ImportChatRequest,
  type ImportChatResult,
  type ImportedChat,
  type ImportedMessage,
  type ImportedPart,
  MAX_ARTIFACTS,
  MAX_FLASHCARD_BOX,
  type MessageMetadata,
} from '@hearth/shared';
import type { Kysely, Selectable } from 'kysely';
import { v7 as uuidv7 } from 'uuid';
import type { ConversationTable, DB } from '../db/schema.ts';
import type { FileRow, FileStore } from '../files/store.ts';
import { HttpError } from '../http/errors.ts';
import { SERVER_VERSION } from '../version.ts';
import { searchTextOf } from './search-text.ts';

/**
 * Stands in for the memory and skills fingerprints of imported messages:
 * it matches no real fingerprint, so the next message of the chat tells the
 * model the user's memories and skills on this server.
 */
export const IMPORTED_HASH = 'imported';

/**
 * Stands in for a message whose parts were all files, none of which came:
 * providers refuse a message without content.
 */
export const FILES_MISSING_TEXT = '[Hearth: the files of this message did not come along when the chat was imported.]';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ARTIFACT_ID = /^[\w-]{1,100}$/;

/** Rows per query: SQLite takes a limited number of parameters. */
const SLICE = 500;

type ConversationRow = Selectable<ConversationTable>;

/** The chats an export holds, found before the first byte goes out. */
export interface ExportPlan {
  chats: ConversationRow[];
  credentials: ExportedCredential[];
}

/**
 * Finds the chats of `userId` among `ids`; ids of other users' chats and
 * unknown ones are left out without a word, as if they did not exist.
 *
 * @param db - Database.
 * @param userId - Who exports.
 * @param ids - The chats asked for.
 * @returns The chats, newest first, and the credentials they used.
 */
export async function planExport(db: Kysely<DB>, userId: string, ids: string[]): Promise<ExportPlan> {
  const unique = [...new Set(ids)];
  const chats: ConversationRow[] = [];
  for (let start = 0; start < unique.length; start += SLICE) {
    chats.push(
      ...(await db
        .selectFrom('conversation')
        .selectAll()
        .where('userId', '=', userId)
        .where('id', 'in', unique.slice(start, start + SLICE))
        .execute()),
    );
  }
  chats.sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt));
  // Each credential a chat or one of its replies used; keys and endpoints
  // stay here, kind and label are enough to map them.
  const used = new Set<string>();
  for (const chat of chats) {
    if (chat.credentialId) {
      used.add(chat.credentialId);
    }
  }
  const rows = await db.selectFrom('providerCredential').select(['id', 'kind', 'label']).where('userId', '=', userId).execute();
  const credentials = rows.filter((row) => used.has(row.id)).map((row) => ({ id: row.id, kind: row.kind, label: row.label }));
  return { chats, credentials };
}

/**
 * The credentials the replies of the planned chats used besides the chats'
 * own, read from the messages as they are written out.
 */
function messageCredentials(messages: ExportedMessage[]): string[] {
  const ids: string[] = [];
  for (const message of messages) {
    const id = (message.metadata as MessageMetadata | undefined)?.credentialId;
    if (typeof id === 'string') {
      ids.push(id);
    }
  }
  return ids;
}

/**
 * Writes the export file in pieces, one file's bytes at a time, so a large
 * export never sits in the server's memory as a whole. The credentials come
 * last, once every reply is read.
 *
 * @param db - Database.
 * @param store - The uploads.
 * @param userId - Who exports.
 * @param plan - What {@link planExport} found.
 * @param now - The current time, epoch milliseconds.
 * @yields Consecutive pieces of the JSON document.
 */
export async function* writeExport(
  db: Kysely<DB>,
  store: FileStore,
  userId: string,
  plan: ExportPlan,
  now = Date.now(),
): AsyncGenerator<string> {
  const head: Omit<ChatExport, 'chats' | 'credentials'> = { format: CHAT_EXPORT_FORMAT, exportedAt: now, server: SERVER_VERSION };
  yield `${JSON.stringify(head).slice(0, -1)},"chats":[`;
  const credentials = new Map(plan.credentials.map((credential) => [credential.id, credential]));
  const replied = new Set<string>();
  for (const [index, chat] of plan.chats.entries()) {
    const messages = await exportedMessages(db, chat.id);
    for (const id of messageCredentials(messages)) {
      replied.add(id);
    }
    const body: Omit<ExportedChat, 'files'> = {
      id: chat.id,
      title: chat.title,
      createdAt: Number(chat.createdAt),
      updatedAt: Number(chat.updatedAt),
      credentialId: chat.credentialId,
      modelId: chat.modelId,
      tags: (await db.selectFrom('conversationTag').select('name').where('conversationId', '=', chat.id).orderBy('createdAt').execute()).map(
        (row) => row.name,
      ),
      messages,
      artifacts: await exportedArtifacts(db, userId, chat.id),
    };
    yield `${index > 0 ? ',' : ''}${JSON.stringify(body).slice(0, -1)},"files":[`;
    let written = 0;
    for (const row of await store.ofConversations(userId, [chat.id])) {
      const file = await exportedFile(store, row);
      if (file) {
        yield `${written > 0 ? ',' : ''}${JSON.stringify(file)}`;
        written += 1;
      }
    }
    yield ']}';
  }
  const missing = [...replied].filter((id) => !credentials.has(id));
  if (missing.length > 0) {
    for (const row of await db
      .selectFrom('providerCredential')
      .select(['id', 'kind', 'label'])
      .where('userId', '=', userId)
      .where('id', 'in', missing.slice(0, SLICE))
      .execute()) {
      credentials.set(row.id, { id: row.id, kind: row.kind, label: row.label });
    }
  }
  yield `],"credentials":${JSON.stringify([...credentials.values()])}}\n`;
}

/** A chat's messages as stored, oldest first. */
async function exportedMessages(db: Kysely<DB>, conversationId: string): Promise<ExportedMessage[]> {
  const rows = await db
    .selectFrom('message')
    .select(['id', 'role', 'parts', 'metadata', 'createdAt'])
    .where('conversationId', '=', conversationId)
    .orderBy('seq', 'asc')
    .execute();
  const messages: ExportedMessage[] = [];
  for (const row of rows) {
    if (row.role !== 'user' && row.role !== 'assistant') {
      continue;
    }
    messages.push({
      id: row.id,
      role: row.role,
      createdAt: Number(row.createdAt),
      parts: JSON.parse(row.parts) as unknown[],
      ...(row.metadata ? { metadata: exportedMetadata(JSON.parse(row.metadata) as MessageMetadata) } : {}),
    });
  }
  return messages;
}

/**
 * A message's metadata as the file carries it. What this server told its
 * model stays here: the notes in front of user messages hold the user's
 * memories and skills, and a chosen skill its instructions, none of which
 * the chat shows (security review 28.12., hint 19). The skill's name
 * stays, the chat shows it; no server reads notes or instructions from a
 * file anyway (see {@link importedMetadata}).
 */
function exportedMetadata(metadata: MessageMetadata): MessageMetadata {
  const { note: _note, ...rest } = metadata;
  return rest.skill ? { ...rest, skill: { name: rest.skill.name, instructions: '' } } : rest;
}

/** A chat's flashcard decks with their cards and progress. */
async function exportedArtifacts(db: Kysely<DB>, userId: string, conversationId: string): Promise<ExportedArtifact[]> {
  const rows = await db
    .selectFrom('artifact')
    .selectAll()
    .where('userId', '=', userId)
    .where('conversationId', '=', conversationId)
    .where('kind', '=', 'flashcards')
    .orderBy('createdAt')
    .execute();
  return rows.map((row) => {
    let cards: ExportedArtifact['cards'] = [];
    try {
      const parsed = JSON.parse(row.data) as { cards?: unknown };
      cards = Array.isArray(parsed.cards) ? (parsed.cards as ExportedArtifact['cards']) : [];
    } catch {
      // A broken deck goes out empty; the import leaves it out.
    }
    return { id: row.id, kind: 'flashcards', title: row.title, createdAt: Number(row.createdAt), updatedAt: Number(row.updatedAt), cards };
  });
}

/** A file with its bytes; null when they are gone from the disk. */
async function exportedFile(store: FileStore, row: FileRow): Promise<ExportedFile | null> {
  let bytes: Buffer;
  try {
    bytes = await store.read(row.id);
  } catch (error) {
    console.warn(`[transfer] file ${row.id} left out of an export:`, error instanceof Error ? error.message : error);
    return null;
  }
  return {
    id: row.id,
    name: row.name,
    mediaType: row.mediaType,
    kind: row.kind as ExportedFile['kind'],
    size: Number(row.size),
    text: row.text,
    truncated: Boolean(row.truncated),
    data: bytes.toString('base64'),
  };
}

/** Which of `ids` exist in `table` already, in any account. */
async function taken(db: Kysely<DB>, table: 'conversation' | 'message' | 'artifact', ids: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let start = 0; start < ids.length; start += SLICE) {
    // Each of the tables has a text id; one query shape for all three.
    for (const row of await db
      .selectFrom(table as 'message')
      .select('id')
      .where('id', 'in', ids.slice(start, start + SLICE))
      .execute()) {
      found.add(row.id);
    }
  }
  return found;
}

/** What one chat's import maps from the export's ids to this server's. */
interface Mapping {
  /** Message ids. */
  messages: Map<string, string>;
  /** Files of the chat by their id in the export, as stored here. */
  files: Map<string, FileRow>;
  /** Imported decks. */
  decks: Map<string, string>;
  /** The export's credentials to the importing user's, or null. */
  credentials: Map<string, string | null>;
  /** When the import ran. */
  now: number;
}

/**
 * A part as it comes in: files point at their uploads here (or are left
 * out), ids follow the new ones, and what was waiting or running when the
 * export was written ends, since nothing here will answer or finish it.
 */
function importedPart(part: ImportedPart, mapping: Mapping): ImportedPart | null {
  switch (part.type) {
    case 'file': {
      const id = chatFileId(String(part.url));
      const row = id ? mapping.files.get(id) : undefined;
      return row ? { type: 'file', mediaType: row.mediaType, filename: row.name, url: chatFileUrl(row.id) } : null;
    }
    case 'data-approval': {
      const data = part.data as { state: string; url?: string; answer?: string };
      return data.state === 'pending'
        ? { ...part, data: { ...data, state: 'resolved', ...(data.url !== undefined ? { answer: 'timeout' } : {}) } }
        : part;
    }
    case 'data-hostApproval': {
      const data = part.data as { state: string };
      return data.state === 'pending' ? { ...part, data: { ...data, state: 'resolved', decision: 'deny', by: 'timeout' } } : part;
    }
    case 'data-progress':
    case 'data-takeover': {
      const data = part.data as { state: string };
      return data.state === 'running' ? { ...part, data: { ...data, state: 'failed' } } : part;
    }
    case 'data-compaction': {
      const data = { ...(part.data as { state: string; through?: string }) };
      if (data.through !== undefined) {
        const through = mapping.messages.get(data.through);
        if (through) {
          data.through = through;
        } else {
          delete data.through;
        }
      }
      if (data.state === 'running') {
        data.state = 'failed';
      }
      return { ...part, data };
    }
    case 'tool-use_skill': {
      // The instructions a skill gave the model on the other server, like
      // those of a chosen skill (`importedMetadata`): the chat shows only
      // the name (re-check of the security review 28.12., finding 2).
      const output = part.output;
      return typeof output === 'object' && output !== null && !Array.isArray(output) ? { ...part, output: { ...output, instructions: '' } } : part;
    }
    case 'tool-flashcards': {
      // The deck a call wrote, under its id here.
      const remap = (value: unknown) => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          return value;
        }
        const deck = (value as { deck?: unknown }).deck;
        const moved = typeof deck === 'string' ? mapping.decks.get(deck) : undefined;
        return moved ? { ...value, deck: moved } : value;
      };
      return { ...part, input: remap(part.input), ...(part.output !== undefined ? { output: remap(part.output) } : {}) };
    }
    default:
      return part;
  }
}

/**
 * Metadata as it comes in: marked as imported, credentials mapped, and the
 * memory and skills fingerprints replaced so the user's own come next.
 * Notes and the instructions of a chosen skill are dropped: the model
 * would read them as this server's, and the chat does not show them
 * (security review 28.12., finding 8). The date of the note goes with it,
 * so the next message says today's.
 */
function importedMetadata(message: ImportedMessage, createdAt: number, mapping: Mapping): MessageMetadata {
  const metadata: MessageMetadata = {};
  for (const [key, value] of Object.entries(message.metadata ?? {})) {
    if (value !== undefined) {
      (metadata as Record<string, unknown>)[key] = value;
    }
  }
  if (metadata.credentialId !== undefined) {
    const mapped = mapping.credentials.get(metadata.credentialId) ?? null;
    if (mapped) {
      metadata.credentialId = mapped;
    } else {
      delete metadata.credentialId;
    }
  }
  if (metadata.memoryHash !== undefined) {
    metadata.memoryHash = IMPORTED_HASH;
  }
  if (metadata.skillsHash !== undefined) {
    metadata.skillsHash = IMPORTED_HASH;
  }
  delete metadata.note;
  delete metadata.date;
  if (metadata.skill) {
    metadata.skill = { name: metadata.skill.name, instructions: '' };
  }
  metadata.createdAt = createdAt;
  metadata.imported = mapping.now;
  return metadata;
}

/** A time from the file, never in the future: it would sort the chat on top for good. */
function pastTime(value: number | undefined, fallback: number, now: number): number {
  return Math.min(value ?? fallback, now);
}

/**
 * Brings one chat of an export file into the account of `userId`, with the
 * files the browser uploaded for it before. Its id stays when it is free
 * (an agent's session is named after it), else it gets a new one; so do
 * its messages and decks. Nothing is added to today's spending: those
 * replies were paid on the other server. The chat is not linked to any
 * environment, and nothing in it grants a right here (see
 * `MessageMetadata.imported`).
 *
 * @param db - Database.
 * @param store - The uploads.
 * @param userId - Who imports.
 * @param request - The checked request.
 * @param now - The current time, epoch milliseconds.
 * @returns What came in.
 * @throws {HttpError} 409 if an upload was taken by another chat meanwhile.
 */
export async function importChat(
  db: Kysely<DB>,
  store: FileStore,
  userId: string,
  request: ImportChatRequest,
  now = Date.now(),
): Promise<ImportChatResult> {
  const chat: ImportedChat = request.chat;

  const owned = new Set((await db.selectFrom('providerCredential').select('id').where('userId', '=', userId).execute()).map((row) => row.id));
  const credentials = new Map<string, string | null>();
  for (const pair of request.credentials) {
    credentials.set(pair.from, pair.to !== null && owned.has(pair.to) ? pair.to : null);
  }

  // Only uploads of this user that no chat has yet, each for one file.
  const exported = new Set(chat.files.map((file) => file.id));
  const wanted = request.files.filter((pair) => exported.has(pair.from));
  const rows = new Map((await store.rows(wanted.map((pair) => pair.to))).map((row) => [row.id, row]));
  const files = new Map<string, FileRow>();
  const claimed = new Set<string>();
  for (const pair of wanted) {
    const row = rows.get(pair.to);
    if (row && row.userId === userId && row.conversationId === null && !claimed.has(row.id) && !files.has(pair.from)) {
      files.set(pair.from, row);
      claimed.add(row.id);
    }
  }

  const conversationId = UUID.test(chat.id) && (await taken(db, 'conversation', [chat.id])).size === 0 ? chat.id : uuidv7();

  const takenMessages = await taken(
    db,
    'message',
    chat.messages.map((message) => message.id),
  );
  // Each row gets its own id; a repeated one points at its first message.
  const messageIds = new Map<string, string>();
  const rowIds: string[] = [];
  for (const message of chat.messages) {
    const id = takenMessages.has(message.id) || messageIds.has(message.id) ? uuidv7() : message.id;
    rowIds.push(id);
    if (!messageIds.has(message.id)) {
      messageIds.set(message.id, id);
    }
  }

  const artifactCount = await db
    .selectFrom('artifact')
    .select((eb) => eb.fn.countAll<string | number>().as('n'))
    .where('userId', '=', userId)
    .executeTakeFirst();
  const room = Math.max(0, MAX_ARTIFACTS - Number(artifactCount?.n ?? 0));
  const decks = chat.artifacts.slice(0, room);
  const takenDecks = await taken(
    db,
    'artifact',
    decks.map((deck) => deck.id),
  );
  const deckIds = new Map<string, string>();
  const deckRowIds: string[] = [];
  for (const deck of decks) {
    const id = ARTIFACT_ID.test(deck.id) && !takenDecks.has(deck.id) && !deckIds.has(deck.id) ? deck.id : uuidv7();
    deckRowIds.push(id);
    if (!deckIds.has(deck.id)) {
      deckIds.set(deck.id, id);
    }
  }

  const mapping: Mapping = { messages: messageIds, files, decks: deckIds, credentials, now };
  const createdAt = pastTime(chat.createdAt, now, now);
  const updatedAt = Math.max(createdAt, pastTime(chat.updatedAt, createdAt, now));
  const messages = chat.messages.map((message, index) => {
    const at = pastTime(message.createdAt ?? message.metadata?.createdAt, createdAt, now);
    const parts = message.parts.map((part) => importedPart(part, mapping)).filter((part): part is ImportedPart => part !== null);
    if (parts.length === 0 && message.parts.length > 0) {
      parts.push({ type: 'text', text: FILES_MISSING_TEXT });
    }
    return {
      id: rowIds[index] as string,
      role: message.role,
      parts,
      metadata: importedMetadata(message, at, mapping),
      at,
    };
  });
  const lastReply = messages.findLast((message) => message.role === 'assistant')?.id ?? null;

  const credentialId = chat.credentialId === null ? null : (credentials.get(chat.credentialId) ?? null);
  const title = chat.title?.trim().slice(0, 200) || null;

  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto('conversation')
      .values({
        id: conversationId,
        userId,
        title,
        credentialId,
        // Without a credential the chat starts with the user's default model.
        modelId: credentialId ? chat.modelId : null,
        createdAt,
        updatedAt,
        lastReply,
        // Imported replies count as seen.
        seenReply: lastReply,
      })
      .execute();
    for (let start = 0; start < messages.length; start += 100) {
      await trx
        .insertInto('message')
        .values(
          messages.slice(start, start + 100).map((message, offset) => ({
            id: message.id,
            conversationId,
            role: message.role,
            parts: JSON.stringify(message.parts),
            metadata: JSON.stringify(message.metadata),
            searchText: searchTextOf(message.parts),
            seq: start + offset + 1,
            createdAt: message.at,
          })),
        )
        .execute();
    }

    if (chat.tags.length > 0) {
      // A tag the user has already keeps its spelling, as in `setTags`.
      const known = new Map(
        (
          await trx
            .selectFrom('conversationTag')
            .innerJoin('conversation', 'conversation.id', 'conversationTag.conversationId')
            .select('conversationTag.name')
            .distinct()
            .where('conversation.userId', '=', userId)
            .execute()
        ).map((row) => [row.name.toLowerCase(), row.name]),
      );
      const tags: string[] = [];
      for (const name of chat.tags) {
        const spelled = known.get(name.toLowerCase()) ?? name;
        if (!tags.some((tag) => tag.toLowerCase() === spelled.toLowerCase())) {
          tags.push(spelled);
        }
      }
      await trx
        .insertInto('conversationTag')
        .values(tags.map((name, index) => ({ conversationId, name, createdAt: now + index })))
        .execute();
    }

    for (const [index, deck] of decks.entries()) {
      const cards: ImportedChat['artifacts'][number]['cards'] = [];
      for (const card of deck.cards) {
        // Studying tells cards apart by id.
        const id = cards.some((other) => other.id === card.id) ? uuidv7() : card.id;
        cards.push({ ...card, id, box: Math.min(card.box, MAX_FLASHCARD_BOX), seenAt: card.seenAt === null ? null : Math.min(card.seenAt, now) });
      }
      const deckCreated = pastTime(deck.createdAt, now, now);
      await trx
        .insertInto('artifact')
        .values({
          id: deckRowIds[index] as string,
          userId,
          conversationId,
          kind: 'flashcards',
          title: deck.title,
          data: JSON.stringify({ cards }),
          createdAt: deckCreated,
          updatedAt: Math.max(deckCreated, pastTime(deck.updatedAt, deckCreated, now)),
        })
        .execute();
    }

    const exportedFiles = new Map(chat.files.map((file) => [file.id, file]));
    for (const [from, row] of files) {
      // A document's text comes from the export: this server may have no
      // converter, and it would read the same bytes the same way.
      const entry = exportedFiles.get(from);
      const text = row.kind === 'document' && row.text === null && entry?.text ? entry.text : null;
      const result = await trx
        .updateTable('file')
        .set({ conversationId, ...(text !== null ? { text, truncated: entry?.truncated ? 1 : 0 } : {}) })
        .where('id', '=', row.id)
        .where('userId', '=', userId)
        .where('conversationId', 'is', null)
        .executeTakeFirst();
      if (Number(result.numUpdatedRows) !== 1) {
        throw new HttpError(409, 'conflict', 'An uploaded file went to another chat meanwhile');
      }
    }
  });

  return {
    id: conversationId,
    title,
    renamed: conversationId !== chat.id,
    messages: messages.length,
    files: files.size,
    skippedFiles: chat.files.length - files.size,
    artifacts: decks.length,
    skippedArtifacts: chat.artifacts.length - decks.length,
  };
}

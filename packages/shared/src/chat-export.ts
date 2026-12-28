import { z } from 'zod';
import { HOST_DECISIONS, hostRequestSchema, takeoverReportSchema } from './agent.ts';
import { EFFORT_LEVELS, MAX_CHAT_TAGS, MAX_QUOTE_CHARS, TONES, VERBOSITY_LEVELS, tagNameSchema } from './api.ts';
import { MAX_ARTIFACT_TITLE_CHARS, MAX_FLASHCARD_BOX, MAX_FLASHCARD_CHARS, MAX_FLASHCARDS } from './artifacts.ts';
import { MAX_FILE_BYTES, MAX_FILE_TEXT_CHARS } from './files.ts';
import { MAX_SKILL_INSTRUCTIONS_CHARS, MAX_SKILL_NAME_CHARS } from './skills.ts';
import { WEB_FETCH_DECISIONS } from './web-fetch.ts';

/**
 * Format of an export file of chats. One JSON document: readable in any
 * editor, checked by the same schema in the browser and on the server, and
 * without an archive library on either side. Files travel inside as base64.
 */
export const CHAT_EXPORT_FORMAT = 'hearth-chats/1';

/** What export files start their format name with, whatever the version. */
export const CHAT_EXPORT_FORMAT_PREFIX = 'hearth-chats/';

/** Chats one export may hold. */
export const MAX_EXPORT_CHATS = 500;

/**
 * Largest export file the browser reads: it parses the whole document, and
 * browsers give up on strings of about this size.
 */
export const MAX_IMPORT_FILE_BYTES = 512 * 1024 * 1024;

/**
 * Largest request that brings one chat (without its files' bytes, which go
 * one by one): the server reads a whole body into memory.
 */
export const MAX_IMPORT_CHAT_BYTES = 32 * 1024 * 1024;

/** Messages of one imported chat. */
export const MAX_IMPORT_MESSAGES = 5_000;

/** Parts of one imported message. */
export const MAX_IMPORT_PARTS = 2_000;

/** Files of one imported chat. */
export const MAX_IMPORT_FILES = 200;

/** Artifacts of one imported chat. */
export const MAX_IMPORT_ARTIFACTS = 50;

/** Credentials an export file names. */
export const MAX_EXPORT_CREDENTIALS = 200;

/** Longest text of one part (text, reasoning, a summary). */
const MAX_PART_TEXT = 2_000_000;

/** Deepest nesting of a tool's input or output. */
const MAX_JSON_DEPTH = 64;

/** Characters of a file's bytes as base64. */
const MAX_FILE_BASE64 = Math.ceil(MAX_FILE_BYTES / 3) * 4;

/** Ids of messages, as the AI SDK and the web app write them. */
const MESSAGE_ID = /^[\w-]{1,100}$/;

/** Ids of uploaded files. */
const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Parts of tools the chat model called, named after the tool. */
const TOOL_PART = /^tool-[A-Za-z0-9_-]{1,64}$/;

/**
 * Whether a value is plain JSON (what `JSON.parse` returns) nested at most
 * `maxDepth` deep. Walks without recursion, so a deeply nested value fails
 * the check instead of the server's stack.
 *
 * @param value - The value.
 * @param maxDepth - Deepest nesting of arrays and objects.
 * @returns True if it is.
 */
function isPlainJson(value: unknown, maxDepth: number): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length > 0) {
    const [current, depth] = stack.pop() as [unknown, number];
    if (current === null || typeof current === 'string' || typeof current === 'boolean') {
      continue;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) {
        return false;
      }
      continue;
    }
    if (typeof current !== 'object' || depth >= maxDepth) {
      return false;
    }
    if (Array.isArray(current)) {
      for (const item of current) {
        stack.push([item, depth + 1]);
      }
      continue;
    }
    if (Object.getPrototypeOf(current) !== Object.prototype) {
      return false;
    }
    for (const item of Object.values(current)) {
      stack.push([item, depth + 1]);
    }
  }
  return true;
}

/** A tool's input or output: any plain JSON, bounded in depth. */
const json = z.custom<unknown>((value) => isPlainJson(value, MAX_JSON_DEPTH), { message: 'Not plain JSON, or nested too deeply' });

/** An http(s) URL with a host and no whitespace. */
const WEB_URL = /^https?:\/\/[^\s/?#@]+(?:[/?#]\S*)?$/i;

/**
 * Whether a string is an http(s) URL; links of other schemes never reach
 * the page from an imported chat.
 *
 * @param value - The string.
 * @returns True if it is.
 */
function isWebUrl(value: string): boolean {
  // A pattern, not `URL`: this package runs without DOM or Node types.
  return WEB_URL.test(value);
}

const text = (max: number) => z.string().max(max);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const amount = z.number().finite().nonnegative().max(1e9);
const time = z.number().int().nonnegative().max(8_640_000_000_000_000);
const partId = z.string().min(1).max(200);
const webUrl = z.string().max(8_000).refine(isWebUrl, { message: 'Not an http(s) URL' });

const ASSESSMENT = z.object({ model: text(200), danger: z.number().min(0).max(1), cost: amount.nullable(), at: time });

/** Data parts Hearth writes, by type; see `AgentDataParts`. */
const DATA_PARTS = new Map<string, z.ZodType>([
  ['data-notice', z.object({ level: z.enum(['info', 'warning', 'error']), text: text(100_000), code: text(100).optional() })],
  [
    'data-approval',
    z.object({
      id: count,
      host: z.string().min(1).max(255),
      port: z.number().int().min(1).max(65_535),
      state: z.enum(['pending', 'resolved']),
      url: text(8_000).optional(),
      answer: z.enum([...WEB_FETCH_DECISIONS, 'timeout']).optional(),
      research: z.object({ similar: text(8_000).nullable() }).optional(),
    }),
  ],
  ['data-progress', z.object({ id: partId, label: text(1_000), state: z.enum(['running', 'done', 'failed']), detail: text(4_000).optional() })],
  ['data-takeover', takeoverReportSchema],
  [
    'data-compaction',
    z.object({
      state: z.enum(['running', 'done', 'failed']),
      trigger: z.enum(['auto', 'manual']),
      through: text(100).optional(),
      summary: text(MAX_PART_TEXT).optional(),
      messages: count.optional(),
      tokens: count.optional(),
      tokensAfter: count.optional(),
      cost: amount.optional(),
      agent: z.boolean().optional(),
      error: text(4_000).optional(),
    }),
  ],
  ['data-workspace', z.object({ commits: count, changes: count })],
  [
    'data-hostApproval',
    z.object({
      approval: text(20),
      call: partId,
      state: z.enum(['pending', 'resolved']),
      request: hostRequestSchema,
      summary: text(4_000),
      why: text(4_000),
      chatWide: z.boolean(),
      browser: z.boolean(),
      decision: z.enum(HOST_DECISIONS).optional(),
      by: z.enum(['computer', 'browser', 'timeout']).optional(),
      assessment: ASSESSMENT.optional(),
    }),
  ],
]);

/**
 * States of tool parts an import keeps. Hearth never asks the AI SDK's tool
 * approvals, so their states have no meaning here.
 */
const TOOL_STATES = ['input-streaming', 'input-available', 'output-available', 'output-error'] as const;

const toolFields = {
  toolCallId: partId,
  title: text(500).optional(),
  state: z.enum(TOOL_STATES),
  input: json.optional(),
  rawInput: json.optional(),
  output: json.optional(),
  errorText: text(100_000).optional(),
  preliminary: z.boolean().optional(),
  providerExecuted: z.boolean().optional(),
};

/** A finished call has its result, a failed one its error. */
function toolComplete(part: { state: (typeof TOOL_STATES)[number]; output?: unknown; errorText?: string | undefined }): boolean {
  return (part.state !== 'output-available' || part.output !== undefined) && (part.state !== 'output-error' || part.errorText !== undefined);
}

const toolPart = z
  .object({ type: z.string().regex(TOOL_PART), ...toolFields })
  .refine(toolComplete, { message: 'A finished tool call lacks its output or error' });

const dynamicToolPart = z
  .object({ type: z.literal('dynamic-tool'), toolName: z.string().min(1).max(100), ...toolFields })
  .refine(toolComplete, { message: 'A finished tool call lacks its output or error' });

/**
 * The AI SDK's own parts, by type. Object schemas drop keys they do not
 * name: provider metadata (ids and signatures of the source account's
 * provider) and anything a later version adds.
 */
const PARTS = new Map<string, z.ZodType>([
  ['text', z.object({ type: z.literal('text'), text: text(MAX_PART_TEXT) })],
  ['reasoning', z.object({ type: z.literal('reasoning'), text: text(MAX_PART_TEXT) })],
  ['source-url', z.object({ type: z.literal('source-url'), sourceId: partId, url: webUrl, title: text(1_000).optional() })],
  [
    'source-document',
    z.object({
      type: z.literal('source-document'),
      sourceId: partId,
      mediaType: text(200),
      title: text(1_000),
      filename: text(255).optional(),
    }),
  ],
  ['file', z.object({ type: z.literal('file'), mediaType: text(200), filename: text(255).optional(), url: text(200) })],
  ['step-start', z.object({ type: z.literal('step-start') })],
  ['dynamic-tool', dynamicToolPart],
]);

/** A part of an imported message, checked; see {@link importedPartSchema}. */
export type ImportedPart = { type: string } & Record<string, unknown>;

/**
 * One part of an imported message. Every type Hearth stores has its own
 * schema; a type this server does not know rejects the chat rather than
 * losing part of it unnoticed.
 */
export const importedPartSchema = z.unknown().transform((value, ctx): ImportedPart => {
  const type = typeof value === 'object' && value !== null ? (value as { type?: unknown }).type : undefined;
  let schema: z.ZodType | undefined;
  if (typeof type === 'string') {
    schema = PARTS.get(type) ?? (TOOL_PART.test(type) ? toolPart : undefined);
    const data = DATA_PARTS.get(type);
    if (data) {
      schema = z.object({ type: z.literal(type), id: partId.optional(), data });
    }
  }
  if (!schema) {
    ctx.addIssue({ code: 'custom', message: `Unknown part type ${JSON.stringify(String(type).slice(0, 64))}` });
    return z.NEVER;
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    for (const issue of result.error.issues) {
      ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path });
    }
    return z.NEVER;
  }
  return result.data as ImportedPart;
});

/** Leaves out a value that does not fit, instead of the whole chat: display only. */
const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);

const RATES = z.object({ input: amount, output: amount, cacheRead: amount.optional(), cacheWrite: amount.optional() });

const CALL = z.object({
  input: count,
  cacheRead: count,
  cacheWrite: count,
  output: count,
  reasoning: count.optional(),
  tools: z.array(text(100)).max(100),
  model: text(200).optional(),
  purpose: z.enum(['rank', 'sections', 'title', 'review', 'compact', 'assess', 'command']).optional(),
  cost: z
    .object({ total: amount, input: amount.optional(), cacheRead: amount.optional(), cacheWrite: amount.optional(), output: amount.optional() })
    .optional(),
  billed: z.boolean().optional(),
  host: text(200).optional(),
  rates: RATES.optional(),
  ms: amount.optional(),
});

/**
 * Metadata of an imported message. Each field is checked on its own; one
 * that does not fit is left out. What grants rights the server sets itself
 * on import (see `MessageMetadata.imported`).
 */
const metadataSchema = z.object({
  createdAt: lenient(time),
  modelId: lenient(text(200)),
  credentialId: lenient(text(100)),
  research: lenient(z.boolean()),
  effort: lenient(z.enum(EFFORT_LEVELS)),
  verbosity: lenient(z.enum(VERBOSITY_LEVELS)),
  tone: lenient(z.enum(TONES)),
  quote: lenient(text(MAX_QUOTE_CHARS)),
  skill: lenient(z.object({ name: text(MAX_SKILL_NAME_CHARS), instructions: text(MAX_SKILL_INSTRUCTIONS_CHARS) })),
  date: lenient(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
  memoryHash: lenient(text(200)),
  skillsHash: lenient(text(200)),
  note: lenient(text(1_000_000)),
  condensed: lenient(z.boolean()),
  toolMs: lenient(z.record(partId, amount).refine((value) => Object.keys(value).length <= 10_000)),
  agent: lenient(z.object({ project: text(100), harness: text(100) })),
  usage: lenient(
    z.object({
      inputTokens: count.optional(),
      outputTokens: count.optional(),
      cachedInputTokens: count.optional(),
      contextTokens: count.optional(),
      contextWindow: count.optional(),
      cost: amount.optional(),
      reasoningTokens: count.optional(),
      calls: z.array(CALL).max(1_000).optional(),
      rates: RATES.optional(),
      billed: z.boolean().optional(),
      helpers: z.array(CALL).max(1_000).optional(),
    }),
  ),
});

/** One message of an imported chat; system messages never come in. */
export const importedMessageSchema = z.object({
  id: z.string().regex(MESSAGE_ID),
  role: z.enum(['user', 'assistant']),
  createdAt: time.optional(),
  parts: z.array(importedPartSchema).max(MAX_IMPORT_PARTS),
  metadata: metadataSchema.optional(),
});

/** See {@link importedMessageSchema}. */
export type ImportedMessage = z.infer<typeof importedMessageSchema>;

/** What an export says about a file of a chat; its bytes go separately. */
const fileFields = {
  id: z.string().regex(FILE_ID),
  name: z.string().min(1).max(255),
  mediaType: text(200),
  kind: z.enum(['image', 'document', 'text']),
  size: count,
  text: text(MAX_FILE_TEXT_CHARS).nullable(),
  truncated: z.boolean(),
};

/** A flashcard deck of an imported chat. */
const artifactSchema = z.object({
  id: text(100),
  kind: z.literal('flashcards'),
  title: z.string().trim().min(1).max(MAX_ARTIFACT_TITLE_CHARS),
  createdAt: time,
  updatedAt: time,
  cards: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        front: z.string().min(1).max(MAX_FLASHCARD_CHARS),
        back: z.string().min(1).max(MAX_FLASHCARD_CHARS),
        box: z.number().int().min(0).max(MAX_FLASHCARD_BOX),
        seenAt: time.nullable(),
      }),
    )
    .min(1)
    .max(MAX_FLASHCARDS),
});

/** One chat as the import request carries it: everything but the files' bytes. */
export const importedChatSchema = z.object({
  id: text(100),
  title: text(500).nullable(),
  createdAt: time,
  updatedAt: time,
  credentialId: text(100).nullable(),
  modelId: text(200).nullable(),
  tags: z.array(tagNameSchema).max(MAX_CHAT_TAGS),
  messages: z.array(importedMessageSchema).max(MAX_IMPORT_MESSAGES),
  files: z.array(z.object(fileFields)).max(MAX_IMPORT_FILES),
  artifacts: z.array(artifactSchema).max(MAX_IMPORT_ARTIFACTS),
});

/** See {@link importedChatSchema}. */
export type ImportedChat = z.infer<typeof importedChatSchema>;

/**
 * Brings one chat in (`POST /api/transfer/chats`): the chat, which upload
 * took each of its files, and which of the importing user's credentials
 * stands for each credential of the export (null: none, the user's
 * default model then).
 */
export const importChatRequestSchema = z
  .object({
    chat: importedChatSchema,
    files: z
      .array(z.object({ from: z.string().regex(FILE_ID), to: z.string().regex(FILE_ID) }).strict())
      .max(MAX_IMPORT_FILES),
    credentials: z
      .array(z.object({ from: text(100), to: text(100).nullable() }).strict())
      .max(MAX_EXPORT_CREDENTIALS),
  })
  .strict();

/** See {@link importChatRequestSchema}. */
export type ImportChatRequest = z.infer<typeof importChatRequestSchema>;

/** What importing one chat did. */
export interface ImportChatResult {
  /** The chat's id on this server. */
  id: string;
  /** Its title. */
  title: string | null;
  /** True when its id was taken here and it got a new one. */
  renamed: boolean;
  /** Messages imported. */
  messages: number;
  /** Files imported. */
  files: number;
  /** Files of the export that did not come in (not uploaded, or of another chat). */
  skippedFiles: number;
  /** Flashcard decks imported. */
  artifacts: number;
  /** Decks left out because the account has as many as it may. */
  skippedArtifacts: number;
}

/** Asks for an export of some of the user's chats (`POST /api/transfer/export`). */
export const exportChatsRequestSchema = z
  .object({ ids: z.array(z.string().min(1).max(100)).min(1).max(MAX_EXPORT_CHATS) })
  .strict();

/** A credential an exported chat used: never its key, only what helps to map it. */
export interface ExportedCredential {
  id: string;
  kind: string;
  label: string;
}

/** A file of an exported chat with its bytes. */
export interface ExportedFile {
  id: string;
  name: string;
  mediaType: string;
  kind: 'image' | 'document' | 'text';
  size: number;
  /** What the model reads of a document or text file; null for images. */
  text: string | null;
  truncated: boolean;
  /** The bytes, base64. */
  data: string;
}

/** A flashcard deck of an exported chat. */
export interface ExportedArtifact {
  id: string;
  kind: 'flashcards';
  title: string;
  createdAt: number;
  updatedAt: number;
  cards: { id: string; front: string; back: string; box: number; seenAt: number | null }[];
}

/** A message of an exported chat, as stored. */
export interface ExportedMessage {
  id: string;
  role: 'user' | 'assistant';
  createdAt: number;
  parts: unknown[];
  metadata?: unknown;
}

/** One chat of an export file. */
export interface ExportedChat {
  id: string;
  title: string | null;
  createdAt: number;
  updatedAt: number;
  credentialId: string | null;
  modelId: string | null;
  tags: string[];
  messages: ExportedMessage[];
  files: ExportedFile[];
  artifacts: ExportedArtifact[];
}

/** An export file (`hearth-chats/1`). */
export interface ChatExport {
  format: typeof CHAT_EXPORT_FORMAT;
  /** When it was written, epoch milliseconds. */
  exportedAt: number;
  /** Version of the server that wrote it. */
  server: string;
  /** The credentials the chats used. */
  credentials: ExportedCredential[];
  chats: ExportedChat[];
}

/**
 * The outline of an export file the browser checks before it offers the
 * chats: every chat is checked in full by the server when it comes in, so
 * one broken chat does not stop the others.
 */
export const chatExportFileSchema = z.object({
  format: z.literal(CHAT_EXPORT_FORMAT),
  exportedAt: time,
  server: text(100).optional(),
  credentials: z.array(z.object({ id: text(100), kind: text(40), label: text(200) })).max(MAX_EXPORT_CREDENTIALS),
  chats: z
    .array(
      z
        .object({
          id: text(100),
          title: text(500).nullable(),
          updatedAt: time,
          credentialId: text(100).nullable(),
          modelId: text(200).nullable(),
          tags: z.array(z.string().max(100)).max(100),
          messages: z.array(z.unknown()).max(MAX_IMPORT_MESSAGES),
          files: z
            .array(z.object({ id: text(100), name: text(255), data: text(MAX_FILE_BASE64) }).loose())
            .max(MAX_IMPORT_FILES),
        })
        .loose(),
    )
    .max(MAX_EXPORT_CHATS),
});

/** See {@link chatExportFileSchema}. */
export type ChatExportOutline = z.infer<typeof chatExportFileSchema>;

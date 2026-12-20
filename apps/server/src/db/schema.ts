import type { ProviderKind } from '@hearth/shared';
import type { Generated } from 'kysely';

/**
 * Row of the Better Auth `user` table, limited to the columns this app reads.
 * Better Auth owns the table and its migrations.
 */
export interface UserTable {
  id: string;
  email: string;
  name: string;
  role: string | null;
  /** Set by the admin plugin; 0/1 on SQLite. */
  banned: boolean | number | null;
  /** End of a ban; Date on Postgres, a timestamp or ISO string on SQLite. */
  banExpires: Date | string | number | null;
}

/**
 * Row of `providerCredential`: one API key (or endpoint) of one user.
 */
export interface ProviderCredentialTable {
  id: string;
  userId: string;
  kind: ProviderKind;
  label: string;
  baseUrl: string | null;
  /** AES-GCM token produced by {@link SecretBox.encrypt}, bound to `userId:id`. */
  encryptedKey: string | null;
  keyHint: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * Row of `conversation`.
 */
export interface ConversationTable {
  id: string;
  userId: string;
  title: string | null;
  credentialId: string | null;
  modelId: string | null;
  createdAt: number;
  updatedAt: number;
  /** Id of the last reply that finished, set as it is stored. */
  lastReply: string | null;
  /** Id of the last reply the user saw (`POST …/seen`). */
  seenReply: string | null;
}

/**
 * Row of `message`. `parts` and `metadata` hold JSON, stored as text so the
 * schema is identical on SQLite and Postgres.
 */
export interface MessageTable {
  id: string;
  conversationId: string;
  role: 'system' | 'user' | 'assistant';
  parts: string;
  metadata: string | null;
  /** Position within the conversation, starting at 1. */
  seq: number;
  createdAt: number;
  /** Visible text, folded for the chat search (`search-text.ts`); null before migration 0021 filled it. */
  searchText: string | null;
}

/**
 * Row of `userSetting`: one setting of one user, JSON-encoded.
 */
export interface UserSettingTable {
  userId: string;
  key: string;
  value: string;
  updatedAt: number;
}

/**
 * Row of `openRouterAccess`: which hosts of a model an OpenRouter
 * credential may use, as the last check found.
 */
export interface OpenRouterAccessTable {
  credentialId: string;
  modelId: string;
  /** JSON array of host slugs the account rules out. */
  blocked: string;
  /** JSON array of host slugs it may use. */
  allowed: string;
  checkedAt: number;
}

/**
 * Row of `setting`: a key with a JSON-encoded value.
 */
export interface SettingTable {
  key: string;
  value: string;
}

/**
 * Row of `device`: a paired computer. Only the SHA-256 hash of its token is
 * stored.
 */
export interface DeviceTable {
  id: string;
  userId: string;
  name: string;
  tokenHash: string;
  createdAt: number;
  lastUsedAt: number | null;
  /** Idle minutes until the device stops its VM; null: the default. */
  idleMinutes: number | null;
  /** 1 if Jev checks the agent's changes before they are taken over, else 0. */
  jevReview: Generated<number>;
  /** The device's last apps report (`AppsReport` as JSON), or null. */
  apps: string | null;
  /** hearth version the device reported at its last connection, or null. */
  harnessVersion: string | null;
}

/**
 * Row of `devicePairing`: a pairing in progress or recently finished.
 */
export interface DevicePairingTable {
  id: string;
  /** SHA-256 of the device code the device polls with. */
  deviceCodeHash: string;
  /** Code the user confirms, stored without the dash. */
  userCode: string;
  name: string;
  status: 'pending' | 'approved' | 'denied';
  /** Account that approved or denied. */
  userId: string | null;
  /** Device created on approval. */
  deviceId: string | null;
  /** The new device's token, encrypted, until the device fetched it. */
  encryptedToken: string | null;
  createdAt: number;
  expiresAt: number;
  /** Address the pairing was started from; null for pairings before 0.1.20. */
  requestIp: string | null;
}

/**
 * Row of `memory`: something a user wants every chat and agent to know.
 */
export interface MemoryTable {
  id: string;
  userId: string;
  text: string;
  /** `user`, `chat` or `agent`. */
  source: string;
  /** The chat a model stored it in, if any. */
  conversationId: string | null;
  /** 1 while a model's suggestion waits for the user, else 0. */
  pending: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Row of `chatLink`: a conversation whose replies come from an agent in a
 * project on one of the user's devices.
 */
export interface ChatLinkTable {
  conversationId: string;
  deviceId: string;
  project: string;
  harness: string;
  createdAt: number;
  /** 1: take the agent's work over after every reply; 0: only on request. */
  autosync: number;
}

/**
 * Row of `deviceProject`: a project a device offers to web chats, kept so
 * it shows up while the device is offline.
 */
export interface DeviceProjectTable {
  deviceId: string;
  name: string;
  /** JSON array of harness names. */
  harnesses: string;
  updatedAt: number;
}

/**
 * Row of `appTemplate`: an own program of an account, sent to all of its
 * devices. Lists are JSON arrays of strings.
 */
export interface AppTemplateTable {
  id: string;
  userId: string;
  /** App name on the devices; unique per account, never changes. */
  name: string;
  title: string;
  description: string | null;
  /** `AppKind`. */
  kind: string;
  packages: string;
  script: string;
  hosts: string;
  path: string;
  requires: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * Row of `file`: an upload of a user, attached to a chat by its first
 * message. The bytes lie in `<dataDir>/files/<id>`.
 */
export interface FileTable {
  id: string;
  userId: string;
  /** Set when a message first refers to it. */
  conversationId: string | null;
  name: string;
  mediaType: string;
  /** `ChatFileKind`. */
  kind: string;
  size: number;
  /** What the model reads of a document or text file, cut to `MAX_FILE_TEXT_CHARS`. */
  text: string | null;
  /** 1 if `text` was cut. */
  truncated: number;
  createdAt: number;
}

/**
 * Row of `fileVectors`: the embeddings of a long document's sections, made
 * once and kept, so a search in it embeds only the question.
 */
export interface FileVectorsTable {
  fileId: string;
  /** Embedding model the vectors come from; another model starts over. */
  model: string;
  /** Hash of the embedded section texts; a different split starts over. */
  hash: string;
  /** JSON array, one base64 float32 vector (or null, not yet embedded) per section. */
  vectors: string;
  updatedAt: number;
}

/**
 * Row of `costDay`: what a user spent on one day, in millionths of a dollar.
 */
export interface CostDayTable {
  userId: string;
  /** YYYY-MM-DD in the server's time zone. */
  day: string;
  microdollars: number;
}

/**
 * Row of `userLimit`: a user's own daily cost limit.
 */
export interface UserLimitTable {
  userId: string;
  /** Millionths of a dollar, or null for none. */
  dailyMicrodollars: number | null;
  updatedAt: number;
}

/**
 * Kysely database schema of the tables this app queries.
 */
/**
 * Row of `toolContent`: the whole content behind a tool call's prompt
 * injection warning, as JSON (`StoredToolContent`).
 */
export interface ToolContentTable {
  conversationId: string;
  toolCallId: string;
  content: string;
  createdAt: number;
}

/**
 * Row of `openRouterPin`: the OpenRouter host a user pinned a model to.
 */
export interface OpenRouterPinTable {
  userId: string;
  modelId: string;
  /** The provider's slug for `provider.order`. */
  host: string;
  updatedAt: number;
}

/**
 * Row of `conversationTag`: a tag the user put on a chat.
 */
export interface ConversationTagTable {
  conversationId: string;
  name: string;
  createdAt: number;
}

/**
 * Row of `skill`: instructions a user wrote for a kind of task.
 */
export interface SkillTable {
  id: string;
  userId: string;
  name: string;
  description: string;
  instructions: string;
  /** 1 while chats see it, else 0. */
  enabled: number;
  createdAt: number;
  updatedAt: number;
  /** Key of the built-in template it was made from, if any. */
  template: string | null;
  /** Language of that template (`de`, `en`). */
  templateLang: string | null;
  /** Fingerprint of the template text the skill was last made from; its own differs once the user changed it. */
  templateHash: string | null;
}

/** Something a chat made that lives on its own, such as a flashcard deck. */
export interface ArtifactTable {
  id: string;
  userId: string;
  /** The chat it came from; null once that was deleted. */
  conversationId: string | null;
  /** `flashcards`. */
  kind: string;
  title: string;
  /** The content as JSON; for decks `{ cards: Flashcard[] }`. */
  data: string;
  createdAt: number;
  updatedAt: number;
}

/** A skill the admin set up for every account of the server. */
export interface ServerSkillTable {
  id: string;
  name: string;
  description: string;
  instructions: string;
  /** 1 while accounts see it, else 0. */
  enabled: number;
  createdAt: number;
  updatedAt: number;
}

/** A user switched a skill of the admin off for themselves. */
export interface ServerSkillOffTable {
  userId: string;
  skillId: string;
}

export interface DB {
  user: UserTable;
  providerCredential: ProviderCredentialTable;
  conversation: ConversationTable;
  message: MessageTable;
  setting: SettingTable;
  device: DeviceTable;
  devicePairing: DevicePairingTable;
  chatLink: ChatLinkTable;
  deviceProject: DeviceProjectTable;
  appTemplate: AppTemplateTable;
  file: FileTable;
  fileVectors: FileVectorsTable;
  memory: MemoryTable;
  costDay: CostDayTable;
  userLimit: UserLimitTable;
  toolContent: ToolContentTable;
  openRouterPin: OpenRouterPinTable;
  conversationTag: ConversationTagTable;
  userSetting: UserSettingTable;
  openRouterAccess: OpenRouterAccessTable;
  skill: SkillTable;
  serverSkill: ServerSkillTable;
  artifact: ArtifactTable;
  serverSkillOff: ServerSkillOffTable;
}

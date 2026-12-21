import { Chat } from '@ai-sdk/react';
import {
  CLIENT_ID_HEADER,
  type ConversationDetail,
  DEFAULT_TONE,
  DEFAULT_VERBOSITY,
  type EffortLevel,
  type ModelSelection,
  type Tone,
  type Verbosity,
} from '@hearth/shared';
import { DefaultChatTransport } from 'ai';
import { useSyncExternalStore } from 'react';
import { api, type ChatMessage } from '@/lib/api.ts';
import { CLIENT_ID } from '@/lib/client-id.ts';
import { autoAssessEnabled } from '@/lib/preferences.tsx';
import { queryClient } from '@/lib/query-client.ts';
import { queryKeys } from '@/lib/queries.ts';

/**
 * A live chat session plus the model its next request should use.
 */
export interface ChatEntry {
  /** AI SDK chat state machine; survives unmounting of the chat view. */
  chat: Chat<ChatMessage>;
  /** Read at request time, so model changes apply to the next message. */
  selection: { current: ModelSelection | null };
  /** Research mode of the next request, read at request time like the model. */
  research: { current: boolean };
  /** Thinking effort of the next request; null for the provider's default. */
  effort: { current: EffortLevel | null };
  /** Answer length of the next request. */
  verbosity: { current: Verbosity };
  /** Tone of the next request. */
  tone: { current: Tone };
  /**
   * The server may still be writing a reply this tab never saw, e.g. after
   * a reload; {@link resumeReply} picks it up once.
   */
  resumable: boolean;
  /** Another page changed the chat while this one streamed; reload it afterwards. */
  stale: boolean;
  /** When the current answer last sent bytes (the server sends a keepalive every 25 s). */
  lastByte: number;
  /** Whether the last request for the running reply found one on the server. */
  replayed: boolean;
  /** Whether the server answered the latest request; a send that never arrived is not picked up. */
  answered: boolean;
  /** Whether the latest answer reached its `finish` chunk; a proxy may end a broken one without an error. */
  finished: boolean;
  /** The connection broke while the page was hidden; pick the reply up once it shows. */
  interrupted: boolean;
  /** Picking up the running reply after a break; one at a time. */
  recovery: Promise<void> | null;
  /** Called once the server answers a request for the running reply. */
  reached: (() => void) | null;
  /** Loading the chat after another page changed it; one at a time. */
  syncing: Promise<void> | null;
  /** Another change came in while loading; load once more afterwards. */
  syncAgain: boolean;
  /**
   * The user message this page sent last, until the server confirms it
   * stored it. Loading the stored chat keeps it, so a send that broke on
   * the way does not take the message with it.
   */
  sending: string | null;
}

/**
 * A replay of a running reply starts from its beginning (`GET …/stream`),
 * so the AI SDK rebuilds the message it already shows in place instead of
 * appending to it. The half-written answer stays on screen until the
 * replay overtakes it.
 */
class ReplayTransport extends DefaultChatTransport<ChatMessage> {
  readonly resumeStreamIsReplay = true;
}

/** Without a byte for this long while the page is visible, an answer's connection is dead. */
const SILENT_MS = 30_000;
/** How long a page that shows again gets for what the network kept meanwhile. */
const VISIBLE_GRACE_MS = 3_000;
/** Waits before asking again for a reply whose connection broke (the network wakes up after the page). */
const RECOVER_WAITS_MS = [0, 1_500, 4_000, 10_000];
/** How the server's last chunk of a reply starts on the wire. */
const FINISH_CHUNK = 'data: {"type":"finish"';

// Chats live outside React on purpose. If useChat owned them, it would stop
// them on unmount — including React StrictMode's simulated unmount right after
// the first mount, which silently dropped the first message of a new chat. It
// also lets a reply keep streaming while the user looks at another chat.
const entries = new Map<string, ChatEntry>();

function refreshConversationList(): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.conversations, exact: true });
  // A reply may have saved or changed a flashcard deck.
  void queryClient.invalidateQueries({ queryKey: queryKeys.artifacts });
}

/**
 * Puts a message the server stored outside a chat request (a takeover
 * report) into the open chat and the cache: replaces the message with the
 * same id or appends it.
 *
 * @param conversationId - Conversation id.
 * @param message - The stored message.
 */
export function upsertMessage(conversationId: string, message: ChatMessage): void {
  const merge = (messages: ChatMessage[]) =>
    messages.some((candidate) => candidate.id === message.id)
      ? messages.map((candidate) => (candidate.id === message.id ? message : candidate))
      : [...messages, message];
  const entry = entries.get(conversationId);
  if (entry) {
    entry.chat.messages = merge(entry.chat.messages);
  }
  queryClient.setQueryData<ConversationDetail<ChatMessage>>(queryKeys.conversation(conversationId), (current) =>
    current ? { ...current, messages: merge(current.messages) } : current,
  );
}

/**
 * Returns the chat session of a conversation, creating it on first use.
 *
 * @param conversationId - Conversation id; also the chat id.
 * @param initialMessages - Stored messages, used only when the session is created.
 * @param initialSelection - Model for the first request, used only when the session is created.
 * @param initialResearch - Research mode for the first request; by default as
 *   in the newest user message.
 * @param initialEffort - Thinking effort for the first request; by default as
 *   in the newest user message.
 * @param initialVerbosity - Answer length for the first request; by default
 *   as in the newest user message.
 * @param initialTone - Tone for the first request; by default as in the
 *   newest user message.
 * @returns The session entry.
 */
export function getChat(
  conversationId: string,
  initialMessages: ChatMessage[],
  initialSelection: ModelSelection | null,
  initialResearch = lastResearch(initialMessages),
  initialEffort = lastEffort(initialMessages),
  initialVerbosity = lastVerbosity(initialMessages),
  initialTone = lastTone(initialMessages),
): ChatEntry {
  const existing = entries.get(conversationId);
  if (existing) {
    return existing;
  }

  const selection = { current: initialSelection };
  const research = { current: initialResearch };
  const effort = { current: initialEffort };
  const verbosity = { current: initialVerbosity };
  const tone = { current: initialTone };
  const chat: Chat<ChatMessage> = new Chat<ChatMessage>({
    id: conversationId,
    messages: initialMessages,
    transport: new ReplayTransport({
      api: `/api/conversations/${encodeURIComponent(conversationId)}/chat`,
      headers: { [CLIENT_ID_HEADER]: CLIENT_ID },
      fetch: (input, init) => watchedFetch(entry, input, init),
      prepareReconnectToStreamRequest: () => ({ api: `/api/conversations/${encodeURIComponent(conversationId)}/stream` }),
      // The server owns the history; only the newest message is sent.
      prepareSendMessagesRequest: ({ messages }) => ({
        body: {
          message: messages.at(-1),
          // The server keeps no metadata of the page; the quote goes on its own.
          ...(messages.at(-1)?.metadata?.quote ? { quote: messages.at(-1)?.metadata?.quote } : {}),
          // The server reads the chosen skill by name from the user's own list.
          ...(messages.at(-1)?.metadata?.skill ? { skill: messages.at(-1)?.metadata?.skill?.name } : {}),
          credentialId: selection.current?.credentialId,
          modelId: selection.current?.modelId,
          research: research.current,
          assess: autoAssessEnabled(),
          ...(effort.current ? { effort: effort.current } : {}),
          ...(verbosity.current !== DEFAULT_VERBOSITY ? { verbosity: verbosity.current } : {}),
          ...(tone.current !== DEFAULT_TONE ? { tone: tone.current } : {}),
        },
      }),
    }),
    onFinish: ({ isDisconnect, isAbort, isError }) => {
      // The phone dropped the connection (app in the background), or a
      // proxy ended it early: the server goes on writing, this page picks
      // the reply up again. A message that never reached the server keeps
      // its error and retry.
      if (!isAbort && entry.answered && !entry.finished && (isDisconnect || !isError)) {
        entry.interrupted = true;
        // Before React draws the error the SDK just set.
        setReconnecting(conversationId, true);
        if (document.visibilityState === 'visible') {
          // After the SDK has finished with the broken request.
          window.setTimeout(() => void recover(conversationId), 0);
        }
        return;
      }
      queryClient.setQueryData<ConversationDetail<ChatMessage>>(queryKeys.conversation(conversationId), (current) =>
        current ? { ...current, messages: chat.messages } : current,
      );
      refreshConversationList();
      // The server generates the title in the background, shortly after the reply.
      window.setTimeout(refreshConversationList, 2500);
      if (entry.stale) {
        void syncChat(conversationId);
      }
    },
  });

  // A reply runs while the newest stored message is the user's: the server
  // stores the reply when it ends.
  const entry: ChatEntry = {
    chat,
    selection,
    research,
    effort,
    verbosity,
    tone,
    resumable: initialMessages.at(-1)?.role === 'user',
    stale: false,
    lastByte: Date.now(),
    replayed: false,
    answered: false,
    finished: false,
    interrupted: false,
    recovery: null,
    reached: null,
    syncing: null,
    syncAgain: false,
    sending: null,
  };
  entries.set(conversationId, entry);
  watchVisibility();
  return entry;
}

/**
 * `fetch` for a chat's answers that notes when bytes arrive, so a
 * connection the phone left open but dead is noticed, and whether the
 * server had a running reply to replay.
 */
async function watchedFetch(entry: ChatEntry, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  entry.answered = false;
  entry.finished = false;
  // Silence counts from the request on. It counted from the last reply's
  // last byte before, so a send still on its way (a phone back from the
  // background) looked dead at once and was cut off.
  entry.lastByte = Date.now();
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const sends = url.endsWith('/chat');
  if (sends) {
    entry.sending = entry.chat.messages.findLast((message) => message.role === 'user')?.id ?? null;
    unsent.set(entry.chat.id, false);
  }
  const response = await fetch(input, init);
  entry.answered = true;
  entry.lastByte = Date.now();
  if (sends && response.ok) {
    // The server stores the message before it answers.
    entry.sending = null;
    // The server runs the reply now; the chat list shows that.
    refreshConversationList();
  }
  if (url.endsWith('/stream')) {
    entry.replayed = response.status === 200;
    entry.reached?.();
  }
  if (!response.body || response.status === 204) {
    return response;
  }
  const decoder = new TextDecoder();
  let tail = '';
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        entry.lastByte = Date.now();
        // The chunk that ends a reply; inside a JSON string its quotes
        // would be escaped, so page text cannot fake it.
        const text = tail + decoder.decode(chunk, { stream: true });
        if (text.includes(FINISH_CHUNK)) {
          entry.finished = true;
        }
        tail = text.slice(-FINISH_CHUNK.length);
        controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

let watching = false;
let visibleSince = Date.now();

/**
 * Once per page: when it shows again, replies whose connection broke in the
 * background are picked up; while it shows, an answer that stays silent
 * past the server's keepalive is read anew.
 */
function watchVisibility(): void {
  if (watching) {
    return;
  }
  watching = true;
  const check = () => {
    if (document.visibilityState !== 'visible') {
      return;
    }
    for (const [id, entry] of entries) {
      if (entry.interrupted) {
        void recover(id);
      } else if (
        streaming(entry) &&
        !entry.recovery &&
        Date.now() - entry.lastByte > SILENT_MS &&
        Date.now() - visibleSince >= VISIBLE_GRACE_MS
      ) {
        // Stopping here only ends this page's reading; the server writes on,
        // or never got the message, which stays (`withUnsent`).
        void entry.chat.stop().then(() => recover(id));
      }
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      visibleSince = Date.now();
      check();
      // A connection that died quietly in the background (the network
      // dropped it) shows no error; what is still alive delivers by then.
      window.setTimeout(check, VISIBLE_GRACE_MS);
    }
  });
  window.setInterval(check, 10_000);
}

/** A yes or no per chat that the chat view follows. */
class ChatFlags {
  private ids = new Set<string>();
  private readonly listeners = new Set<() => void>();

  /** Sets the flag of a chat and tells the views if it changed. */
  set(conversationId: string, on: boolean): void {
    if (this.ids.has(conversationId) === on) {
      return;
    }
    this.ids = new Set(this.ids);
    if (on) {
      this.ids.add(conversationId);
    } else {
      this.ids.delete(conversationId);
    }
    for (const listener of this.listeners) {
      listener();
    }
  }

  /** Whether the flag of a chat is set. */
  has(conversationId: string): boolean {
    return this.ids.has(conversationId);
  }

  /** For `useSyncExternalStore`. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
}

const reconnecting = new ChatFlags();
const unsent = new ChatFlags();

function setReconnecting(conversationId: string, on: boolean): void {
  reconnecting.set(conversationId, on);
}

/**
 * Whether a chat is picking up its running reply after the connection
 * broke; the chat shows that instead of an error meanwhile.
 *
 * @param conversationId - Conversation id.
 * @returns True while it reconnects.
 */
export function useReconnecting(conversationId: string): boolean {
  return useSyncExternalStore(reconnecting.subscribe, () => reconnecting.has(conversationId));
}

/**
 * Stands for "the newest message never reached the server" where the chat
 * shows a reply's error; its retry sends the message again.
 */
export const UNSENT_ERROR = new Error('message_unsent');

/**
 * Whether the newest message of a chat never reached the server: the send
 * broke on the way, and the stored chat lacks it.
 *
 * @param conversationId - Conversation id.
 * @returns True until it is sent again.
 */
export function useUnsent(conversationId: string): boolean {
  return useSyncExternalStore(unsent.subscribe, () => unsent.has(conversationId));
}

/**
 * Picks up the reply the server is writing after this page lost it (the
 * connection broke, or the page was reloaded): the server sends it again
 * from its start and the shown message is rebuilt in place. Tries a few
 * times while the network wakes up; a reply that ended meanwhile is loaded
 * as stored. Concurrent calls share one attempt.
 *
 * @param conversationId - Conversation id.
 */
function recover(conversationId: string): Promise<void> {
  const entry = entries.get(conversationId);
  if (!entry) {
    return Promise.resolve();
  }
  if (entry.recovery) {
    return entry.recovery;
  }
  entry.interrupted = false;
  const attempt = (async () => {
    setReconnecting(conversationId, true);
    try {
      for (const wait of RECOVER_WAITS_MS) {
        if (wait > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, wait));
        }
        if (entries.get(conversationId) !== entry || streaming(entry)) {
          return;
        }
        entry.replayed = false;
        entry.interrupted = false;
        let answered = false;
        const reached = new Promise<void>((resolve) => {
          entry.reached = () => {
            answered = true;
            resolve();
          };
        });
        const run = entry.chat.resumeStream();
        await Promise.race([run, reached]);
        entry.reached = null;
        if (answered && entry.replayed) {
          // The replay may run for minutes; a later break starts a
          // recovery of its own.
          return;
        }
        await run;
        if (entry.chat.status === 'error') {
          // Still no connection: wait and try again.
          continue;
        }
        if (!entry.replayed) {
          // Nothing running any more: the reply ended while this page was away.
          await loadStored(entry, conversationId);
        }
        return;
      }
    } finally {
      setReconnecting(conversationId, false);
      entry.recovery = null;
    }
  })();
  entry.recovery = attempt;
  return attempt;
}

/** Takes the chat as the server stored it, unless something started here meanwhile. */
async function loadStored(entry: ChatEntry, conversationId: string): Promise<void> {
  const fresh = await api.conversations.get(conversationId, { live: true }).catch(() => null);
  if (!fresh || entries.get(conversationId) !== entry || streaming(entry)) {
    return;
  }
  const messages = withUnsent(entry, fresh.messages);
  if (!sameMessages(entry.chat.messages, messages)) {
    entry.chat.messages = messages;
  }
  queryClient.setQueryData(queryKeys.conversation(conversationId), fresh);
}

/**
 * The stored messages, plus the message this page sent last when the server
 * never got it (the send broke on the way). Taking the stored chat as it is
 * made such a message vanish, text and all; the chat now offers to send it
 * again.
 */
function withUnsent(entry: ChatEntry, stored: ChatMessage[]): ChatMessage[] {
  const id = entry.sending;
  const message = id ? entry.chat.messages.find((candidate) => candidate.id === id) : undefined;
  if (!message || stored.some((candidate) => candidate.id === id)) {
    if (message) {
      entry.sending = null;
    }
    unsent.set(entry.chat.id, false);
    return stored;
  }
  unsent.set(entry.chat.id, true);
  return [...stored, message];
}

function sameMessages(a: ChatMessage[], b: ChatMessage[]): boolean {
  return a.length === b.length && JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The stored messages, keeping the half-written reply this page shows when
 * the server is still writing it: its replay replaces it in place, so it
 * does not vanish in between.
 */
function withShownReply(shown: ChatMessage[], stored: ChatMessage[]): ChatMessage[] {
  const reply = shown.at(-1);
  const question = stored.at(-1);
  return question?.role === 'user' && reply?.role === 'assistant' && shown.at(-2)?.id === question.id ? [...stored, reply] : stored;
}

function streaming(entry: ChatEntry): boolean {
  return entry.chat.status === 'submitted' || entry.chat.status === 'streaming';
}

/**
 * Loads a chat anew after another page changed it (the phone wrote while
 * the laptop shows it), and follows a reply that page started. A chat
 * streaming here waits until its reply ends; one this tab has not opened is
 * dropped from the cache, so opening it loads it fresh.
 *
 * @param conversationId - Conversation id.
 */
export async function syncChat(conversationId: string): Promise<void> {
  const entry = entries.get(conversationId);
  if (!entry) {
    queryClient.removeQueries({ queryKey: queryKeys.conversation(conversationId), exact: true });
    return;
  }
  if (streaming(entry) || entry.recovery) {
    entry.stale = true;
    return;
  }
  // The page coming back and the live connection opening again both ask;
  // one load is enough, a change during it loads once more.
  if (entry.syncing) {
    entry.syncAgain = true;
    return entry.syncing;
  }
  entry.stale = false;
  const load = (async () => {
    do {
      entry.syncAgain = false;
      // Never an old copy of the service worker: it would take back what
      // the page already shows.
      const fresh = await api.conversations.get(conversationId, { live: true }).catch(() => null);
      // Something may have started here meanwhile, or the chat was closed.
      if (!fresh || entries.get(conversationId) !== entry || streaming(entry) || entry.recovery) {
        return;
      }
      const messages = withUnsent(entry, withShownReply(entry.chat.messages, fresh.messages));
      if (!sameMessages(entry.chat.messages, messages)) {
        entry.chat.messages = messages;
      }
      queryClient.setQueryData(queryKeys.conversation(conversationId), fresh);
      if (fresh.messages.at(-1)?.role === 'user') {
        entry.resumable = false;
        await recover(conversationId);
        return;
      }
    } while (entry.syncAgain);
  })();
  entry.syncing = load;
  try {
    await load;
  } finally {
    entry.syncing = null;
  }
}

/**
 * Brings every chat of this tab up to date after a break in the connection,
 * during which changes may have gone unannounced.
 */
export function resyncChats(): void {
  refreshConversationList();
  // Chats without a session are loaded fresh when opened.
  queryClient.removeQueries({
    predicate: ({ queryKey }) => queryKey.length === 2 && queryKey[0] === 'conversations' && !entries.has(String(queryKey[1])),
  });
  for (const id of entries.keys()) {
    void syncChat(id);
  }
}

/**
 * Picks up a reply the server is still writing for a session this tab just
 * created, e.g. after a reload: the server sends it again from its start.
 * Runs once per session; a session that streams in this tab already has
 * the reply.
 *
 * @param conversationId - Conversation id.
 */
export async function resumeReply(conversationId: string): Promise<void> {
  const entry = entries.get(conversationId);
  if (!entry?.resumable) {
    return;
  }
  entry.resumable = false;
  await recover(conversationId);
}

/**
 * Stops the reply of a conversation. Closing the page does not, so the
 * server is told; then this tab stops reading.
 *
 * @param conversationId - Conversation id.
 */
export async function stopReply(conversationId: string): Promise<void> {
  // The reply ends anyway once this tab stops reading if the server is
  // gone; nothing to report then.
  await api.conversations.stop(conversationId).catch(() => undefined);
  await entries.get(conversationId)?.chat.stop();
}


/**
 * Whether the newest user message was sent in research mode; the server
 * stores the flag with the message, so a chat opens as it was left.
 *
 * @param messages - Stored messages.
 * @returns True if research mode was on.
 */
export function lastResearch(messages: ChatMessage[]): boolean {
  return messages.findLast((message) => message.role === 'user')?.metadata?.research === true;
}

/**
 * The thinking effort the newest user message was sent with; the server
 * stores it with the message, so a chat opens as it was left.
 *
 * @param messages - Stored messages.
 * @returns The level, or null for the provider's default.
 */
export function lastEffort(messages: ChatMessage[]): EffortLevel | null {
  return messages.findLast((message) => message.role === 'user')?.metadata?.effort ?? null;
}

/**
 * The answer length the newest user message was sent with; the server
 * stores it with the message, so a chat opens as it was left.
 *
 * @param messages - Stored messages.
 * @returns The length; medium for chats from before it existed.
 */
export function lastVerbosity(messages: ChatMessage[]): Verbosity {
  return messages.findLast((message) => message.role === 'user')?.metadata?.verbosity ?? DEFAULT_VERBOSITY;
}

/**
 * The tone the newest user message was sent with, so a chat opens as it
 * was left.
 *
 * @param messages - Stored messages.
 * @returns The tone; neutral for chats from before it existed.
 */
export function lastTone(messages: ChatMessage[]): Tone {
  return messages.findLast((message) => message.role === 'user')?.metadata?.tone ?? DEFAULT_TONE;
}

/**
 * Summarizes a chat now, on the user's request, and puts the stored summary
 * into the open chat.
 *
 * @param conversationId - Conversation id.
 * @param selection - Model that writes the summary.
 */
export async function compactChat(conversationId: string, selection: ModelSelection): Promise<void> {
  upsertMessage(conversationId, await api.conversations.compact(conversationId, selection));
}

/**
 * Stops and forgets a conversation's session, e.g. after deleting it.
 *
 * @param conversationId - Conversation id.
 */
export function disposeChat(conversationId: string): void {
  void entries.get(conversationId)?.chat.stop();
  entries.delete(conversationId);
  unsent.set(conversationId, false);
}

/**
 * Stops and forgets all sessions, e.g. on sign-out.
 */
export function disposeAllChats(): void {
  for (const id of [...entries.keys()]) {
    disposeChat(id);
  }
}

/**
 * What the user typed but did not send, per chat, in this browser's
 * `localStorage`: it survives reloading the page and switching chats. Saved
 * on every change (a few bytes, synchronous), so nothing is lost when the
 * page goes away mid-word. Signing out removes all of them, and each
 * account sees only its own (security review 1.12., finding 52: the start
 * page's draft of one person showed for the next on a shared browser).
 */
import { useCallback, useState } from 'react';

const PREFIX = 'hearth.draft.';

/** The signed-in account; its id goes into the keys. */
let account = '';

/**
 * Sets whose drafts the page reads and writes.
 *
 * @param userId - The signed-in account, or null when signed out.
 */
export function setDraftAccount(userId: string | null): void {
  account = userId ?? '';
}

/** The storage key of a chat's draft for the signed-in account. */
function storageKey(key: string): string {
  return `${PREFIX}${account}.${key}`;
}

/** Drafts kept at most; the oldest go first. */
const MAX_DRAFTS = 50;

/** The key of the start page, whose chat does not exist yet. */
export const NEW_CHAT_DRAFT = 'new';

interface Stored {
  text: string;
  /** The passage the message will reply to, if the user quoted one. */
  quote?: string;
  /** The skill the user chose for the message, by name. */
  skill?: string;
  /** When it was last changed, epoch milliseconds. */
  at: number;
}

function read(stored: string): Stored | null {
  try {
    const raw = localStorage.getItem(stored);
    if (raw === null) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<Stored>;
    if (typeof parsed.text !== 'string') {
      return null;
    }
    return {
      text: parsed.text,
      ...(typeof parsed.quote === 'string' && parsed.quote ? { quote: parsed.quote } : {}),
      ...(typeof parsed.skill === 'string' && parsed.skill ? { skill: parsed.skill } : {}),
      at: typeof parsed.at === 'number' ? parsed.at : 0,
    };
  } catch {
    return null;
  }
}

/** Keys of all drafts in this browser. */
function draftKeys(): string[] {
  const keys: string[] = [];
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index);
    if (key?.startsWith(PREFIX)) {
      keys.push(key);
    }
  }
  return keys;
}

/** Drops the oldest drafts beyond {@link MAX_DRAFTS}. */
function prune(): void {
  const keys = draftKeys();
  if (keys.length <= MAX_DRAFTS) {
    return;
  }
  const aged = keys.map((key) => ({ key, at: read(key)?.at ?? 0 })).sort((a, b) => a.at - b.at);
  for (const { key } of aged.slice(0, keys.length - MAX_DRAFTS)) {
    localStorage.removeItem(key);
  }
}

/**
 * The draft of a chat.
 *
 * @param key - The conversation id, or {@link NEW_CHAT_DRAFT}.
 * @returns The text; empty without a draft or without storage.
 */
export function loadDraft(key: string): string {
  return read(storageKey(key))?.text ?? '';
}

/** What a draft carries besides its text. */
type Extra = 'quote' | 'skill';

/**
 * The passage the draft of a chat replies to.
 *
 * @param key - The conversation id, or {@link NEW_CHAT_DRAFT}.
 * @returns The quote; empty without one.
 */
export function loadDraftQuote(key: string): string {
  return read(storageKey(key))?.quote ?? '';
}

/** Stores a draft, or forgets it when it holds neither text, quote nor skill. */
function write(key: string, change: { text?: string } & Partial<Record<Extra, string>>): void {
  try {
    const stored = read(storageKey(key));
    const text = change.text ?? stored?.text ?? '';
    const quote = change.quote ?? stored?.quote ?? '';
    const skill = change.skill ?? stored?.skill ?? '';
    if (text.trim() === '' && quote === '' && skill === '') {
      localStorage.removeItem(storageKey(key));
      return;
    }
    localStorage.setItem(
      storageKey(key),
      JSON.stringify({ text, ...(quote ? { quote } : {}), ...(skill ? { skill } : {}), at: Date.now() } satisfies Stored),
    );
    // Only a new draft can push the count over the limit.
    if (!stored) {
      prune();
    }
  } catch {
    // Storage blocked or full: the draft just lives as long as the page.
  }
}

/**
 * Keeps or, when empty, forgets the text of a chat's draft; its quote stays.
 *
 * @param key - The conversation id, or {@link NEW_CHAT_DRAFT}.
 * @param text - What the message box holds.
 */
export function saveDraft(key: string, text: string): void {
  write(key, { text });
}

/**
 * Keeps or, with an empty string, drops the passage a chat's draft replies
 * to; its text stays.
 *
 * @param key - The conversation id, or {@link NEW_CHAT_DRAFT}.
 * @param quote - The quote.
 */
export function saveDraftQuote(key: string, quote: string): void {
  write(key, { quote });
}

/** Removes every draft of this browser, e.g. when signing out. */
export function clearDrafts(): void {
  try {
    for (const key of draftKeys()) {
      localStorage.removeItem(key);
    }
  } catch {
    // Storage blocked: there is nothing to remove.
  }
}

/**
 * The message box's text for a chat, kept in this browser as the user types.
 * Follows `key` when the page switches to another chat.
 *
 * @param key - The conversation id, or {@link NEW_CHAT_DRAFT}.
 * @returns The text and a setter that also stores it; an empty text removes the draft.
 */
export function useDraft(key: string): [string, (text: string) => void] {
  const [state, setState] = useState(() => ({ key, text: loadDraft(key) }));
  // Another chat on the same page: its own draft, read during render so the
  // box never shows the old chat's text for a frame.
  let current = state;
  if (state.key !== key) {
    current = { key, text: loadDraft(key) };
    setState(current);
  }
  const setText = useCallback(
    (text: string) => {
      saveDraft(key, text);
      setState({ key, text });
    },
    [key],
  );
  return [current.text, setText];
}

/**
 * The passage a chat's next message replies to, kept with its draft, so
 * it stays when the page switches chats or reloads.
 *
 * @param key - The conversation id.
 * @returns The quote (empty without one) and a setter that also stores it.
 */
export function useDraftQuote(key: string): [string, (quote: string) => void] {
  return useDraftExtra(key, 'quote');
}

/**
 * The skill the user chose for a chat's next message, by name, kept with
 * its draft like a quote.
 *
 * @param key - The conversation id, or {@link NEW_CHAT_DRAFT}.
 * @returns The name (empty without one) and a setter that also stores it.
 */
export function useDraftSkill(key: string): [string, (skill: string) => void] {
  return useDraftExtra(key, 'skill');
}

function useDraftExtra(key: string, field: Extra): [string, (value: string) => void] {
  const load = (of: string) => read(storageKey(of))?.[field] ?? '';
  const [state, setState] = useState(() => ({ key, value: load(key) }));
  let current = state;
  if (state.key !== key) {
    current = { key, value: load(key) };
    setState(current);
  }
  const setValue = useCallback(
    (value: string) => {
      write(key, { [field]: value });
      setState({ key, value });
    },
    [key, field],
  );
  return [current.value, setValue];
}

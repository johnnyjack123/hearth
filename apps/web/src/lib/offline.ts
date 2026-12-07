/**
 * Reading without a connection. The service worker (`public/sw.js`) keeps
 * the app and the chats it loaded; this module registers it, tells the app
 * when the server is out of reach (a request failed, or the worker answered
 * from its cache), and keeps what the session check needs to start without
 * the server: the account, never the session's token.
 */
import { useSyncExternalStore } from 'react';

/** Who was signed in, for a start without the server. */
const SESSION_KEY = 'hearth.offlineSession';

/** The worker's cache of API reads (`DATA` in `public/sw.js`). */
const DATA_CACHE = 'hearth-data-v1';

/**
 * Before the app calls itself offline, it asks the server again after these
 * waits: a phone that brings the app back from the background wakes its
 * network a moment later, and the requests of that moment fail.
 */
const CONFIRM_WAITS_MS = [1_000, 2_500];

let unreachable = false;
let confirming = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function setUnreachable(value: boolean): void {
  if (unreachable === value) {
    return;
  }
  unreachable = value;
  emit();
}

/** Whether the server answers its health route, without noting anything. */
async function healthy(): Promise<boolean> {
  try {
    return (await fetch('/api/health', { cache: 'no-store' })).ok;
  } catch {
    return false;
  }
}

async function confirmUnreachable(): Promise<void> {
  for (const wait of CONFIRM_WAITS_MS) {
    await new Promise((resolve) => window.setTimeout(resolve, wait));
    if (await healthy()) {
      setUnreachable(false);
      return;
    }
  }
  setUnreachable(true);
}

/**
 * Notes whether the last request reached the server. A failure counts only
 * once the server stays silent on a second and third try; until then the
 * app does not flash "offline".
 *
 * @param reached - False for a network error or an answer from the worker's cache.
 */
export function noteReachable(reached: boolean): void {
  if (reached) {
    setUnreachable(false);
    return;
  }
  if (unreachable || confirming) {
    return;
  }
  confirming = true;
  void confirmUnreachable().finally(() => {
    confirming = false;
  });
}

/**
 * The browser's own word that there is no network counts once it holds
 * this long: phones report "offline" for a moment when an app comes back.
 */
const BROWSER_OFFLINE_MS = 2_000;

let browserOffline = typeof navigator !== 'undefined' && !navigator.onLine;
let browserTimer: number | undefined;

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    window.clearTimeout(browserTimer);
    if (browserOffline) {
      browserOffline = false;
      emit();
    }
  });
  window.addEventListener('offline', () => {
    window.clearTimeout(browserTimer);
    browserTimer = window.setTimeout(() => {
      if (!navigator.onLine && !browserOffline) {
        browserOffline = true;
        emit();
      }
    }, BROWSER_OFFLINE_MS);
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** @returns Whether the app shows what it kept rather than the server's current state. */
export function isOffline(): boolean {
  return unreachable || browserOffline;
}

/** @returns Whether the app is offline, and re-renders when that changes. */
export function useOffline(): boolean {
  return useSyncExternalStore(subscribe, isOffline);
}

/**
 * Registers the service worker of the production build. Browsers offer one
 * only in secure contexts (HTTPS, localhost); over `http://` in the LAN the
 * app simply works online only.
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) {
    return;
  }
  navigator.serviceWorker.register('/sw.js').catch(() => undefined);
}

/**
 * Keeps the signed-in account for a start without the server, without
 * anything that would sign in elsewhere (the token, address, browser).
 *
 * @param data - What the session check returned; null forgets it.
 */
export function keepSession(data: { user: object; session: object } | null): void {
  try {
    if (data === null) {
      localStorage.removeItem(SESSION_KEY);
      return;
    }
    const session = { ...data.session, token: '', ipAddress: null, userAgent: null };
    localStorage.setItem(SESSION_KEY, JSON.stringify({ user: data.user, session }));
  } catch {
    // Storage blocked: no start without the server.
  }
}

/**
 * @returns The kept account, or null.
 */
export function keptSession<T>(): T | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw === null ? null : (JSON.parse(raw) as T);
  } catch {
    return null;
  }
}

/**
 * Forgets the kept account and the worker's copies of the account's chats,
 * e.g. when signing out or in: the next person on this browser must not
 * read them without a connection.
 */
export async function clearOfflineData(): Promise<void> {
  keepSession(null);
  if ('caches' in window) {
    await caches.delete(DATA_CACHE).catch(() => false);
  }
}

/**
 * Asks the server whether it is back (its health route, which the worker
 * never answers from its cache).
 *
 * @returns Whether it answered.
 */
export async function serverReachable(): Promise<boolean> {
  const ok = await healthy();
  // Asked while already offline: the answer settles it.
  if (ok || unreachable) {
    setUnreachable(!ok);
  }
  return ok;
}

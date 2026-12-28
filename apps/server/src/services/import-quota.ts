/**
 * Limits on chat imports. A chat of an import is up to 32 MiB of JSON that
 * is parsed, checked and written in one go: several hundred MB of memory
 * while it runs, and rows the database keeps. Without limits one account
 * filled the server's disk in minutes and stalled other requests while it
 * did (security review 28.12., finding 7). Counted in memory per server
 * process, like the search quota; a restart starts the day's counts anew.
 */
import { HttpError } from '../http/errors.ts';
import { costDay } from './costs.ts';

/**
 * Megabytes of chats, without their files' bytes, each account may import
 * per day unless `IMPORT_MB_PER_DAY` says otherwise. Files count against
 * the upload quota of the account instead.
 */
export const DEFAULT_IMPORT_MB_PER_DAY = 512;

/**
 * Imports the server reads at the same time, over all accounts; with
 * SQLite they are written one after the other anyway.
 */
export const MAX_PARALLEL_IMPORTS = 2;

/**
 * Chats an account may send at the same time. Each is read into memory
 * (up to `MAX_IMPORT_CHAT_BYTES`) before it waits for a slot of
 * {@link MAX_PARALLEL_IMPORTS}; the browser sends one at a time.
 */
export const MAX_SENDS_PER_ACCOUNT = 2;

/** Accounts kept at most; beyond this, counts of earlier days go first. */
const MAX_ACCOUNTS = 10_000;

/**
 * Which accounts import right now, and how many bytes each imported today.
 * One per server.
 */
export class ImportQuota {
  readonly #running = new Set<string>();
  readonly #sending = new Map<string, number>();
  readonly #used = new Map<string, { day: string; bytes: number }>();

  /**
   * @param bytesPerDay - Bytes per account and day; 0 for no quota.
   * @param now - Clock, for tests.
   */
  constructor(
    readonly bytesPerDay: number = DEFAULT_IMPORT_MB_PER_DAY * 1024 * 1024,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Starts receiving a chat of an account, before its body is read: at
   * most {@link MAX_SENDS_PER_ACCOUNT} per account. It takes none of the
   * server's slots, so a client that sends slowly holds up only its own
   * account (re-check of the security review 28.12., hint 5); reading
   * ends at the body limit or at the Node server's request timeout.
   *
   * @param userId - The account.
   * @returns Ends the request; calling it again does nothing.
   * @throws {HttpError} 429 `import_busy` while the account sends as many
   *   chats as it may.
   */
  receive(userId: string): () => void {
    const sending = this.#sending.get(userId) ?? 0;
    if (sending >= MAX_SENDS_PER_ACCOUNT) {
      throw new HttpError(429, 'import_busy', 'Another import is running; try again in a moment');
    }
    this.#sending.set(userId, sending + 1);
    let ended = false;
    return () => {
      if (ended) {
        return;
      }
      ended = true;
      const left = (this.#sending.get(userId) ?? 1) - 1;
      if (left > 0) {
        this.#sending.set(userId, left);
      } else {
        this.#sending.delete(userId);
      }
    };
  }

  /**
   * Starts an import of an account, once its body is read: one at a time
   * per account, {@link MAX_PARALLEL_IMPORTS} on the server.
   *
   * @param userId - The account.
   * @returns Ends the import; calling it again does nothing.
   * @throws {HttpError} 429 `import_busy` while the account or the server
   *   has as many imports running as it may.
   */
  begin(userId: string): () => void {
    if (this.#running.has(userId) || this.#running.size >= MAX_PARALLEL_IMPORTS) {
      throw new HttpError(429, 'import_busy', 'Another import is running; try again in a moment');
    }
    this.#running.add(userId);
    let ended = false;
    return () => {
      if (!ended) {
        ended = true;
        this.#running.delete(userId);
      }
    };
  }

  /**
   * Counts the bytes of a chat an account imports.
   *
   * @param userId - The account.
   * @param bytes - Size of the chat as sent.
   * @throws {HttpError} 413 `import_quota` if the chat does not fit into
   *   what is left of the day's quota; it is not counted then.
   */
  take(userId: string, bytes: number): void {
    if (this.bytesPerDay <= 0) {
      return;
    }
    const day = costDay(new Date(this.now()));
    const used = this.#used.get(userId);
    const today = used?.day === day ? used.bytes : 0;
    if (today + bytes > this.bytesPerDay) {
      throw new HttpError(413, 'import_quota', `An account may import at most ${this.bytesPerDay} bytes of chats a day`);
    }
    if (!used) {
      this.#prune(day);
    }
    this.#used.set(userId, { day, bytes: today + bytes });
  }

  #prune(day: string): void {
    if (this.#used.size < MAX_ACCOUNTS) {
      return;
    }
    for (const [userId, used] of this.#used) {
      if (used.day !== day) {
        this.#used.delete(userId);
      }
    }
    // Still full of today's accounts: the oldest entries go.
    for (const userId of this.#used.keys()) {
      if (this.#used.size < MAX_ACCOUNTS) {
        break;
      }
      this.#used.delete(userId);
    }
  }
}

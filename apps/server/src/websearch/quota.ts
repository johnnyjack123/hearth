/**
 * How many web searches each account may run per day. Every search goes out
 * with the admin's key (Brave, Tavily) or from the server's address
 * (SearXNG, whose engines block a server after many searches); without a
 * quota one account could use up a plan or get the server blocked for all
 * (security review 1.12., finding 37). Counted in memory per server
 * process, like the rate limits; a restart starts the day's counts anew.
 */
import { costDay } from '../services/costs.ts';
import { type SearchBackend, WebSearchError } from './providers.ts';

/**
 * Searches per account and day unless `SEARCHES_PER_DAY` says otherwise.
 * A research reply runs a handful; this leaves room for a few dozen a day.
 */
export const DEFAULT_SEARCHES_PER_DAY = 200;

/** Accounts kept at most; beyond this, counts of earlier days go first. */
const MAX_ACCOUNTS = 10_000;

/**
 * The searches each account ran today, against the daily quota. One per
 * server: chats and agents of the same account share it.
 */
export class SearchQuota {
  readonly #used = new Map<string, { day: string; count: number }>();

  /**
   * @param perDay - Searches per account and day; 0 for no quota.
   * @param now - Clock, for tests.
   */
  constructor(
    readonly perDay: number = DEFAULT_SEARCHES_PER_DAY,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Counts one search of an account.
   *
   * @param userId - The account.
   * @throws {WebSearchError} `quota` once the account used up the day's searches.
   */
  take(userId: string): void {
    if (this.perDay <= 0) {
      return;
    }
    const day = costDay(new Date(this.now()));
    const used = this.#used.get(userId);
    const count = used?.day === day ? used.count : 0;
    if (count >= this.perDay) {
      throw new WebSearchError(
        'quota',
        `This account used up its ${this.perDay} web searches for today. Do not search again today; answer from what was found and say what is missing.`,
        String(this.perDay),
      );
    }
    if (!used) {
      this.#prune(day);
    }
    this.#used.set(userId, { day, count: count + 1 });
  }

  /**
   * The provider with every search counted against an account's quota.
   *
   * @param backend - The configured provider.
   * @param userId - Whose searches they are.
   * @returns The same provider, counting.
   */
  backend(backend: SearchBackend, userId: string): SearchBackend {
    return {
      provider: backend.provider,
      search: async (request) => {
        this.take(userId);
        return backend.search(request);
      },
    };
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

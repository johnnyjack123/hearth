/**
 * The daily cost limit: what each user spent today (`costDay`, counted
 * when a reply is stored, see `saveMessage`), plus what replies running
 * right now have cost so far, against the lower of the admin's limit for
 * every user and the user's own.
 *
 * Counted are the replies of the web chat (chat models, agents, helper
 * calls), and the model calls of devices through the pass-through that no
 * reply reports (`hearth run`, or an agent calling the model itself): those
 * count from the provider's answer (security review 1.12., finding 29).
 * Replies starting at the same time reserve a share of the limit, so many
 * at once cannot each spend what is left (finding 30); model calls through
 * the pass-through hold what they can cost at most while they run, for the
 * same reason (`CostGuard.holdCall`). A user's own limit goes down at once but
 * up only from the next day (`setOwnLimit`).
 */
import type { CostStatus } from '@hearth/shared';
import type { Kysely, Transaction } from 'kysely';
import type { DB } from '../db/schema.ts';
import { HttpError } from '../http/errors.ts';
import { getServerSettings } from './settings.ts';

/** Costs are kept in millionths of a dollar: whole numbers, the same in SQLite and Postgres. */
const MICRO = 1_000_000;

/**
 * The day costs count towards: the server's date, as for the chat's notes
 * (in Docker UTC unless `TZ` is set).
 *
 * @param now - The moment.
 * @returns YYYY-MM-DD.
 */
export function costDay(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/**
 * Adds to what a user spent today.
 *
 * @param db - Open database or the transaction storing the reply.
 * @param userId - The user.
 * @param dollars - The amount; nothing happens for 0 or less.
 * @param now - When it was spent.
 */
export async function addCost(db: Kysely<DB> | Transaction<DB>, userId: string, dollars: number, now = new Date()): Promise<void> {
  const micro = Math.round(dollars * MICRO);
  if (!Number.isFinite(micro) || micro <= 0) {
    return;
  }
  await db
    .insertInto('costDay')
    .values({ userId, day: costDay(now), microdollars: micro })
    .onConflict((oc) => oc.columns(['userId', 'day']).doUpdateSet((eb) => ({ microdollars: eb('costDay.microdollars', '+', eb.ref('excluded.microdollars')) })))
    .execute();
}

/**
 * @param db - Open database.
 * @param userId - The user.
 * @param now - Which day.
 * @returns Dollars spent on that day, stored replies only.
 */
export async function spentOn(db: Kysely<DB>, userId: string, now = new Date()): Promise<number> {
  const row = await db.selectFrom('costDay').select('microdollars').where('userId', '=', userId).where('day', '=', costDay(now)).executeTakeFirst();
  // Postgres returns bigint as a string.
  return row ? Number(row.microdollars) / MICRO : 0;
}

/**
 * @param db - Open database.
 * @param userId - The user.
 * @returns The user's own daily limit in dollars, or null for none.
 */
export async function ownLimit(db: Kysely<DB> | Transaction<DB>, userId: string): Promise<number | null> {
  const row = await db.selectFrom('userLimit').select('dailyMicrodollars').where('userId', '=', userId).executeTakeFirst();
  return row?.dailyMicrodollars === null || row?.dailyMicrodollars === undefined ? null : Number(row.dailyMicrodollars) / MICRO;
}

/**
 * The `userSetting` row holding the own limit of the day a user raised it:
 * `{day, microdollars}`.
 */
const HELD_LIMIT_SETTING = 'costLimitHeld';

/** The lower of two limits; null means none. */
function lower(a: number | null, b: number | null): number | null {
  if (a === null) {
    return b;
  }
  return b === null ? a : Math.min(a, b);
}

/**
 * The user's own limit as set, and the one that applies today: lower when
 * they raised or removed it today, because a higher limit only counts from
 * the next day. Whoever holds a session could otherwise lift the limit and
 * spend at once (security review 1.12., finding 30).
 *
 * @param db - Open database or a transaction.
 * @param userId - The user.
 * @param now - The moment.
 * @returns `own` as set, `today` as it applies.
 */
export async function ownLimits(db: Kysely<DB> | Transaction<DB>, userId: string, now = new Date()): Promise<{ own: number | null; today: number | null }> {
  // One after the other: inside a transaction both share one connection.
  const own = await ownLimit(db, userId);
  const row = await db.selectFrom('userSetting').select('value').where('userId', '=', userId).where('key', '=', HELD_LIMIT_SETTING).executeTakeFirst();
  let held: number | null = null;
  try {
    const value = row ? (JSON.parse(row.value) as { day?: unknown; microdollars?: unknown }) : null;
    if (value?.day === costDay(now) && typeof value.microdollars === 'number') {
      held = value.microdollars / MICRO;
    }
  } catch {
    // A broken row holds nothing.
  }
  return { own, today: lower(own, held) };
}

/**
 * Sets the user's own daily limit. A lower one applies at once; a higher
 * one, or none, from the next day: until then the limit of today stays.
 *
 * @param db - Open database.
 * @param userId - The user.
 * @param dollars - The limit, or null for none.
 * @param now - The moment.
 */
export async function setOwnLimit(db: Kysely<DB>, userId: string, dollars: number | null, now = new Date()): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const { today } = await ownLimits(trx, userId, now);
    const value = { dailyMicrodollars: dollars === null ? null : Math.round(dollars * MICRO), updatedAt: now.getTime() };
    await trx
      .insertInto('userLimit')
      .values({ userId, ...value })
      .onConflict((oc) => oc.column('userId').doUpdateSet(value))
      .execute();
    if (today === null || (dollars !== null && dollars <= today)) {
      // The new limit is the lower one, or there was none: nothing to hold.
      await trx.deleteFrom('userSetting').where('userId', '=', userId).where('key', '=', HELD_LIMIT_SETTING).execute();
      return;
    }
    const held = { userId, key: HELD_LIMIT_SETTING, value: JSON.stringify({ day: costDay(now), microdollars: Math.round(today * MICRO) }), updatedAt: now.getTime() };
    await trx
      .insertInto('userSetting')
      .values(held)
      .onConflict((oc) => oc.columns(['userId', 'key']).doUpdateSet({ value: held.value, updatedAt: held.updatedAt }))
      .execute();
  });
}

/** Replies of one user at the same time; more would only multiply what the limit allows. */
export const MAX_PARALLEL_REPLIES = 6;

/**
 * How long a model call through the pass-through waits for the reply that
 * reports it; after that it counts on its own. pi reports every call
 * right after it.
 */
const DIRECT_CLAIM_MS = 2 * 60_000;

/** A running reply: whose it is, what it cost so far and what it holds of the limit. */
interface RunningReply {
  userId: string;
  dollars: number;
  /** Held from the start, so replies starting with it see less left. */
  reserved: number;
  /** What it counts if it is stopped before it reports a cost. */
  estimate: number;
}

/**
 * A reply that ended. A reading of `costDay` that began before it may not
 * hold its cost yet, while it no longer counts as running.
 */
interface EndedReply {
  userId: string;
  dollars: number;
  /** When it ended, in the order of {@link CostGuard} events. */
  seq: number;
  /** Its cost is still being written (the estimate of a stopped reply). */
  pending: boolean;
  at: number;
}

/** How long an ended reply is remembered; a reading of the database takes far less. */
const ENDED_MS = 60_000;

/** How often a reading of the spending starts again when replies end during it. */
const STATUS_READS = 3;

/** A model call of a device through the pass-through, not yet reported by a reply. */
interface DirectCall {
  deviceId: string;
  input: number;
  output: number;
  dollars: number;
  at: number;
  /** An estimate that what the provider billed may still replace (see {@link CostGuard.estimate}). */
  awaiting?: boolean;
}

/**
 * How long a model call through the pass-through waits for calls under way
 * to end when they hold all that is left of the limit; well below the five
 * minutes Node's fetch waits for the headers of an answer.
 */
const CALL_WAIT_MS = 2 * 60_000;

/** A hold this old no longer counts: whatever kept it, its call is long over. */
const HOLD_MS = 30 * 60_000;

/**
 * How long an estimate waits for what the provider billed before it is
 * stored as it is; OpenRouter is asked for about two minutes
 * (`generationCost`).
 */
const BILL_WAIT_MS = 5 * 60_000;

/** What a model call through the pass-through holds of the limit while it runs. */
interface Hold {
  dollars: number;
  /** Whether the call can cost more than it holds: it got the rest of the limit. */
  partly: boolean;
  at: number;
}

/** A model call through the pass-through under way, holding part of the limit (see {@link CostGuard.holdCall}). */
export interface HeldCall {
  /** Ends the hold once the call's cost is counted, or it failed; calling it again does nothing. */
  release(): void;
}

/** An estimate of a call's cost, counted until what the provider billed replaces it. */
export interface CostEstimate {
  /**
   * Ends the wait for the bill.
   *
   * @param billed - What the provider billed in dollars, or null to keep the estimate.
   */
  replace(billed: number | null): void;
}

/** Formats dollars for the English error message; the web app shows its own text. */
function usd(dollars: number): string {
  return `$${dollars.toFixed(dollars < 1 ? 4 : 2)}`;
}

/** The error for a user who reached the limit. */
function limitReached(limit: number, status: CostStatus): HttpError {
  return new HttpError(429, 'cost_limit', `Daily cost limit of ${usd(limit)} reached (${usd(status.spent)} spent on ${status.day})`);
}

/**
 * The limit and what counts against it. One per server: replies running
 * now report their cost as they go, so a long agent reply stops at the limit
 * and not only the next message.
 */
export class CostGuard {
  readonly #running = new Map<string, RunningReply>();
  /** Per user: the cost of the last reply that ended, the guess for the next one. */
  readonly #lastCost = new Map<string, number>();
  /** Per user: what stored replies cost today, as last read plus what ended since. */
  readonly #stored = new Map<string, { day: string; dollars: number }>();
  /** Per user: calls through the pass-through no reply reported yet. */
  readonly #direct = new Map<string, DirectCall[]>();
  /** Per user: the last start of a reply, so starts check one after another. */
  readonly #starts = new Map<string, Promise<unknown>>();
  /** Per user: the limit as last read. */
  readonly #limits = new Map<string, number | null>();
  /** Per user: what model calls through the pass-through hold while they run. */
  readonly #holds = new Map<string, Set<Hold>>();
  /** Per user: the last start of such a call, so they start one after another. */
  readonly #callStarts = new Map<string, Promise<unknown>>();
  /** Per user: a call waiting for a hold to end. */
  readonly #wakers = new Map<string, Set<() => void>>();
  /** Replies that ended in the last minute, for readings that began before (see {@link status}). */
  #ended: EndedReply[] = [];
  /** Counts the ends of replies, so a reading knows which came after it began. */
  #seq = 0;

  /**
   * @param db - Open database.
   * @param now - The clock, for tests.
   */
  constructor(
    private readonly db: Kysely<DB>,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Starts a reply: refuses at the limit or with too many replies running,
   * and holds a share of what is left for it. The share is what the user's
   * last reply cost, or half the limit before one ended: then two replies
   * starting at once fill it.
   *
   * @param conversationId - The reply's chat.
   * @param userId - Whose it is.
   * @returns The status before the reply.
   * @throws {HttpError} 429 `cost_limit` at the limit, 429
   *   `too_many_requests` with {@link MAX_PARALLEL_REPLIES} replies running.
   */
  begin(conversationId: string, userId: string): Promise<CostStatus> {
    // One start at a time per user: each sees what the one before held.
    const previous = this.#starts.get(userId) ?? Promise.resolve();
    const start = previous.catch(() => undefined).then(async () => {
      const status = await this.status(userId);
      const held = this.#replies(userId, conversationId).reduce((sum, reply) => sum + Math.max(0, reply.reserved - reply.dollars), 0);
      if (status.limit !== null && status.spent + held >= status.limit) {
        throw new HttpError(429, 'cost_limit', `Daily cost limit of ${usd(status.limit)} reached (${usd(status.spent)} spent on ${status.day})`);
      }
      if (this.#replies(userId, conversationId).length >= MAX_PARALLEL_REPLIES) {
        throw new HttpError(429, 'too_many_requests', `At most ${MAX_PARALLEL_REPLIES} replies at the same time`);
      }
      let reserved = 0;
      if (status.limit !== null) {
        // At least a sixth: a reply stopped at once must not make the next ones hold nothing.
        const guess = Math.max(this.#lastCost.get(userId) ?? status.limit / 2, status.limit / MAX_PARALLEL_REPLIES);
        reserved = Math.min(status.limit - status.spent - held, guess);
      }
      // What a reply stopped before it reported anything counts: the last
      // reply's cost, else a twelfth of the limit.
      const estimate = this.#lastCost.get(userId) ?? (status.limit !== null ? status.limit / (2 * MAX_PARALLEL_REPLIES) : 0);
      this.#running.set(conversationId, { userId, dollars: 0, reserved, estimate });
      return status;
    });
    this.#starts.set(userId, start);
    return start;
  }

  /**
   * Notes what a running reply has cost so far.
   *
   * @param conversationId - Its chat.
   * @param userId - Whose it is.
   * @param dollars - Its cost so far.
   * @returns True once the user's spending today reached the limit.
   */
  report(conversationId: string, userId: string, dollars: number): boolean {
    const running = this.#running.get(conversationId);
    this.#running.set(conversationId, { userId, dollars, reserved: running?.reserved ?? 0, estimate: running?.estimate ?? 0 });
    return this.#reached(userId);
  }

  /**
   * Forgets a reply once it is stored; its cost is in `costDay` then.
   *
   * @param conversationId - Its chat.
   * @param finished - False for a reply that never started: it says
   *   nothing about what the next one costs.
   * @param stopped - Whether it was stopped (by the user, or by the next
   *   message into the same chat).
   */
  end(conversationId: string, finished = true, stopped = false): void {
    const reply = this.#running.get(conversationId);
    this.#running.delete(conversationId);
    if (!reply || !finished) {
      return;
    }
    // A reply stopped before its first call reported anything still made
    // the provider read the prompt: thirty messages into one chat stopped
    // each other and counted nothing (second review 3.12., finding 3).
    if (stopped && reply.dollars === 0) {
      const estimate = reply.estimate;
      if (estimate > 0) {
        reply.dollars = estimate;
        const ended = this.#noteEnded(reply.userId, estimate, true);
        void addCost(this.db, reply.userId, estimate)
          .catch(() => undefined)
          .finally(() => {
            ended.pending = false;
          });
        const stored = this.#stored.get(reply.userId);
        if (stored && stored.day === costDay(new Date(this.now()))) {
          stored.dollars += estimate;
        }
        return;
      }
    }
    // A reply stopped at once costs nothing and would make the next ones
    // hold nothing; only one that cost something is a guess for them.
    if (reply.dollars > 0) {
      this.#lastCost.set(reply.userId, reply.dollars);
    }
    // Even without a reported cost: what it stored may hold its title's.
    this.#noteEnded(reply.userId, reply.dollars, false);
    const stored = this.#stored.get(reply.userId);
    if (stored && stored.day === costDay(new Date(this.now()))) {
      stored.dollars += reply.dollars;
    }
  }

  /**
   * Counts a model call a device made through the pass-through, until a
   * reply reports it ({@link claim}); after a while it counts on its own.
   *
   * @param userId - The device's owner.
   * @param deviceId - The device.
   * @param input - Input tokens of the call, cached ones included.
   * @param output - Output tokens of the call.
   * @param dollars - What it cost.
   */
  direct(userId: string, deviceId: string, input: number, output: number, dollars: number): void {
    if (!Number.isFinite(dollars) || dollars <= 0) {
      return;
    }
    const calls = this.#direct.get(userId) ?? [];
    calls.push({ deviceId, input, output, dollars, at: this.now() });
    this.#direct.set(userId, calls);
  }

  /**
   * Counts an estimate for a model call through the pass-through whose
   * answer did not say what it cost (cut off, or never read to its end),
   * like {@link direct}. With `awaiting`, what the provider billed may still
   * replace it: until then it counts but is not stored, for at most
   * {@link BILL_WAIT_MS}.
   *
   * @param userId - The device's owner.
   * @param deviceId - The device.
   * @param input - Input tokens, estimated.
   * @param output - Output tokens, estimated.
   * @param dollars - The estimate.
   * @param awaiting - Whether the provider will be asked for its bill.
   * @returns The estimate, to replace with the bill.
   */
  estimate(userId: string, deviceId: string, input: number, output: number, dollars: number, awaiting = false): CostEstimate {
    const call: DirectCall = { deviceId, input, output, dollars: Number.isFinite(dollars) && dollars > 0 ? dollars : 0, at: this.now(), awaiting };
    const calls = this.#direct.get(userId) ?? [];
    calls.push(call);
    this.#direct.set(userId, calls);
    return {
      replace: (billed) => {
        if (billed !== null && Number.isFinite(billed) && billed >= 0) {
          call.dollars = billed;
        }
        call.awaiting = false;
      },
    };
  }

  /**
   * Starts a model call through the pass-through: refuses at the limit, and
   * holds what the call can cost at most until it ends. Calls start one
   * after another and each sees what the others hold, so calls at the same
   * time cannot each spend what is left (re-check of the security review
   * 28.12., finding 1). A call that does not fit in what is left holds the
   * rest, but only one such call runs at a time: together they get past
   * the limit by one call at most. The others wait for a call to end, up to
   * {@link CALL_WAIT_MS}, so agents in two chats at once take turns near
   * the limit instead of failing.
   *
   * @param userId - The device's owner.
   * @param bound - What the call can cost at most, in dollars; 0 if unknown.
   * @param signal - Ends the wait when the device hangs up.
   * @returns The hold, to release once the call's cost is counted.
   * @throws {HttpError} 429 `cost_limit` at the limit, or when the calls
   *   under way still hold the rest after the wait.
   */
  holdCall(userId: string, bound: number, signal?: AbortSignal): Promise<HeldCall> {
    const previous = this.#callStarts.get(userId) ?? Promise.resolve();
    const start = previous.catch(() => undefined).then(() => this.#acquire(userId, Number.isFinite(bound) && bound > 0 ? bound : 0, signal));
    this.#callStarts.set(userId, start);
    return start;
  }

  /** See {@link holdCall}: waits while the calls under way hold what is left. */
  async #acquire(userId: string, bound: number, signal: AbortSignal | undefined): Promise<HeldCall> {
    const deadline = this.now() + CALL_WAIT_MS;
    for (;;) {
      const status = await this.status(userId);
      const limit = status.limit;
      if (limit === null) {
        // Nothing to hold back for.
        return { release: () => {} };
      }
      if (status.spent >= limit) {
        throw limitReached(limit, status);
      }
      const held = this.#heldBy(userId);
      const rest = limit - status.spent - held.dollars;
      if (bound <= rest) {
        return this.#take(userId, bound, false);
      }
      if (rest > 0 && !held.partly) {
        return this.#take(userId, rest, true);
      }
      const wait = deadline - this.now();
      if (wait <= 0 || signal?.aborted) {
        throw new HttpError(
          429,
          'cost_limit',
          `Daily cost limit of ${usd(limit)}: model calls running now may use the rest (${usd(status.spent)} spent on ${status.day}). Try again when they ended.`,
        );
      }
      await this.#released(userId, wait, signal);
    }
  }

  /** Holds `dollars` of the limit for a call; `partly` if that is less than the call can cost. */
  #take(userId: string, dollars: number, partly: boolean): HeldCall {
    const hold: Hold = { dollars, partly, at: this.now() };
    let holds = this.#holds.get(userId);
    if (!holds) {
      holds = new Set();
      this.#holds.set(userId, holds);
    }
    holds.add(hold);
    const own = holds;
    return {
      release: () => {
        if (own.delete(hold)) {
          for (const wake of [...(this.#wakers.get(userId) ?? [])]) {
            wake();
          }
        }
      },
    };
  }

  /** What the calls of `userId` under way hold, and whether one of them holds less than it can cost. */
  #heldBy(userId: string): { dollars: number; partly: boolean } {
    const now = this.now();
    const holds = this.#holds.get(userId);
    let dollars = 0;
    let partly = false;
    for (const hold of holds ?? []) {
      if (now - hold.at < HOLD_MS) {
        dollars += hold.dollars;
        partly ||= hold.partly;
      } else {
        holds?.delete(hold);
      }
    }
    return { dollars, partly };
  }

  /** Resolves when a hold of `userId` ends, after `ms`, or when `signal` aborts. */
  #released(userId: string, ms: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve) => {
      let wakers = this.#wakers.get(userId);
      if (!wakers) {
        wakers = new Set();
        this.#wakers.set(userId, wakers);
      }
      const own = wakers;
      const done = () => {
        clearTimeout(timer);
        own.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      own.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }

  /**
   * Takes a call through the pass-through back when an agent's reply
   * reports it: the reply counts it then.
   *
   * @param deviceId - The device.
   * @param input - Input tokens of the call, cached ones included.
   * @param output - Output tokens of the call.
   */
  claim(deviceId: string, input: number, output: number): void {
    for (const calls of this.#direct.values()) {
      const index = calls.findIndex((call) => call.deviceId === deviceId && call.input === input && call.output === output);
      if (index >= 0) {
        calls.splice(index, 1);
        return;
      }
    }
  }

  /**
   * What a user spent today, running replies and unreported calls included,
   * and the limit.
   *
   * @param userId - The user.
   * @param now - The moment.
   * @returns See {@link CostStatus}.
   */
  async status(userId: string, now = new Date(this.now())): Promise<CostStatus> {
    await this.#settle(userId);
    // A reply ends only after its message is stored (`streamChat`,
    // `streamAgent`) and leaves the running ones then. One that ends while
    // the database is read may be missing from that reading although it no
    // longer counts as running: for that moment it counted nowhere, and a
    // reply starting then got past the limit (seen on Postgres in CI).
    // Reading again finds all it stored, the chat's title included, which
    // the cost it reported while running lacks.
    let since = this.#seq;
    let [stored, own, settings] = await this.#read(userId, now);
    for (let again = 0; again < STATUS_READS && this.#endedAfter(userId, since); again += 1) {
      since = this.#seq;
      [stored, own, settings] = await this.#read(userId, now);
    }
    // Replies still ending then, and the estimates of stopped ones not yet
    // written, count from memory: at worst twice, which errs on the safe side.
    const late = this.#endedSince(userId, since);
    this.#stored.set(userId, { day: costDay(now), dollars: stored + late });
    const server = settings.dailyCostLimit;
    const limit = lower(own.today, server);
    this.#limits.set(userId, limit);
    return {
      day: costDay(now),
      spent: stored + late + this.#unstored(userId),
      limit,
      own: own.own,
      ...(own.today !== null && own.today !== own.own ? { ownToday: own.today } : {}),
      server,
    };
  }

  /**
   * Refuses when the user reached the limit.
   *
   * @param userId - The user.
   * @returns The status, for a reply about to start: what is left of the limit.
   * @throws {HttpError} 429 `cost_limit` once today's spending reached the limit.
   */
  async assert(userId: string): Promise<CostStatus> {
    const status = await this.status(userId);
    if (status.limit !== null && status.spent >= status.limit) {
      throw limitReached(status.limit, status);
    }
    return status;
  }

  /** The user's running replies, without the one starting. */
  #replies(userId: string, except: string): RunningReply[] {
    return [...this.#running].filter(([id, reply]) => reply.userId === userId && id !== except).map(([, reply]) => reply);
  }

  /**
   * What stored replies of `userId` cost today. Tests hold a reading here to
   * end a reply in the middle of it.
   *
   * @param userId - The user.
   * @param now - The moment.
   * @returns Dollars.
   */
  protected spentToday(userId: string, now: Date): Promise<number> {
    return spentOn(this.db, userId, now);
  }

  /** One reading of the spending, the user's own limits and the server's settings. */
  #read(userId: string, now: Date) {
    return Promise.all([this.spentToday(userId, now), ownLimits(this.db, userId, now), getServerSettings(this.db)]);
  }

  /** Whether a reply of `userId` ended after `since`. */
  #endedAfter(userId: string, since: number): boolean {
    return this.#ended.some((ended) => ended.userId === userId && ended.seq > since);
  }

  /** Remembers that a reply of `userId` ended, for readings already under way. */
  #noteEnded(userId: string, dollars: number, pending: boolean): EndedReply {
    const at = this.now();
    this.#ended = this.#ended.filter((ended) => ended.pending || at - ended.at < ENDED_MS);
    this.#seq += 1;
    const ended = { userId, dollars, seq: this.#seq, pending, at };
    this.#ended.push(ended);
    return ended;
  }

  /** What replies of `userId` cost that ended after `since` or whose cost is still being written. */
  #endedSince(userId: string, since: number): number {
    let dollars = 0;
    for (const ended of this.#ended) {
      if (ended.userId === userId && (ended.pending || ended.seq > since)) {
        dollars += ended.dollars;
      }
    }
    return dollars;
  }

  /** Running replies and unreported calls of the pass-through. */
  #unstored(userId: string): number {
    let dollars = 0;
    for (const reply of this.#running.values()) {
      if (reply.userId === userId) {
        dollars += reply.dollars;
      }
    }
    for (const call of this.#direct.get(userId) ?? []) {
      dollars += call.dollars;
    }
    return dollars;
  }

  /** Whether the user reached the limit, from what is known without the database. */
  #reached(userId: string): boolean {
    const stored = this.#stored.get(userId);
    const limit = this.#limits.get(userId);
    if (!stored || limit === undefined || limit === null || stored.day !== costDay(new Date(this.now()))) {
      return false;
    }
    return stored.dollars + this.#unstored(userId) >= limit;
  }

  /** Stores calls of the pass-through that no reply reported in time. */
  async #settle(userId: string): Promise<void> {
    const calls = this.#direct.get(userId);
    if (!calls) {
      return;
    }
    // An estimate waiting for the provider's bill stays in memory, where the bill can still replace it.
    const due = calls.filter((call) => this.now() - call.at >= (call.awaiting ? BILL_WAIT_MS : DIRECT_CLAIM_MS));
    if (due.length === 0) {
      return;
    }
    this.#direct.set(
      userId,
      calls.filter((call) => !due.includes(call)),
    );
    await addCost(
      this.db,
      userId,
      due.reduce((sum, call) => sum + call.dollars, 0),
      new Date(this.now()),
    );
  }
}

const guards = new WeakMap<Kysely<DB>, CostGuard>();

/**
 * The cost guard of a database, one per server.
 *
 * @param db - Open database.
 * @returns The guard.
 */
export function costGuard(db: Kysely<DB>): CostGuard {
  let guard = guards.get(db);
  if (!guard) {
    guard = new CostGuard(db);
    guards.set(db, guard);
  }
  return guard;
}

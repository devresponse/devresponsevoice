// The stores every copy of the edge and the chat shares, in Voice's Postgres, so two copies act as one:
// the Idempotency-Keys (idempotency.ts) and the counts of the rate limits (rate-limit.ts). Their tables
// are ops.request_answers and ops.request_counts (db/migrations/*_ops_shared_requests.sql): platform
// tables, since neither says whose request a row is about. `purgeSharedRequests` deletes what has ended
// (modules/ops/observability, `observability.purge_requests`).

import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Logger } from '@devresponse/voice-core';
import { inModule, type ModuleTransaction, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import {
  IDEMPOTENCY_CLAIM_MS,
  type IdempotencyBegin,
  type IdempotencyStore,
  type StoredResponse,
} from './idempotency.ts';
import { MAX_RATE_LIMIT_KEYS, MemoryRateLimitStore, type RateLimitHit, type RateLimitStore } from './rate-limit.ts';
import type { Services } from './services.ts';

type Db = Kysely<VoiceDatabase>;

function asOps<T>(db: Db, work: (trx: ModuleTransaction<'ops'>) => Promise<T>): Promise<T> {
  return withPlatform(db, (tx) => inModule(tx, 'ops', work));
}

/** First answers by Idempotency-Key, shared by every copy (QUESTIONS.md Q2). */
export class PostgresIdempotencyStore implements IdempotencyStore {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  async begin(key: string, fingerprint: string, nowMs: number, windowMs: number): Promise<IdempotencyBegin> {
    const claim = randomUUID();
    const now = new Date(nowMs);
    return asOps(this.#db, async (trx) => {
      // One statement, so of two copies asked at once exactly one gets the row back.
      const claimed = await sql<{ claim: string }>`
        insert into ops.request_answers as kept (key, fingerprint, claim, claimed_until, expires_at)
        values (${key}, ${fingerprint}, ${claim}, ${new Date(nowMs + IDEMPOTENCY_CLAIM_MS)}, ${new Date(nowMs + windowMs)})
        on conflict (key) do update
          set fingerprint = excluded.fingerprint, claim = excluded.claim, claimed_until = excluded.claimed_until,
              expires_at = excluded.expires_at, status = null, headers = null, body = null
          where kept.expires_at <= ${now}
             or (kept.status is null and kept.claimed_until <= ${now} and kept.fingerprint = excluded.fingerprint)
        returning claim`.execute(trx);
      if (claimed.rows.length > 0) return { state: 'new', claim };
      const kept = await trx
        .selectFrom('ops.request_answers')
        .select(['fingerprint', 'status', 'headers', 'body'])
        .where('key', '=', key)
        .executeTakeFirst();
      // Let go since the insert: the caller tries again a second later, as for a request still running.
      if (kept === undefined) return { state: 'in_progress' };
      if (kept.fingerprint !== fingerprint) return { state: 'mismatch' };
      if (kept.status === null || kept.body === null) return { state: 'in_progress' };
      return {
        state: 'done',
        response: { status: kept.status, headers: kept.headers as Record<string, string>, body: kept.body },
      };
    });
  }

  async complete(key: string, claim: string, response: StoredResponse): Promise<void> {
    await asOps(this.#db, (trx) =>
      trx
        .updateTable('ops.request_answers')
        .set({ status: response.status, headers: JSON.stringify(response.headers), body: response.body })
        .where('key', '=', key)
        .where('claim', '=', claim)
        .where('status', 'is', null)
        .execute(),
    );
  }

  async abandon(key: string, claim: string): Promise<void> {
    await asOps(this.#db, (trx) =>
      trx
        .deleteFrom('ops.request_answers')
        .where('key', '=', key)
        .where('claim', '=', claim)
        .where('status', 'is', null)
        .execute(),
    );
  }
}

/** A copy takes this share of a limit from Postgres at a time, so a busy source costs a write in 12, not in 1. */
const BLOCKS_PER_LIMIT = 50;
/** After Postgres couldn't count, a copy counts alone this long before it asks again. */
export const COUNT_ALONE_MS = 10_000;
/** The longest a request waits for Postgres to count it. */
export const COUNT_WAIT_MS = 1_000;
/** Of a copy's connections, the most that count at once, so a slow count can't take them from the work. */
const COUNTING_AT_ONCE = 2;

interface Tickets {
  resetAt: number;
  /** The next number to hand out, and the last one this copy holds. */
  next: number;
  last: number;
  taking: Promise<void> | null;
}

/**
 * Counts requests across every copy. A copy takes numbers from Postgres in blocks and hands them out
 * from memory: a number is never handed out twice, so together the copies never pass the limit. What one
 * copy still holds, another can't hand out, so a source spread over N copies may be refused up to
 * N - 1 blocks (2% of the limit each) early; a limit below 100 is exact. While Postgres can't answer, a
 * copy counts alone: a limit must not take the service down.
 */
export class PostgresRateLimitStore implements RateLimitStore {
  readonly #db: Db;
  readonly #logger: Logger;
  readonly #maxKeys: number;
  readonly #alone: MemoryRateLimitStore;
  readonly #held = new Map<string, Tickets>();
  readonly #secret: string | undefined;
  readonly #queue: Array<() => void> = [];
  #counting = 0;
  #aloneUntil = 0;
  #lastSweep = 0;

  /** `secret` keys the hash of a source's name, which may hold an address: a plain hash of one can be guessed. */
  constructor(db: Db, logger: Logger, options: { secret?: string; maxKeys?: number } = {}) {
    const maxKeys = options.maxKeys ?? MAX_RATE_LIMIT_KEYS;
    this.#db = db;
    this.#logger = logger;
    this.#secret = options.secret;
    this.#maxKeys = maxKeys;
    this.#alone = new MemoryRateLimitStore(maxKeys);
  }

  async hit(key: string, windowMs: number, nowMs: number, limit?: number): Promise<RateLimitHit> {
    if (nowMs < this.#aloneUntil) return this.#alone.hit(key, windowMs, nowMs);
    this.#sweep(nowMs, windowMs);
    const asked = performance.now();
    const held = this.#ticketsOf(key, windowMs, nowMs);
    try {
      while (held.next > held.last) {
        // Past the limit already: every later number is too, so nothing need be asked until the window ends.
        if (limit !== undefined && held.last > limit) return { count: held.last, resetAt: held.resetAt };
        const block = Math.max(1, Math.floor((limit ?? 0) / BLOCKS_PER_LIMIT));
        held.taking ??= this.#take(key, held, block).finally(() => {
          held.taking = null;
        });
        await inTime(held.taking, COUNT_WAIT_MS - (performance.now() - asked));
      }
    } catch (error) {
      // From when it failed, not from when the request came.
      const failedAt = nowMs + (performance.now() - asked);
      if (this.#aloneUntil <= failedAt) {
        this.#aloneUntil = failedAt + COUNT_ALONE_MS;
        this.#logger.warn('rate limits: Postgres could not count, so this copy counts alone for a while', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return this.#alone.hit(key, windowMs, nowMs);
    }
    const count = held.next;
    held.next += 1;
    return { count, resetAt: held.resetAt };
  }

  #ticketsOf(key: string, windowMs: number, nowMs: number): Tickets {
    const current = this.#held.get(key);
    if (current !== undefined && current.resetAt > nowMs) return current;
    const fresh: Tickets = { resetAt: nowMs - (nowMs % windowMs) + windowMs, next: 1, last: 0, taking: null };
    this.#held.delete(key);
    if (this.#held.size >= this.#maxKeys) {
      const oldest = this.#held.keys().next();
      if (!oldest.done) this.#held.delete(oldest.value);
    }
    this.#held.set(key, fresh);
    return fresh;
  }

  async #take(key: string, held: Tickets, block: number): Promise<void> {
    const hash = this.#secret === undefined ? createHash('sha256') : createHmac('sha256', this.#secret);
    const hashed = hash.update(key).digest('base64url');
    if (this.#counting >= COUNTING_AT_ONCE) await new Promise<void>((resolve) => this.#queue.push(resolve));
    else this.#counting += 1;
    try {
      await this.#count(hashed, held, block);
    } finally {
      const next = this.#queue.shift();
      if (next === undefined) this.#counting -= 1;
      else next();
    }
  }

  async #count(hashed: string, held: Tickets, block: number): Promise<void> {
    const { rows } = await asOps(this.#db, async (trx) => {
      // So a count nobody waits for any more gives its connection back.
      await sql`select set_config('statement_timeout', ${String(COUNT_WAIT_MS)}, true)`.execute(trx);
      return sql<{ hits: string }>`
        insert into ops.request_counts as counted (key, window_ends_at, hits)
        values (${hashed}, ${new Date(held.resetAt)}, ${block})
        on conflict (key, window_ends_at) do update set hits = counted.hits + excluded.hits
        returning hits`.execute(trx);
    });
    const last = Number(rows[0]?.hits);
    if (!Number.isSafeInteger(last)) throw new Error('rate limits: no count came back');
    held.last = last;
    held.next = last - block + 1;
  }

  #sweep(nowMs: number, windowMs: number): void {
    if (nowMs - this.#lastSweep < windowMs) return;
    this.#lastSweep = nowMs;
    for (const [key, held] of this.#held) if (held.resetAt <= nowMs) this.#held.delete(key);
  }
}

/** Rejects when `work` takes longer than `ms`; the work goes on. */
async function inTime(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${COUNT_WAIT_MS} ms`)), Math.max(0, ms));
  });
  try {
    await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const limits = new WeakMap<Services, RateLimitStore>();

/**
 * The process's one shared counter: the API's limits and every package's own count in it. The server makes
 * it first, with a `secret` that every copy has.
 */
export function sharedRateLimits(services: Services, secret?: string): RateLimitStore {
  let store = limits.get(services);
  if (store === undefined) {
    store = new PostgresRateLimitStore(services.db, services.logger, secret === undefined ? {} : { secret });
    limits.set(services, store);
  }
  return store;
}

/** Deletes the answers and the counts whose time is over. Returns how many of each. */
export async function purgeSharedRequests(db: Db, now: Date): Promise<{ answers: number; counts: number }> {
  return asOps(db, async (trx) => {
    const answers = await trx.deleteFrom('ops.request_answers').where('expires_at', '<=', now).executeTakeFirst();
    const counts = await trx.deleteFrom('ops.request_counts').where('window_ends_at', '<=', now).executeTakeFirst();
    return { answers: Number(answers.numDeletedRows), counts: Number(counts.numDeletedRows) };
  });
}

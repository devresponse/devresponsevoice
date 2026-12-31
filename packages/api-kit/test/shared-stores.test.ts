// Two copies of the API act as one (shared-stores.ts): each store below is a copy with a pool of its own,
// on one Postgres.

import { createLogger } from '@devresponse/voice-core';
import { createDatabase, inModule, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { type Kysely, sql } from 'kysely';
import { DEFAULT_IDEMPOTENCY_WINDOW_MS } from '../src/app.ts';
import { IDEMPOTENCY_CLAIM_MS, type IdempotencyBegin } from '../src/idempotency.ts';
import {
  COUNT_ALONE_MS,
  COUNT_WAIT_MS,
  PostgresIdempotencyStore,
  PostgresRateLimitStore,
  purgeSharedRequests,
} from '../src/shared-stores.ts';

const database = useTestDatabase();
const WINDOW = DEFAULT_IDEMPOTENCY_WINDOW_MS;
const T0 = Date.UTC(2027, 0, 4, 12, 0, 0);
const MINUTE = 60_000;
const ANSWER = { status: 201, headers: { 'content-type': 'application/json' }, body: 'sealed' };

const copies: Kysely<VoiceDatabase>[] = [];
beforeAll(() => {
  for (let n = 0; n < 2; n += 1) copies.push(createDatabase({ connectionString: database.url, max: 4 }));
});
afterAll(async () => {
  await Promise.all(copies.map((db) => db.destroy()));
});
const copy = (n: number): Kysely<VoiceDatabase> => {
  const db = copies[n];
  if (db === undefined) throw new Error(`no copy ${n}`);
  return db;
};
let made = 0;
/** A key as the middleware makes them: 43 characters. */
const newKey = (): string => {
  made += 1;
  return `k${made}`.padEnd(43, 'x');
};
function claimOf(begun: IdempotencyBegin): string {
  if (begun.state !== 'new') throw new Error(`expected a new claim, got ${begun.state}`);
  return begun.claim;
}

describe('PostgresIdempotencyStore', () => {
  it('lets one of two copies run a key sent to both at once', async () => {
    const stores = [new PostgresIdempotencyStore(copy(0)), new PostgresIdempotencyStore(copy(1))];
    for (let n = 0; n < 50; n += 1) {
      const key = newKey();
      const states = (await Promise.all(stores.map((store) => store.begin(key, 'f', T0, WINDOW)))).map((b) => b.state);
      expect(states.sort()).toEqual(['in_progress', 'new']);
    }
  });

  it('replays on one copy what another answered, and refuses another body', async () => {
    const [a, b] = [new PostgresIdempotencyStore(copy(0)), new PostgresIdempotencyStore(copy(1))];
    const key = newKey();
    const claim = claimOf(await a.begin(key, 'f', T0, WINDOW));
    await a.complete(key, claim, ANSWER);
    expect(await b.begin(key, 'f', T0 + 1, WINDOW)).toEqual({ state: 'done', response: ANSWER });
    expect((await b.begin(key, 'g', T0 + 1, WINDOW)).state).toBe('mismatch');
    // The window over, the key is new again, with any body.
    expect((await b.begin(key, 'g', T0 + WINDOW, WINDOW)).state).toBe('new');
  });

  it('lets a key go for a retry on another copy', async () => {
    const [a, b] = [new PostgresIdempotencyStore(copy(0)), new PostgresIdempotencyStore(copy(1))];
    const key = newKey();
    await a.abandon(key, claimOf(await a.begin(key, 'f', T0, WINDOW)));
    expect((await b.begin(key, 'f', T0 + 1, WINDOW)).state).toBe('new');
  });

  it("gives a dead copy's key to a retry once its claim is over, and then ignores the dead copy", async () => {
    const [a, b] = [new PostgresIdempotencyStore(copy(0)), new PostgresIdempotencyStore(copy(1))];
    const key = newKey();
    const dead = claimOf(await a.begin(key, 'f', T0, WINDOW));
    expect((await b.begin(key, 'f', T0 + IDEMPOTENCY_CLAIM_MS - 1, WINDOW)).state).toBe('in_progress');
    expect((await b.begin(key, 'g', T0 + IDEMPOTENCY_CLAIM_MS, WINDOW)).state).toBe('mismatch');
    const taken = claimOf(await b.begin(key, 'f', T0 + IDEMPOTENCY_CLAIM_MS, WINDOW));
    await a.abandon(key, dead);
    await a.complete(key, dead, { ...ANSWER, body: 'late' });
    expect((await a.begin(key, 'f', T0 + IDEMPOTENCY_CLAIM_MS + 1, WINDOW)).state).toBe('in_progress');
    await b.complete(key, taken, ANSWER);
    expect(await a.begin(key, 'f', T0 + IDEMPOTENCY_CLAIM_MS + 2, WINDOW)).toEqual({ state: 'done', response: ANSWER });
  });
});

describe('PostgresRateLimitStore', () => {
  const logger = createLogger({ write: () => {} });
  const counters = () => [new PostgresRateLimitStore(copy(0), logger), new PostgresRateLimitStore(copy(1), logger)];

  it('accepts exactly a small limit over two copies', async () => {
    const [a, b] = counters() as [PostgresRateLimitStore, PostgresRateLimitStore];
    const hits = await Promise.all(
      Array.from({ length: 60 }, (_, n) => (n % 2 === 0 ? a : b).hit('small', MINUTE, T0, 10)),
    );
    expect(hits.filter((hit) => hit.count <= 10)).toHaveLength(10);
    expect(hits.every((hit) => hit.resetAt === T0 + MINUTE)).toBe(true);
  });

  it('never passes a large limit over two copies, and comes within a block of it', async () => {
    const [a, b] = counters() as [PostgresRateLimitStore, PostgresRateLimitStore];
    const counts: number[] = [];
    for (let n = 0; n < 1_400; n += 1) {
      counts.push((await (n % 2 === 0 ? a : b).hit('large', MINUTE, T0, 600)).count);
    }
    const accepted = counts.filter((count) => count <= 600);
    expect(new Set(accepted).size).toBe(accepted.length);
    expect(accepted.length).toBeLessThanOrEqual(600);
    expect(accepted.length).toBeGreaterThanOrEqual(588);
  });

  it('counts one by one on one copy, and starts again with the next window', async () => {
    const [a] = counters() as [PostgresRateLimitStore];
    const counts: number[] = [];
    for (let n = 0; n < 30; n += 1) counts.push((await a.hit('one', MINUTE, T0, 600)).count);
    expect(counts).toEqual(Array.from({ length: 30 }, (_, n) => n + 1));
    expect(await a.hit('one', MINUTE, T0 + MINUTE, 600)).toEqual({ count: 1, resetAt: T0 + 2 * MINUTE });
    // Without a limit it still counts, one at a time.
    const free = [await a.hit('free', MINUTE, T0), await a.hit('free', MINUTE, T0), await a.hit('free', MINUTE, T0)];
    expect(free.map((hit) => hit.count)).toEqual([1, 2, 3]);
  });

  it('counts alone while Postgres cannot answer, says so once, and asks again later', async () => {
    const lines: string[] = [];
    const down = createDatabase({ connectionString: 'postgres://nobody@127.0.0.1:1/none' });
    const store = new PostgresRateLimitStore(down, createLogger({ write: (line) => lines.push(line) }));
    const counts = [];
    for (let n = 0; n < 5; n += 1) counts.push((await store.hit('k', MINUTE, T0, 3)).count);
    expect(counts).toEqual([1, 2, 3, 4, 5]);
    expect(lines).toHaveLength(1);
    await store.hit('k', MINUTE, T0 + COUNT_ALONE_MS + COUNT_WAIT_MS, 3);
    expect(lines).toHaveLength(2);
    await down.destroy();
  });

  it('waits a moment at most for a Postgres that hangs, and leaves connections for the work', async () => {
    const db = createDatabase({ connectionString: database.url, max: 4, waitMs: 5_000 });
    const holder = copy(1);
    const store = new PostgresRateLimitStore(db, logger, { secret: 'made up' });
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (): void => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const lock = withPlatform(holder, (tx) =>
      inModule(tx, 'ops', async (trx) => {
        await sql`lock table ops.request_counts in share row exclusive mode`.execute(trx);
        locked();
        await held;
      }),
    );
    await isLocked;
    const from = performance.now();
    const hits = Array.from({ length: 12 }, (_, n) => store.hit(`hang ${n}`, MINUTE, T0, 10));
    await withPlatform(db, async () => undefined);
    expect(performance.now() - from).toBeLessThan(COUNT_WAIT_MS);
    expect((await Promise.all(hits)).map((hit) => hit.count)).toEqual(Array.from({ length: 12 }, () => 1));
    expect(performance.now() - from).toBeLessThan(COUNT_WAIT_MS * 2);
    const next = performance.now();
    await store.hit('hang 0', MINUTE, T0 + COUNT_WAIT_MS + COUNT_ALONE_MS - 1, 10);
    expect(performance.now() - next).toBeLessThan(COUNT_WAIT_MS / 2);
    release();
    await lock;
    await db.destroy();
  });
});

describe('purgeSharedRequests', () => {
  it('deletes what has ended and nothing else', async () => {
    const at = Date.UTC(2028, 0, 1);
    await purgeSharedRequests(copy(0), new Date(at));
    const store = new PostgresIdempotencyStore(copy(0));
    await store.begin(newKey(), 'f', at, 1_000);
    await store.begin(newKey(), 'f', at, WINDOW);
    const counter = new PostgresRateLimitStore(copy(0), createLogger({ write: () => {} }));
    await counter.hit('old', MINUTE, at, 5);
    await counter.hit('new', MINUTE, at + MINUTE, 5);
    expect(await purgeSharedRequests(copy(1), new Date(at + MINUTE))).toEqual({ answers: 1, counts: 1 });
    const left = await withPlatform(copy(0), (tx) =>
      inModule(tx, 'ops', (trx) => trx.selectFrom('ops.request_counts').select('key').execute()),
    );
    expect(left).toHaveLength(1);
    // Never the source itself, which can be an address.
    expect(left[0]?.key).not.toContain('new');
  });
});

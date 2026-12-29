// Event versions (db/README.md, "Events"): emit keeps each aggregate's versions going up, whether the
// event names its version or not, per organization; applyEvent applies an event once per consumer and
// never one older than the newest version of its aggregate the consumer applied.

import { beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { applyEvent, emit, type NewEvent, type VoiceEvent } from '../src/outbox.ts';
import { inModule, withOrg, withPlatform } from '../src/transactions.ts';
import { useTestDatabase } from './harness.ts';

const database = useTestDatabase();
const A = 'org_out_a';
const B = 'org_out_b';

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(A);
  await database.seedOrg(B);
});

/** Emits a calls event in `org` and returns the version its outbox row got. */
async function versionOf(org: string, event: Omit<NewEvent, 'type' | 'payload'>): Promise<number> {
  return withOrg(database.db, org, (tx) =>
    inModule(tx, 'calls', async (trx) => {
      const id = await emit(tx, { type: 'calls.call.updated.v1', payload: {}, ...event });
      const { rows } = await sql<{ v: string }>`
        select aggregate_version::text as v from calls.outbox where id = ${id}::uuid`.execute(trx);
      return Number(rows[0]?.v);
    }),
  );
}

describe('emit: aggregate versions', () => {
  it('gives an event without a version one past the newest, and never lets a given one go back', async () => {
    const aggregate = { aggregateType: 'call', aggregateId: 'call_v1' };
    expect(await versionOf(A, aggregate)).toBe(1);
    expect(await versionOf(A, aggregate)).toBe(2);
    expect(await versionOf(A, { ...aggregate, aggregateVersion: 1 })).toBe(2);
    expect(await versionOf(A, { ...aggregate, aggregateVersion: 7 })).toBe(7);
    expect(await versionOf(A, aggregate)).toBe(8);
    // Another organization's aggregate of the same name counts on its own.
    expect(await versionOf(B, aggregate)).toBe(1);
    await expect(versionOf(A, { ...aggregate, aggregateVersion: 0 })).rejects.toThrow(/bad aggregate version/);
  });

  it('counts a platform event outside any organization', async () => {
    const at = () =>
      withPlatform(database.db, (tx) =>
        inModule(tx, 'calls', async (trx) => {
          const id = await emit(tx, {
            type: 'calls.sweep.done.v1',
            aggregateType: 'sweep',
            aggregateId: 'sweep',
            payload: {},
          });
          const { rows } = await sql<{ v: string; org: string | null }>`
            select aggregate_version::text as v, org_id as org from calls.outbox where id = ${id}::uuid`.execute(trx);
          return rows[0];
        }),
      );
    expect(await at()).toEqual({ v: '1', org: null });
    expect(await at()).toEqual({ v: '2', org: null });
  });
});

describe('applyEvent', () => {
  const event = (id: string, version: number): VoiceEvent => ({
    id,
    module: 'calls',
    orgId: A,
    type: 'calls.call.updated.v1',
    aggregateType: 'call',
    aggregateId: 'call_g1',
    aggregateVersion: version,
    occurredAt: new Date().toISOString(),
    payload: {},
  });
  const applied: string[] = [];
  const apply = (e: VoiceEvent, consumer = 'outbox_test', dropStale?: boolean) =>
    applyEvent(
      database.db,
      'inbox',
      consumer,
      e,
      (tx, ev) =>
        inModule(tx, 'inbox', async () => {
          applied.push(`${consumer} ${ev.aggregateVersion}`);
        }),
      dropStale === undefined ? {} : { dropStale },
    );

  it('applies newer and equal versions, skips a repeat and an older version', async () => {
    expect(await apply(event('019b0000-0000-7000-8000-0000000000a2', 2))).toBe('applied');
    expect(await apply(event('019b0000-0000-7000-8000-0000000000a2', 2))).toBe('repeat');
    expect(await apply(event('019b0000-0000-7000-8000-0000000000a1', 1))).toBe('stale');
    expect(await apply(event('019b0000-0000-7000-8000-0000000000a3', 2))).toBe('applied');
    expect(await apply(event('019b0000-0000-7000-8000-0000000000a4', 3))).toBe('applied');
    // The stale event is recorded as consumed: delivered again, it is a repeat.
    expect(await apply(event('019b0000-0000-7000-8000-0000000000a1', 1))).toBe('repeat');
    // Each consumer keeps its own versions; a consumer may opt out of the check.
    expect(await apply(event('019b0000-0000-7000-8000-0000000000a1', 1), 'outbox_other')).toBe('applied');
    expect(await apply(event('019b0000-0000-7000-8000-0000000000a5', 1), 'outbox_test', false)).toBe('applied');
    expect(applied).toEqual(['outbox_test 2', 'outbox_test 2', 'outbox_test 3', 'outbox_other 1', 'outbox_test 1']);
  });
});

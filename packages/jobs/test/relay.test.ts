// The event relay against Postgres 18: outbox rows reach each matching consumer once, in order,
// as the consuming module; a failing consumer holds its module's stream and is skipped after
// RELAY_MAX_ATTEMPTS runs; declarations are written to voice.subscriptions; old rows are purged.

import { createLogger } from '@devresponse/voice-core';
import { emit, inModule, transactionOf, withOrg, withPlatform } from '@devresponse/voice-db';
import { sendNothing, useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import {
  type ConsumerDefinition,
  collectConsumers,
  consumes,
  defineConsumer,
  type JobContext,
  purgeOutboxes,
  RELAY_MAX_ATTEMPTS,
  relayOnce,
  syncSubscriptions,
} from '../src/index.ts';

const database = useTestDatabase();
const ORG = 'org_relay';
const logs: { level: string; message: string }[] = [];
const logger = createLogger({
  write: (line) => {
    const entry = JSON.parse(line) as { level: string; msg?: string; message?: string };
    logs.push({ level: entry.level, message: entry.msg ?? entry.message ?? '' });
  },
});

function jobContext(): JobContext<unknown> {
  return {
    id: 'job_1',
    name: 'events.relay',
    data: {},
    orgId: null,
    attempt: 1,
    signal: new AbortController().signal,
    logger,
    db: database.db,
    send: sendNothing(),
    services: undefined,
  };
}

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(ORG);
});

beforeEach(async () => {
  logs.length = 0;
  await withPlatform(database.db, async (tx) => {
    for (const m of ['calls', 'inbox']) {
      await inModule(tx, m as 'calls', async (trx) => {
        await sql`delete from ${sql.table(`${m}.outbox`)}`.execute(trx);
      });
    }
  });
});

async function emitCall(type: string, callId: string, version = 1): Promise<string> {
  return withOrg(database.db, ORG, (tx) =>
    inModule(tx, 'calls', () =>
      emit(tx, {
        type,
        aggregateType: 'call',
        aggregateId: callId,
        aggregateVersion: version,
        payload: { call_id: callId, version },
      }),
    ),
  );
}

function recorder(name: string, patterns: string[], fail?: (type: string) => boolean) {
  const seen: { type: string; role: string; org: string }[] = [];
  const consumer = defineConsumer({
    consumer: name,
    module: 'inbox',
    patterns,
    async handle(trx, event) {
      if (fail?.(event.type)) throw new Error(`refused ${event.type}`);
      const { rows } = await sql<{ role: string; org: string }>`
        select current_user as role, current_setting('voice.org_id', true) as org`.execute(trx);
      seen.push({ type: event.type, role: rows[0]?.role ?? '', org: rows[0]?.org ?? '' });
    },
  });
  return { consumer, seen };
}

describe('defineConsumer', () => {
  it('matches one segment per *', () => {
    const c = defineConsumer({
      consumer: 'inbox_t',
      module: 'inbox',
      patterns: ['calls.call.*.v1'],
      handle: async () => {},
    });
    expect(consumes(c, 'calls.call.ended.v1')).toBe(true);
    expect(consumes(c, 'calls.call.ended.v2')).toBe(false);
    expect(consumes(c, 'calls.task.ended.v1')).toBe(false);
  });

  it('refuses bad names, modules and patterns', () => {
    const handle = async () => {};
    expect(() => defineConsumer({ consumer: 'Bad', module: 'inbox', patterns: ['calls.x.v1'], handle })).toThrow(
      TypeError,
    );
    expect(() => defineConsumer({ consumer: 'ok', module: 'nope' as never, patterns: ['calls.x.v1'], handle })).toThrow(
      TypeError,
    );
    expect(() => defineConsumer({ consumer: 'ok', module: 'inbox', patterns: ['nomodule.x.v1'], handle })).toThrow(
      TypeError,
    );
    expect(() => defineConsumer({ consumer: 'ok', module: 'inbox', patterns: [], handle })).toThrow(TypeError);
  });

  it('collects each consumer once', () => {
    const a = defineConsumer({
      consumer: 'inbox_a',
      module: 'inbox',
      patterns: ['calls.*.*.v1'],
      handle: async () => {},
    });
    expect(collectConsumers([{ package: 'x', consumers: [a] }])).toEqual([a]);
    expect(() => collectConsumers([{ package: 'x', consumers: [a, a] }])).toThrow(/twice/);
    expect(() => collectConsumers([{ package: 'x', consumers: {} }])).toThrow(TypeError);
  });
});

describe('relayOnce', () => {
  it('applies each matching event once, in order, as the consuming module and organization, and publishes it', async () => {
    const all = recorder('inbox_all', ['calls.call.*.v1']);
    const ended = recorder('inbox_ended', ['calls.call.ended.v1']);
    await emitCall('calls.call.started.v1', 'call_1');
    await emitCall('calls.call.ended.v1', 'call_1', 2);
    await emitCall('calls.task.updated.v1', 'task_1');
    const consumers: ConsumerDefinition[] = [all.consumer, ended.consumer];
    const failures = new Map<string, number>();
    const first = await relayOnce({ db: database.db, consumers, job: jobContext(), failures });
    expect(first).toMatchObject({ published: 3, applied: 3, held: [] });
    expect(all.seen).toEqual([
      { type: 'calls.call.started.v1', role: 'voice_inbox', org: ORG },
      { type: 'calls.call.ended.v1', role: 'voice_inbox', org: ORG },
    ]);
    expect(ended.seen.map((e) => e.type)).toEqual(['calls.call.ended.v1']);
    const again = await relayOnce({ db: database.db, consumers, job: jobContext(), failures });
    expect(again).toMatchObject({ published: 0, applied: 0 });
    const state = await withPlatform(database.db, async (tx) => {
      const trx = transactionOf(tx);
      await sql`select set_config('role', 'voice_jobs', true)`.execute(trx);
      const { rows } = await sql<{
        n: string;
      }>`select events_published::text as n from voice.relay_state where module = 'calls'`.execute(trx);
      return rows[0]?.n;
    });
    expect(Number(state)).toBeGreaterThanOrEqual(3);
  });

  it('holds a module at a failing row, then skips it for that consumer after the attempts run out', async () => {
    const flaky = recorder('inbox_flaky', ['calls.call.*.v1'], (type) => type === 'calls.call.started.v1');
    await emitCall('calls.call.started.v1', 'call_2');
    await emitCall('calls.call.ended.v1', 'call_2', 2);
    const failures = new Map<string, number>();
    for (let run = 1; run < RELAY_MAX_ATTEMPTS; run += 1) {
      const result = await relayOnce({ db: database.db, consumers: [flaky.consumer], job: jobContext(), failures });
      expect(result).toMatchObject({ published: 0, held: ['calls'] });
    }
    expect(flaky.seen).toEqual([]);
    const last = await relayOnce({ db: database.db, consumers: [flaky.consumer], job: jobContext(), failures });
    expect(last).toMatchObject({ published: 2, held: [] });
    expect(flaky.seen.map((e) => e.type)).toEqual(['calls.call.ended.v1']);
    expect(logs.some((l) => l.level === 'error' && l.message.includes('skipped'))).toBe(true);
  });

  it('publishes rows no consumer wants', async () => {
    await emitCall('calls.call.started.v1', 'call_3');
    const result = await relayOnce({ db: database.db, consumers: [], job: jobContext(), failures: new Map() });
    expect(result.published).toBe(1);
  });
});

describe('subscriptions and purge', () => {
  it('writes the declarations into voice.subscriptions and removes stale ones', async () => {
    const read = () =>
      withPlatform(database.db, async (tx) => {
        const trx = transactionOf(tx);
        await sql`select set_config('role', 'voice_jobs', true)`.execute(trx);
        const { rows } = await sql<{ consumer: string; pattern: string }>`
          select consumer, pattern from voice.subscriptions order by consumer, pattern`.execute(trx);
        return rows;
      });
    const a = recorder('inbox_a', ['calls.call.*.v1', 'chat.message.*.v1']).consumer;
    await syncSubscriptions(database.db, [a]);
    expect(await read()).toEqual([
      { consumer: 'inbox_a', pattern: 'calls.call.*.v1' },
      { consumer: 'inbox_a', pattern: 'chat.message.*.v1' },
    ]);
    const b = recorder('inbox_b', ['sms.message.*.v1']).consumer;
    await syncSubscriptions(database.db, [b]);
    expect(await read()).toEqual([{ consumer: 'inbox_b', pattern: 'sms.message.*.v1' }]);
  });

  it('purges published rows past the retention, keeps unpublished ones', async () => {
    await emitCall('calls.call.started.v1', 'call_4');
    await relayOnce({ db: database.db, consumers: [], job: jobContext(), failures: new Map() });
    await emitCall('calls.call.ended.v1', 'call_4', 2);
    const later = new Date(Date.now() + 8 * 86_400_000);
    expect(await purgeOutboxes(database.db, later)).toBe(1);
    const left = await withPlatform(database.db, (tx) =>
      inModule(tx, 'calls', async (trx) => {
        const { rows } = await sql<{ type: string }>`select type from calls.outbox`.execute(trx);
        return rows.map((r) => r.type);
      }),
    );
    expect(left).toEqual(['calls.call.ended.v1']);
  });
});

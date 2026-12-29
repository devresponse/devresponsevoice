// The event relay against Postgres 18: outbox rows reach each matching consumer once, in commit
// order, as the consuming module; a failing consumer is held alone, retried with backoff at most once
// per run, and dead-lettered (never dropped) after RELAY_MAX_ATTEMPTS, to be replayed; a pass keeps to
// its deadline and abort signal; declarations are written to voice.subscriptions; old rows are purged.

import { createLogger } from '@devresponse/voice-core';
import { emit, inModule, transactionOf, type VoiceEvent, withOrg, withPlatform } from '@devresponse/voice-db';
import { sendNothing, untilRelayable, useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import {
  asJobs,
  type ConsumerDefinition,
  collectConsumers,
  consumes,
  createRelayJobs,
  type DeadLetter,
  defineConsumer,
  discardDeadLetter,
  getDeadLetter,
  type JobContext,
  listDeadLetters,
  purgeOutboxes,
  RELAY_MAX_ATTEMPTS,
  relayOnce,
  replayDeadLetter,
  replayDeadLetterJob,
  retryDelayMs,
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

function jobContext(signal: AbortSignal = new AbortController().signal): JobContext<unknown> {
  return {
    id: 'job_1',
    name: 'events.relay',
    data: {},
    orgId: null,
    attempt: 1,
    signal,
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

function recorder(name: string, patterns: string[], fail?: (type: string, event: VoiceEvent) => boolean) {
  const seen: { type: string; role: string; org: string }[] = [];
  const calls: string[] = [];
  const consumer = defineConsumer({
    consumer: name,
    module: 'inbox',
    patterns,
    async handle(trx, event) {
      calls.push(event.id);
      if (fail?.(event.type, event)) throw new Error(`refused ${event.type}`);
      const { rows } = await sql<{ role: string; org: string }>`
        select current_user as role, current_setting('voice.org_id', true) as org`.execute(trx);
      seen.push({ type: event.type, role: rows[0]?.role ?? '', org: rows[0]?.org ?? '' });
    },
  });
  return { consumer, seen, calls };
}

/** Runs `work` as voice_jobs (the relay's bookkeeping). */
function jobsSql<T>(work: (trx: Parameters<Parameters<typeof asJobs>[1]>[0]) => Promise<T>): Promise<T> {
  return asJobs(database.db, work);
}

async function attemptOf(consumer: string, eventId: string) {
  return jobsSql(async (trx) => {
    const { rows } = await sql<{ attempts: number; wait_ms: number }>`
      select attempts, (extract(epoch from next_attempt_at - now()) * 1000)::int as wait_ms
        from voice.relay_attempts where consumer = ${consumer} and event_id = ${eventId}::uuid`.execute(trx);
    return rows[0] ?? null;
  });
}

/** Moves a pending attempt's next time into the past, as if its backoff had run out. */
async function due(consumer: string): Promise<void> {
  await jobsSql((trx) =>
    sql`update voice.relay_attempts set next_attempt_at = now() - interval '1 second' where consumer = ${consumer}`.execute(
      trx,
    ),
  );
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
    await untilRelayable(database);
    const first = await relayOnce({ db: database.db, consumers, job: jobContext(), failures });
    expect(first).toMatchObject({ published: 3, applied: 3, held: [] });
    expect(all.seen).toEqual([
      { type: 'calls.call.started.v1', role: 'voice_inbox', org: ORG },
      { type: 'calls.call.ended.v1', role: 'voice_inbox', org: ORG },
    ]);
    expect(ended.seen.map((e) => e.type)).toEqual(['calls.call.ended.v1']);
    await untilRelayable(database);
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

  it('holds only the failing consumer, retries with backoff, and tries an event at most once per run', async () => {
    const flaky = recorder('inbox_flaky', ['calls.call.*.v1'], (type) => type === 'calls.call.started.v1');
    const steady = recorder('inbox_steady', ['calls.call.*.v1']);
    const started = await emitCall('calls.call.started.v1', 'call_2');
    await emitCall('calls.call.ended.v1', 'call_2', 2);
    const consumers = [flaky.consumer, steady.consumer];

    await untilRelayable(database);
    const first = await relayOnce({ db: database.db, consumers, job: jobContext() });
    // The other consumer goes on; the rows stay unpublished while one consumer is behind them.
    expect(first).toMatchObject({ applied: 2, published: 0, held: ['calls'], deadLettered: 0 });
    expect(steady.seen.map((e) => e.type)).toEqual(['calls.call.started.v1', 'calls.call.ended.v1']);
    expect(flaky.calls).toEqual([started]);
    expect(await attemptOf('inbox_flaky', started)).toMatchObject({ attempts: 1 });
    expect((await attemptOf('inbox_flaky', started))?.wait_ms).toBeGreaterThan(retryDelayMs(1) - 1_000);

    // Waiting for its next attempt: not tried, and the later event isn't given to it either.
    await untilRelayable(database);
    const waiting = await relayOnce({ db: database.db, consumers, job: jobContext() });
    expect(waiting).toMatchObject({ applied: 0, held: ['calls'] });
    expect(flaky.calls).toEqual([started]);

    // Due, but already tried in this run: not tried again in it.
    await due('inbox_flaky');
    const tried = new Set([`inbox_flaky ${started}`]);
    await untilRelayable(database);
    await relayOnce({ db: database.db, consumers, job: jobContext(), tried });
    expect(flaky.calls).toEqual([started]);

    // A new run tries it once; the wait doubles.
    await untilRelayable(database);
    await relayOnce({ db: database.db, consumers, job: jobContext() });
    expect(flaky.calls).toEqual([started, started]);
    const second = await attemptOf('inbox_flaky', started);
    expect(second?.attempts).toBe(2);
    expect(second?.wait_ms).toBeGreaterThan(retryDelayMs(2) - 1_000);
    expect(retryDelayMs(2)).toBe(2 * retryDelayMs(1));
    expect(logs.some((l) => l.level === 'warn' && l.message.includes('waits for the next attempt'))).toBe(true);
  });

  it('dead-letters an event after the attempts run out, never drops it, and replays it', async () => {
    let broken = true;
    const flaky = recorder(
      'inbox_doomed',
      ['calls.call.*.v1'],
      (_type, event) => broken && event.aggregateId === 'call_5',
    );
    const failing = await emitCall('calls.call.started.v1', 'call_5');
    await emitCall('calls.call.started.v1', 'call_6');
    const letters: DeadLetter[] = [];
    const onDeadLetter = async (letter: DeadLetter) => {
      letters.push(letter);
    };
    for (let run = 1; run < RELAY_MAX_ATTEMPTS; run += 1) {
      await untilRelayable(database);
      const result = await relayOnce({ db: database.db, consumers: [flaky.consumer], job: jobContext(), onDeadLetter });
      expect(result).toMatchObject({ published: 0, held: ['calls'], deadLettered: 0 });
      await due('inbox_doomed');
    }
    expect(flaky.seen).toEqual([]);
    await untilRelayable(database);
    const last = await relayOnce({ db: database.db, consumers: [flaky.consumer], job: jobContext(), onDeadLetter });
    expect(last).toMatchObject({ published: 2, held: [], deadLettered: 1 });
    expect(flaky.seen.map((e) => e.type)).toEqual(['calls.call.started.v1']);
    expect(logs.some((l) => l.level === 'error' && l.message.includes('dead-lettered'))).toBe(true);
    expect(letters).toMatchObject([{ consumer: 'inbox_doomed', eventId: failing, attempts: RELAY_MAX_ATTEMPTS }]);
    expect(await attemptOf('inbox_doomed', failing)).toBeNull();
    expect(await listDeadLetters(database.db, { consumer: 'inbox_doomed' })).toMatchObject([
      { eventId: failing, module: 'calls', eventType: 'calls.call.started.v1', orgId: ORG, status: 'dead' },
    ]);

    // The purge keeps a dead-lettered event, which the replay reads, however old.
    expect(await purgeOutboxes(database.db, new Date(Date.now() + 8 * 86_400_000))).toBe(1);

    const job = jobContext();
    await expect(
      replayDeadLetter({ consumers: [flaky.consumer], job, consumer: 'inbox_doomed', eventId: failing }),
    ).rejects.toThrow(/refused/);
    expect((await listDeadLetters(database.db, { consumer: 'inbox_doomed' }))[0]?.attempts).toBe(
      RELAY_MAX_ATTEMPTS + 1,
    );
    broken = false;
    expect(
      await replayDeadLetter({ consumers: [flaky.consumer], job, consumer: 'inbox_doomed', eventId: failing }),
    ).toBe('applied');
    expect(flaky.seen.map((e) => e.type)).toEqual(['calls.call.started.v1', 'calls.call.started.v1']);
    expect(await listDeadLetters(database.db, { consumer: 'inbox_doomed' })).toEqual([]);
    expect(
      await replayDeadLetter({ consumers: [flaky.consumer], job, consumer: 'inbox_doomed', eventId: failing }),
    ).toBe('not_dead');
    expect(await listDeadLetters(database.db, { consumer: 'inbox_doomed', status: 'replayed' })).toHaveLength(1);
    expect(await discardDeadLetter(database.db, 'inbox_doomed', failing)).toBe(false);
  });

  it('replays a dead letter as stale when the consumer has applied a newer version of its aggregate', async () => {
    const flaky = recorder('inbox_late', ['calls.call.*.v1'], (type) => type === 'calls.call.started.v1');
    const old = await emitCall('calls.call.started.v1', 'call_7', 1);
    await emitCall('calls.call.ended.v1', 'call_7', 2);
    for (let run = 1; run <= RELAY_MAX_ATTEMPTS; run += 1) {
      await untilRelayable(database);
      await relayOnce({ db: database.db, consumers: [flaky.consumer], job: jobContext() });
      await due('inbox_late');
    }
    expect(flaky.seen.map((e) => e.type)).toEqual(['calls.call.ended.v1']);
    const outcome = await replayDeadLetter({
      consumers: [flaky.consumer],
      job: jobContext(),
      consumer: 'inbox_late',
      eventId: old,
    });
    expect(outcome).toBe('stale');
    expect(flaky.seen.map((e) => e.type)).toEqual(['calls.call.ended.v1']);
  });

  it('delivers by commit order: a row of a transaction still open holds back the rows after it', async () => {
    const all = recorder('inbox_order', ['calls.call.*.v1']);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let written: () => void = () => undefined;
    const emitted = new Promise<void>((resolve) => {
      written = resolve;
    });
    // A long transaction writes its event first (the lower id) and commits last.
    const long = withOrg(database.db, ORG, (tx) =>
      inModule(tx, 'calls', async () => {
        const id = await emit(tx, {
          type: 'calls.call.started.v1',
          aggregateType: 'call',
          aggregateId: 'call_long',
          payload: {},
        });
        written();
        await gate;
        return id;
      }),
    );
    await emitted;
    const later = await emitCall('calls.call.started.v1', 'call_short');
    const during = await relayOnce({ db: database.db, consumers: [all.consumer], job: jobContext() });
    expect(during).toMatchObject({ applied: 0, published: 0 });
    release();
    const first = await long;
    await untilRelayable(database);
    const after = await relayOnce({ db: database.db, consumers: [all.consumer], job: jobContext() });
    expect(after).toMatchObject({ applied: 2, published: 2 });
    expect(all.calls).toEqual([first, later]);
  });

  it('stops a pass at its deadline or abort signal and keeps what it did', async () => {
    const controller = new AbortController();
    const all = recorder('inbox_budget', ['calls.call.*.v1']);
    const ids = [
      await emitCall('calls.call.started.v1', 'call_8'),
      await emitCall('calls.call.started.v1', 'call_9'),
      await emitCall('calls.call.started.v1', 'call_10'),
    ];
    await untilRelayable(database);
    const late = await relayOnce({ db: database.db, consumers: [all.consumer], job: jobContext(), deadline: 0 });
    expect(late).toMatchObject({ applied: 0, stopped: true });
    const aborting = defineConsumer({
      ...all.consumer,
      handle: async (trx, event, context) => {
        await all.consumer.handle(trx, event, context);
        controller.abort();
      },
    });
    await untilRelayable(database);
    const cut = await relayOnce({
      db: database.db,
      consumers: [aborting],
      job: jobContext(controller.signal),
      signal: controller.signal,
    });
    expect(cut).toMatchObject({ applied: 1, stopped: true, published: 1 });
    await untilRelayable(database);
    const rest = await relayOnce({ db: database.db, consumers: [all.consumer], job: jobContext() });
    expect(rest).toMatchObject({ applied: 2, stopped: false, published: 2 });
    expect(all.calls).toEqual(ids);
  });

  it('runs the relay job to the end of what is there, and returns quietly once aborted', async () => {
    const all = recorder('inbox_job', ['calls.call.*.v1']);
    const [relay] = createRelayJobs([all.consumer]);
    if (relay === undefined) throw new Error('no relay job');
    await emitCall('calls.call.started.v1', 'call_11');
    await relay.run(jobContext());
    expect(all.seen.map((e) => e.type)).toEqual(['calls.call.started.v1']);
    await emitCall('calls.call.started.v1', 'call_12');
    const controller = new AbortController();
    controller.abort();
    await relay.run(jobContext(controller.signal));
    expect(all.seen).toHaveLength(1);
  });

  it('names the replay job for a sender as the runner defines it, and reads one dead letter', async () => {
    const replay = createRelayJobs([]).find((job) => job.name === replayDeadLetterJob.name);
    expect(replay?.data).toBe(replayDeadLetterJob.data);
    await expect(replayDeadLetterJob.run(jobContext() as never)).rejects.toThrow('only names the job');
    const eventId = '7c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5';
    expect(await getDeadLetter(database.db, 'inbox_one', eventId)).toBeNull();
    await asJobs(database.db, (trx) =>
      sql`
        insert into voice.relay_dead_letters (consumer, event_id, module, event_type, attempts, last_error, first_failed_at)
        values ('inbox_one', ${eventId}::uuid, 'calls', 'calls.call.started.v1', 8, 'boom', now())`.execute(trx),
    );
    expect(await getDeadLetter(database.db, 'inbox_one', eventId)).toMatchObject({ status: 'dead', attempts: 8 });
    expect(await discardDeadLetter(database.db, 'inbox_one', eventId)).toBe(true);
    expect(await getDeadLetter(database.db, 'inbox_one', eventId)).toMatchObject({ status: 'discarded' });
  });

  it('keeps the relay bookkeeping to voice_jobs, in a transaction of its own', async () => {
    const role = await asJobs(database.db, async (trx) => {
      const { rows } = await sql<{ role: string }>`select current_user as role`.execute(trx);
      return rows[0]?.role;
    });
    expect(role).toBe('voice_jobs');
  });

  it('publishes rows no consumer wants', async () => {
    await emitCall('calls.call.started.v1', 'call_3');
    await untilRelayable(database);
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
    await untilRelayable(database);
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

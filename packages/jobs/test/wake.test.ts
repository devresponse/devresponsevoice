// Jobs woken by NOTIFY (`wakeOn`): the runner runs such a job once when it starts and again on each
// notification on its channel, at once rather than at its schedule or the worker's next poll; and the
// relay, woken by an outbox write (voice.notify_outbox), delivers an event within a moment.
//
// The workers poll once a minute and the schedules are yearly, so only a wake can run a job in time.

import { FakeEventSink } from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import { emit, inModule, type PlatformTransaction, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { z } from 'zod';
import { defineJob } from '../src/definition.ts';
import { createRelayJobs, defineConsumer } from '../src/relay.ts';
import { type Jobs, startJobs } from '../src/runner.ts';

const database = useTestDatabase();
const logger = createLogger({ level: 'error', write: () => undefined });
const ORG = 'org_wake';

const runs: number[] = [];
const woken = defineJob({
  name: 'sample.woken',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 0 },
  wakeOn: 'sample_wake',
  schedules: [{ cron: '0 0 1 1 *', data: {} }],
  async run(job) {
    runs.push(job.wakes?.() ?? -1);
  },
});

const delivered: string[] = [];
const relayJobs = createRelayJobs([
  defineConsumer({
    consumer: 'inbox_wake',
    module: 'inbox',
    patterns: ['calls.call.*.v1'],
    async handle(_trx, event) {
      delivered.push(event.id);
    },
  }),
]);

let runner: Jobs;

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(ORG);
  runner = await startJobs({
    db: database.db,
    connectionString: database.url,
    definitions: [woken, ...relayJobs],
    work: true,
    events: new FakeEventSink<PlatformTransaction>(),
    logger,
    pollIntervalMs: 60_000,
    stopTimeoutMs: 2_000,
  });
});

afterAll(async () => {
  await runner?.stop();
});

/** Whether it is done within `ms`. */
async function within(ms: number, done: () => boolean): Promise<boolean> {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > ms) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

async function until(what: string, done: () => boolean, ms = 10_000): Promise<void> {
  if (!(await within(ms, done))) throw new Error(`timed out waiting for ${what}`);
}

describe('wakeOn', () => {
  it('refuses a bad channel, and a wake without a schedule to fall back on', () => {
    const base = { name: 'sample.bad', data: z.strictObject({}), run: async () => {} };
    expect(() => defineJob({ ...base, wakeOn: 'Bad-Channel', schedules: [{ cron: '* * * * *', data: {} }] })).toThrow(
      /wakeOn/,
    );
    expect(() => defineJob({ ...base, wakeOn: 'fine' })).toThrow(/schedule/);
  });

  it('runs the job once when the runner starts, then on each notification', async () => {
    await until('the start run', () => runs.length >= 1);
    const before = runs.length;
    await withPlatform(database.db, (tx) =>
      inModule(tx, 'ops', (trx) => sql`select pg_notify('sample_wake', '')`.execute(trx)),
    );
    await until('the woken run', () => runs.length > before);
    // The run sees the notification counted.
    expect(runs.at(-1)).toBeGreaterThanOrEqual(1);
  });

  // The relay reads only what is older than every transaction still open on the server, and Node runs
  // other files' transactions beside this one. A pass that meets one leaves the event to the schedule's
  // next pass (every 5 seconds), which this runner's slow poll doesn't see. So the test writes once more
  // then: only a write can wake the relay here, so an event delivered in time still shows that it does.
  it('delivers an outbox event at once: the outbox write wakes the relay', async () => {
    const write = () =>
      withOrg(database.db, ORG, (tx) =>
        inModule(tx, 'calls', () =>
          emit(tx, { type: 'calls.call.started.v1', aggregateType: 'call', aggregateId: 'call_w', payload: {} }),
        ),
      );
    const id = await write();
    for (let tries = 1; tries < 20 && !(await within(500, () => delivered.includes(id))); tries += 1) await write();
    await until('the relay', () => delivered.includes(id));
  });

  // As in a deploy: the edge keeps writing while the old runner stops. The relay's run would go on for its
  // whole budget (60 s), past the stop timeout, and be failed there: a dead letter for no fault.
  it('a relay kept busy by writes ends when its runner stops, and leaves no dead letter', async () => {
    let handled = 0;
    const busy = await startJobs({
      db: database.db,
      connectionString: database.url,
      definitions: createRelayJobs([
        defineConsumer({
          consumer: 'inbox_busy',
          module: 'inbox',
          patterns: ['calls.call.*.v1'],
          async handle() {
            handled += 1;
            // Slower than the writes, so there is always more to do.
            await new Promise((resolve) => setTimeout(resolve, 20));
          },
        }),
      ]),
      work: true,
      events: new FakeEventSink<PlatformTransaction>(),
      logger,
      pollIntervalMs: 60_000,
      stopTimeoutMs: 3_000,
    });
    let writing = true;
    const writer = (async () => {
      for (let n = 0; writing; n += 1) {
        await withOrg(database.db, ORG, (tx) =>
          inModule(tx, 'calls', () =>
            emit(tx, { type: 'calls.call.started.v1', aggregateType: 'call', aggregateId: `call_b${n}`, payload: {} }),
          ),
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })();
    await until('the busy relay', () => handled > 20, 20_000);
    const started = performance.now();
    await busy.stop();
    const took = performance.now() - started;
    writing = false;
    await writer;
    expect(took).toBeLessThan(2_500);
    const { rows } = await sql<{ n: string }>`
      select count(*) as n from pgboss.job where name = 'events.relay' and state = 'failed'`.execute(database.owner);
    expect(Number(rows[0]?.n)).toBe(0);
  });
});

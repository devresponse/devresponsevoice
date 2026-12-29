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

async function until(what: string, done: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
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

  it('delivers an outbox event at once: the outbox write wakes the relay', async () => {
    const id = await withOrg(database.db, ORG, (tx) =>
      inModule(tx, 'calls', () =>
        emit(tx, { type: 'calls.call.started.v1', aggregateType: 'call', aggregateId: 'call_w', payload: {} }),
      ),
    );
    await until('the relay', () => delivered.includes(id));
  });
});

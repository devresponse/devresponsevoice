// The pg-boss wrapper against a real database (4.4, 5 "Jobs", F5): a sample job runs, retries with its
// settings, dead-letters with `job.dead`, can be retried by ID, keeps its singleton policy and its
// schedule, and pg-boss's connections reach only their own schema. The same file runs on Bun and on
// Node 24, which is F5's evidence for design 19's "pg-boss on Bun" (QUESTIONS.md Q7).

import type { OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import { createLogger, type LogFields } from '@devresponse/voice-core';
import { inModule, orgDb, type PlatformTransaction, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { ModuleEventSink, useTestDatabase } from '@devresponse/voice-db/testing';
import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import pg from 'pg';
import { z } from 'zod';
import { defineJob, type JobDefinition } from '../src/definition.ts';
import {
  DEAD_LETTER_QUEUE,
  JOB_LIST_LIMIT_MAX,
  JOBS_ROLE,
  JOBS_SCHEMA,
  type JobListPosition,
  type JobStatus,
  type Jobs,
  startJobs,
} from '../src/runner.ts';

const database = useTestDatabase();
const lines: LogFields[] = [];
const logger = createLogger({ level: 'warn', write: (line) => lines.push(JSON.parse(line) as LogFields) });
const events = new ModuleEventSink<PlatformTransaction>();

const ORG: OrgId = 'org_jobs_a';
/** What the server passes as `services`: opaque to this library, handed to every run as is. */
const SERVICES = Object.freeze({ marker: 'the server services' });
const IdData = z.strictObject({ orgId: z.string().min(1), ref: z.string().min(1) });

/** What the jobs saw, for the tests to wait on. */
const seen = {
  echo: [] as Array<{ id: string; ref: string; attempt: number; orgName: string | null; services: unknown }>,
  flaky: [] as number[],
  doomed: 0,
  slow: 0,
  ticks: 0,
};
let releaseSlow: () => void = () => undefined;

const echo = defineJob({
  name: 'sample.echo',
  data: IdData,
  retry: { limit: 0 },
  async run(job) {
    // Work on Voice tables runs as the organization, on the service's pool.
    const org = await withOrg(job.db, job.data.orgId, (tx) =>
      inModule(tx, 'core', (trx) =>
        trx.selectFrom('core.orgs').select('name').where('id', '=', job.data.orgId).executeTakeFirst(),
      ),
    );
    seen.echo.push({
      id: job.id,
      ref: job.data.ref,
      attempt: job.attempt,
      orgName: org?.name ?? null,
      services: job.services,
    });
  },
});

const flaky = defineJob({
  name: 'sample.flaky',
  data: IdData,
  retry: { limit: 2, delaySeconds: 0, backoff: false },
  async run(job) {
    seen.flaky.push(job.attempt);
    if (job.attempt < 3) throw new Error('not yet');
  },
});

let doomedFails = true;
const doomed = defineJob({
  name: 'sample.doomed',
  data: IdData,
  retry: { limit: 1, delaySeconds: 0, backoff: false },
  async run() {
    seen.doomed += 1;
    if (doomedFails) throw new Error('twilio: 400 +16045550123 is not valid');
  },
});

const slow = defineJob({
  name: 'sample.slow',
  data: IdData,
  policy: 'singleton',
  concurrency: 4,
  retry: { limit: 0 },
  async run() {
    seen.slow += 1;
    await new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
  },
});

const tick = defineJob({
  name: 'sample.tick',
  data: z.strictObject({}),
  retry: { limit: 0 },
  schedules: [{ cron: '* * * * * *', precision: 'second', data: {} }],
  async run() {
    seen.ticks += 1;
  },
});

const fanOut = defineJob({
  name: 'sample.fan_out',
  data: IdData,
  retry: { limit: 0 },
  async run(job) {
    // A run sends a second job, which the runner then works (JobContext.send).
    await job.send(echo, { orgId: job.data.orgId, ref: `from_${job.data.ref}` }, { singletonKey: job.data.ref });
  },
});

/** Fails its first attempt, then waits an hour for its retry: a job that stays in `retry`. */
const broken = defineJob({
  name: 'sample.broken',
  data: IdData,
  retry: { limit: 1, delaySeconds: 3_600, backoff: false },
  async run() {
    throw new RangeError('out of range');
  },
});

/** Fails its only attempt: a job that ends `failed` (and is dead-lettered). */
const hopeless = defineJob({
  name: 'sample.hopeless',
  data: IdData,
  retry: { limit: 0 },
  async run() {
    throw new TypeError('never works');
  },
});

/** At most one waits or runs per key (policy `exclusive`). Never run by the tests: each sends it for later. */
const unique = defineJob({
  name: 'sample.unique',
  data: IdData,
  policy: 'exclusive',
  retry: { limit: 0 },
  async run() {},
});

/** At most one waits, one retries and one runs per key (policy `stately`); fails while `outage` is on. */
let outage = true;
const outageRuns: Array<{ id: string; ref: string; attempt: number }> = [];
const refill = defineJob({
  name: 'sample.refill',
  data: IdData,
  policy: 'stately',
  retry: { limit: 3, delaySeconds: 4, backoff: false },
  async run(job) {
    outageRuns.push({ id: job.id, ref: job.data.ref, attempt: job.attempt });
    if (outage) throw new Error('the vendor is down');
  },
});

const definitions: JobDefinition[] = [echo, flaky, doomed, slow, tick, fanOut, broken, hopeless, unique, refill];

let runner: Jobs;
let edge: Jobs;

beforeAll(async () => {
  await database.seedOrg(ORG, { name: 'Jobs Org A' });
  runner = await startJobs({
    db: database.db,
    connectionString: database.url,
    definitions,
    work: true,
    events,
    logger,
    services: SERVICES,
    pollIntervalMs: 500,
    stopTimeoutMs: 2_000,
    cronMonitorIntervalSeconds: 1,
  });
  edge = await startJobs({
    db: database.db,
    connectionString: database.url,
    definitions,
    work: false,
    logger,
    stopTimeoutMs: 2_000,
  });
});

afterAll(async () => {
  releaseSlow();
  await edge?.stop();
  await runner?.stop();
});

async function until(what: string, done: () => boolean, ms = 15_000): Promise<void> {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('jobs on pg-boss', () => {
  it(
    'runs a sample job sent from the edge, as the organization (F5 "done when")',
    async () => {
      const id = await edge.send(echo, { orgId: ORG, ref: 'call_1' });
      expect(id).not.toBeNull();
      await until('the echo job', () => seen.echo.some((entry) => entry.id === id));
      expect(seen.echo.find((entry) => entry.id === id)).toEqual({
        id,
        ref: 'call_1',
        attempt: 1,
        orgName: 'Jobs Org A',
        services: SERVICES,
      });
      // The very object startJobs was given, which the API kit's jobServices(job) reads.
      expect(seen.echo.find((entry) => entry.id === id)?.services).toBe(SERVICES);
    },
    { timeout: 30_000 },
  );

  it(
    'sends a second job from a run, and the runner works it (JobContext.send)',
    async () => {
      await edge.send(fanOut, { orgId: ORG, ref: 'fan1' });
      await until('the job the run sent', () => seen.echo.some((entry) => entry.ref === 'from_fan1'));
      expect(seen.echo.find((entry) => entry.ref === 'from_fan1')?.orgName).toBe('Jobs Org A');
    },
    { timeout: 30_000 },
  );

  it(
    'retries a failing job up to its limit (5 "retries")',
    async () => {
      await runner.send(flaky, { orgId: ORG, ref: 'f1' });
      await until('three attempts', () => seen.flaky.length >= 3);
      expect(seen.flaky).toEqual([1, 2, 3]);
    },
    { timeout: 30_000 },
  );

  it(
    'dead-letters a job that used up its retries, emits job.dead, and retries it by ID (10.4, 10.5)',
    async () => {
      const id = await runner.send(doomed, { orgId: ORG, ref: 'd1' });
      if (id === null) throw new Error('not sent');
      await until('job.dead', () => events.ofType('job.dead').length > 0);
      const [dead] = events.ofType('job.dead');
      expect(dead?.org_id).toBeNull();
      expect(dead?.data).toEqual({ job_id: id, job_name: 'sample.doomed', org_id: ORG, attempts: 2 });
      expect(seen.doomed).toBe(2);
      // The log says why, without the number, and not under `message`, which Railway overwrites.
      const failures = lines.filter((line) => String(line.msg).startsWith('job failed') && line.job_id === id);
      expect(failures.map((line) => line.msg)).toEqual(['job failed; will retry', 'job failed; no retries left']);
      for (const line of failures) {
        expect(line.error_message).toBe('twilio: 400 [number] is not valid');
        expect(line).not.toHaveProperty('message');
      }
      const metrics = await runner.metrics();
      // Counts come from pg-boss's monitor pass, so only the queues' presence is checked here.
      expect(metrics.some((queue) => queue.name === 'sample.doomed')).toBe(true);
      expect(metrics.some((queue) => queue.name === DEAD_LETTER_QUEUE)).toBe(true);

      doomedFails = false;
      expect(await runner.retry(id)).toBe(true);
      await until('the retried run', () => seen.doomed >= 3);
      expect(await runner.retry('00000000-0000-0000-0000-000000000000')).toBe(false);
      expect(await runner.retry('not-a-job')).toBe(false);
    },
    { timeout: 30_000 },
  );

  it(
    'runs one singleton job at a time, though the worker could take four (5 "singleton jobs")',
    async () => {
      await runner.send(slow, { orgId: ORG, ref: 's1' });
      await runner.send(slow, { orgId: ORG, ref: 's2' });
      await until('the first slow job', () => seen.slow === 1);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(seen.slow).toBe(1);
      releaseSlow();
      await until('the second slow job', () => seen.slow === 2);
      releaseSlow();
    },
    { timeout: 30_000 },
  );

  it(
    'leaves a failed stately job to the same job already waiting for its retry, instead of dead-lettering it (Q11)',
    async () => {
      const dead = () => events.ofType('job.dead').filter((event) => event.data.job_name === 'sample.refill');
      const send = async (ref: string) => {
        const id = await runner.send(refill, { orgId: ORG, ref }, { singletonKey: ORG });
        if (id === null) throw new Error('not sent');
        await until(`the run of ${id}`, () => outageRuns.some((run) => run.id === id));
        return id;
      };
      const status = async (id: string, wanted: JobStatus) => {
        const start = Date.now();
        while ((await runner.get(id))?.status !== wanted) {
          if (Date.now() - start > 10_000) throw new Error(`${id} is ${(await runner.get(id))?.status}, not ${wanted}`);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      };
      const first = await send('same');
      await status(first, 'retry');
      // The same work sent again meanwhile fails too: the first one's retry covers it.
      const second = await send('same');
      await status(second, 'completed');
      expect((await runner.get(first))?.status).toBe('retry');
      expect(dead()).toEqual([]);
      // Other data under the same key is other work, which the waiting retry doesn't do: it is reported.
      const other = await send('other');
      await status(other, 'failed');
      await until('its dead letter', () => dead().length === 1);
      expect(dead()[0]?.data.job_id).toBe(other);

      outage = false;
      await status(first, 'completed');
      expect(outageRuns.filter((run) => run.id === second)).toHaveLength(1);
      expect(dead()).toHaveLength(1);
    },
    { timeout: 45_000 },
  );

  it(
    'runs a job on its schedule (5 "cron")',
    async () => {
      const before = seen.ticks;
      await until('a scheduled run', () => seen.ticks > before, 20_000);
    },
    { timeout: 30_000 },
  );

  it('refuses data its schema refuses, or that is too heavy to be IDs only (Q4)', async () => {
    await expect(edge.send(echo, { orgId: ORG } as unknown as z.input<typeof IdData>)).rejects.toThrow(/ref/);
    await expect(edge.send(echo, { orgId: ORG, ref: 'x'.repeat(3_000) })).rejects.toThrow(/IDs only/);
  });

  it('refuses a job that was not given to startJobs', async () => {
    const other = defineJob({ name: 'sample.unknown', data: IdData, run: async () => undefined });
    await expect(edge.send(other, { orgId: ORG, ref: 'u' })).rejects.toThrow(/not given to startJobs/);
  });

  it('cancels a waiting job by ID', async () => {
    const id = await edge.send(echo, { orgId: ORG, ref: 'later' }, { startAfter: new Date(Date.now() + 3_600_000) });
    if (id === null) throw new Error('not sent');
    expect(await edge.cancel(id)).toBe(true);
    expect(await edge.cancel(id)).toBe(false);
  });
});

describe('sending in the caller\'s transaction (SendOptions.tx; 7.7 "Lifecycle"; Q10)', () => {
  it(
    "exists only once the organization's transaction commits, and then runs, while the transaction keeps its role",
    async () => {
      let id: string | null = null;
      let seenBeforeCommit: unknown = 'unread';
      await withOrg(database.db, ORG, (tx) =>
        inModule(tx, 'calls', async (trx) => {
          id = await edge.send(echo, { orgId: ORG, ref: 'tx_commit' }, { tx });
          // pg-boss's own pool, another connection, doesn't see it yet.
          seenBeforeCommit = id === null ? null : await edge.get(id);
          const { rows } = await sql<{
            role: string;
            org: string;
          }>`select current_user as role, current_setting('voice.org_id') as org`.execute(trx);
          expect(rows[0]).toEqual({ role: 'voice_calls', org: ORG });
          // Row-level security still holds: the organization reads its own row, as before the send.
          const org = await trx.selectFrom('core.orgs').select('name').where('id', '=', ORG).executeTakeFirst();
          expect(org?.name).toBe('Jobs Org A');
        }),
      );
      expect(id).not.toBeNull();
      expect(seenBeforeCommit).toBeNull();
      expect((await edge.get(id as unknown as string))?.name).toBe('sample.echo');
      await until('the job sent in the transaction', () => seen.echo.some((entry) => entry.id === id));
    },
    { timeout: 30_000 },
  );

  it(
    'never exists when the transaction rolls back',
    async () => {
      let id: string | null = null;
      await expect(
        withOrg(database.db, ORG, (tx) =>
          inModule(tx, 'calls', async () => {
            id = await edge.send(echo, { orgId: ORG, ref: 'tx_rollback' }, { tx });
            throw new Error('rolled back');
          }),
        ),
      ).rejects.toThrow('rolled back');
      expect(id).not.toBeNull();
      expect(await edge.get(id as unknown as string)).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(seen.echo.some((entry) => entry.ref === 'tx_rollback')).toBe(false);
    },
    { timeout: 30_000 },
  );

  it(
    "sends in the platform's transaction too, and a run's job.send takes it the same way",
    async () => {
      let id: string | null = null;
      await withPlatform(database.db, (tx) =>
        inModule(tx, 'calls', async (trx) => {
          id = await runner.send(echo, { orgId: ORG, ref: 'tx_platform' }, { tx });
          const { rows } = await sql<{ role: string }>`select current_user as role`.execute(trx);
          expect(rows[0]?.role).toBe('voice_calls_platform');
        }),
      );
      await until('the job sent in the platform transaction', () => seen.echo.some((entry) => entry.id === id));
    },
    { timeout: 30_000 },
  );

  it('keeps a singleton key in the transaction: a second send with the key is turned away', async () => {
    const later = new Date(Date.now() + 3_600_000);
    let first: string | null = null;
    let second: string | null = 'unsent';
    await withOrg(database.db, ORG, (tx) =>
      inModule(tx, 'calls', async () => {
        first = await edge.send(
          unique,
          { orgId: ORG, ref: 'tx_single' },
          { tx, singletonKey: 'tx-key', startAfter: later },
        );
        second = await edge.send(
          unique,
          { orgId: ORG, ref: 'tx_single_2' },
          { tx, singletonKey: 'tx-key', startAfter: later },
        );
      }),
    );
    expect(first).not.toBeNull();
    expect(second).toBeNull();
    expect(await edge.cancel(first as unknown as string)).toBe(true);
  });

  it('refuses a handle whose transaction has ended', async () => {
    let kept: OrgTransaction | undefined;
    await withOrg(database.db, ORG, async (tx) => {
      kept = tx;
    });
    await expect(edge.send(echo, { orgId: ORG, ref: 'tx_late' }, { tx: kept as OrgTransaction })).rejects.toThrow(
      /ended/,
    );
  });

  it("refuses a send outside the sending module's inModule", async () => {
    await expect(
      withOrg(database.db, ORG, (tx) => edge.send(echo, { orgId: ORG, ref: 'tx_no_module' }, { tx })),
    ).rejects.toThrow(/inModule/);
  });
});

/** Reads until `done` holds, or fails after `ms`. */
async function eventually<T>(
  what: string,
  read: () => Promise<T>,
  done: (value: T) => boolean,
  ms = 15_000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("the operator's job list (10.4 `/v1/ops/jobs`; Q9)", () => {
  it('lists the defined jobs newest first, in pages that later jobs never shift', async () => {
    const later = new Date(Date.now() + 3_600_000);
    const ids: string[] = [];
    for (const ref of ['l1', 'l2', 'l3']) {
      const id = await edge.send(echo, { orgId: ORG, ref }, { startAfter: later });
      if (id === null) throw new Error('not sent');
      ids.push(id);
    }
    // Page through every waiting job one at a time; the schedule keeps adding jobs meanwhile.
    const seenIds: string[] = [];
    let after: JobListPosition | undefined;
    for (let page = 0; page < 1_000; page += 1) {
      const result = await edge.list({ status: 'created', limit: 1, ...(after === undefined ? {} : { after }) });
      expect(result.items.length).toBeLessThanOrEqual(1);
      for (const item of result.items) {
        expect(item.status).toBe('created');
        seenIds.push(item.id);
      }
      if (result.next === null) break;
      expect(result.next.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
      after = result.next;
    }
    expect(new Set(seenIds).size).toBe(seenIds.length);
    const mine = seenIds.filter((id) => ids.includes(id));
    expect(mine).toEqual([...ids].reverse());
    const first = await edge.get(ids[0] as string);
    expect(first).toMatchObject({ id: ids[0], name: 'sample.echo', orgId: ORG, status: 'created', attempts: 0 });
    expect(first?.lastError).toBeNull();
    for (const id of ids) expect(await edge.cancel(id)).toBe(true);
    expect((await edge.get(ids[1] as string))?.status).toBe('cancelled');
  });

  it('shows the attempts and the last error of a job waiting for its retry, and of a failed one', async () => {
    const waiting = await runner.send(broken, { orgId: ORG, ref: 'b1' });
    const failed = await runner.send(hopeless, { orgId: ORG, ref: 'h1' });
    if (waiting === null || failed === null) throw new Error('not sent');
    const retry = await eventually(
      'the retry',
      () => runner.get(waiting),
      (job) => job?.status === 'retry',
    );
    expect(retry).toMatchObject({ name: 'sample.broken', orgId: ORG, attempts: 1, lastError: 'RangeError' });
    expect((retry?.updatedAt.getTime() ?? 0) >= (retry?.createdAt.getTime() ?? 1)).toBe(true);
    const dead = await eventually(
      'the failure',
      () => runner.get(failed),
      (job) => job?.status === 'failed',
    );
    expect(dead).toMatchObject({ name: 'sample.hopeless', orgId: ORG, attempts: 1, lastError: 'TypeError' });
    const failures = await runner.list({ status: 'failed', limit: 500 });
    expect(failures.items.some((job) => job.id === failed)).toBe(true);
    // The dead letters' copies aren't listed, whatever their state: each is a copy of a failed job
    // that is. pg-boss made this one's copy when it failed.
    const everything = await runner.list({ limit: JOB_LIST_LIMIT_MAX });
    expect(everything.items.some((job) => job.id === failed)).toBe(true);
    expect(everything.items.some((job) => job.name === DEAD_LETTER_QUEUE)).toBe(false);
    expect(await runner.cancel(waiting)).toBe(true);
  });

  it('shows a finished job with its attempts and no error, and a job whose data names no organization', async () => {
    const id = await edge.send(echo, { orgId: ORG, ref: 'done1' });
    if (id === null) throw new Error('not sent');
    const done = await eventually(
      'the completion',
      () => edge.get(id),
      (job) => job?.status === 'completed',
    );
    expect(done).toMatchObject({ orgId: ORG, attempts: 1, lastError: null });
    const ticks = await eventually(
      'a scheduled run',
      () => edge.list({ status: 'completed', limit: 500 }),
      (page) => page.items.some((job) => job.name === 'sample.tick'),
    );
    expect(ticks.items.find((job) => job.name === 'sample.tick')?.orgId).toBeNull();
  });

  it('answers null for an ID that is no defined job, and refuses a bad page', async () => {
    expect(await edge.get('not-a-job')).toBeNull();
    expect(await edge.get('00000000-0000-0000-0000-000000000000')).toBeNull();
    await expect(edge.list({ limit: 0 })).rejects.toThrow(TypeError);
    await expect(edge.list({ limit: JOB_LIST_LIMIT_MAX + 1 })).rejects.toThrow(TypeError);
    await expect(edge.list({ limit: 1, status: 'lost' as JobStatus })).rejects.toThrow(TypeError);
    await expect(
      edge.list({ limit: 1, after: { at: '2026-12-09T00:00:00Z', id: '00000000-0000-0000-0000-000000000000' } }),
    ).rejects.toThrow(TypeError);
  });
});

describe("pg-boss's role (Q1)", () => {
  it('reaches its own schema and no Voice table', async () => {
    const client = new pg.Client({ connectionString: database.url, options: `-c role=${JOBS_ROLE}` });
    await client.connect();
    try {
      const own = await client.query(`SELECT count(*)::int AS n FROM ${JOBS_SCHEMA}.queue`);
      expect(own.rows[0].n).toBeGreaterThan(0);
      for (const table of ['core.orgs', 'ops.vendor_bindings', 'calls.calls']) {
        await expect(client.query(`SELECT 1 FROM ${table} LIMIT 1`)).rejects.toThrow(/permission denied/);
      }
    } finally {
      await client.end();
    }
  });
});

describe("pg-boss's schema is closed to the service roles (Q1, Q4)", () => {
  // pg-boss's rows carry every organization's job IDs with no row-level security, so the only guard
  // is that a transaction starts as voice_none, which holds nothing on its schema: only a module's
  // own code, inside inModule, reaches the queue, by switching to voice_jobs for pg-boss's statements
  // (no module role is a member of it).
  for (const table of ['job', 'queue']) {
    it(`refuses ${JOBS_SCHEMA}.${table} inside withOrg`, async () => {
      await expect(
        withOrg(database.db, ORG, (tx) =>
          sql`SELECT 1 FROM ${sql.table(`${JOBS_SCHEMA}.${table}`)} LIMIT 1`.execute(orgDb(tx)),
        ),
      ).rejects.toThrow(/permission denied/);
    });

    it(`refuses ${JOBS_SCHEMA}.${table} inside withPlatform`, async () => {
      await expect(
        withPlatform(database.db, (tx) =>
          sql`SELECT 1 FROM ${sql.table(`${JOBS_SCHEMA}.${table}`)} LIMIT 1`.execute(platformDb(tx)),
        ),
      ).rejects.toThrow(/permission denied/);
    });
  }
});

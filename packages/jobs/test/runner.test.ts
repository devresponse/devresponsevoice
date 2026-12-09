// The pg-boss wrapper against a real database (4.4, 5 "Jobs", F5): a sample job runs, retries with its
// settings, dead-letters with `job.dead`, can be retried by ID, keeps its singleton policy and its
// schedule, and pg-boss's connections reach only their own schema. The same file runs on Bun and on
// Node 24, which is F5's evidence for design 19's "pg-boss on Bun" (QUESTIONS.md Q7).

import type { OrgId } from '@devresponse/voice-contracts';
import { FakeEventSink } from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import { orgDb, type PlatformTransaction, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterAll, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import pg from 'pg';
import { z } from 'zod';
import { defineJob, type JobDefinition } from '../src/definition.ts';
import { DEAD_LETTER_QUEUE, JOBS_ROLE, JOBS_SCHEMA, type Jobs, startJobs } from '../src/runner.ts';

const database = useTestDatabase();
const logger = createLogger({ level: 'error', write: () => undefined });
const events = new FakeEventSink<PlatformTransaction>();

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
      orgDb(tx).selectFrom('orgs').select('name').where('id', '=', job.data.orgId).executeTakeFirst(),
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
    if (doomedFails) throw new Error('always');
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

const definitions: JobDefinition[] = [echo, flaky, doomed, slow, tick, fanOut];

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

describe("pg-boss's role (Q1)", () => {
  it('reaches its own schema and no Voice table', async () => {
    const client = new pg.Client({ connectionString: database.url, options: `-c role=${JOBS_ROLE}` });
    await client.connect();
    try {
      const own = await client.query(`SELECT count(*)::int AS n FROM ${JOBS_SCHEMA}.queue`);
      expect(own.rows[0].n).toBeGreaterThan(0);
      for (const table of ['orgs', 'vendor_bindings', 'calls']) {
        await expect(client.query(`SELECT 1 FROM ${table} LIMIT 1`)).rejects.toThrow(/permission denied/);
      }
    } finally {
      await client.end();
    }
  });
});

describe("pg-boss's schema is closed to the service roles (Q1, Q4)", () => {
  // pg-boss's rows carry every organization's job IDs with no row-level security, so the only guard
  // is that voice_app and voice_platform hold nothing on its schema. A future grant fails here.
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

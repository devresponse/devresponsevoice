// The pg-boss wrapper (design 4.4, 5 "Jobs", 6.2): retries, backoff, cron, singleton jobs, dead
// letters and metrics, inside the Voice database.
//
// One call starts it, in each role that uses jobs:
//
//   const jobs = await startJobs({ db, definitions: collectJobs(found), work: true, events, logger });
//
// The runner passes `work: true`: it works every queue, keeps the schedules and turns dead letters into
// `job.dead` events. The edge passes `work: false` and only sends. Both create any queue that is
// missing, so a job can be sent as soon as either role is up.
//
// pg-boss runs on a pool of its own, whose connections start in the `voice_jobs` role
// (migrations/20261208231000_jobs_role_and_schema.sql). That role owns the `pgboss` schema and holds no
// privilege on any Voice table, so pg-boss's connections touch only its own schema; a job's work on
// Voice tables goes through `withOrg` or `withPlatform` on the service's pool (QUESTIONS.md Q1, Q2).

import type { EventSink, OrgId } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { dbEnv, type PlatformTransaction, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { type JobResult, type JobWithMetadata, PgBoss } from 'pg-boss';
import type { z } from 'zod';
import { checkData, type JobDefinition, orgIdOf, RESERVED_PREFIX } from './definition.ts';
import { env } from './env.ts';

/** pg-boss's schema, owned by the `voice_jobs` role (packages/db SCHEMA.md, `pgboss.*`). */
export const JOBS_SCHEMA = 'pgboss';
/** The role pg-boss's connections run as: its own schema, nothing else. */
export const JOBS_ROLE = 'voice_jobs';
/** Where every job goes once its retries are used up (design 5 "dead letters"; event `job.dead`). */
export const DEAD_LETTER_QUEUE = `${RESERVED_PREFIX}dead`;
/**
 * How often emitting `job.dead` for one dead letter is tried. The event sink writes to the Voice
 * database, so a failure is an outage, and the dead letter stays in its queue meanwhile.
 */
const DEAD_LETTER_RETRY = { retryLimit: 10, retryDelay: 30, retryBackoff: true, retryDelayMax: 3_600 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How a send narrows or delays one job. */
export interface SendOptions {
  /**
   * With policy `singleton`, `stately`, `exclusive` or `short`: the policy applies per key, such as an
   * organization ID. With `standard`: at most one job with this key waits at a time.
   */
  singletonKey?: string;
  /** Run no earlier than this. */
  startAfter?: Date;
  /** Higher runs first. Default 0. */
  priority?: number;
}

/** One queue's counts (design 13.4 "Dead man's switches": pg-boss's queue age). */
export interface QueueMetrics {
  name: string;
  /** Ready to run now. */
  ready: number;
  /** Waiting for their start time or a retry delay. */
  deferred: number;
  active: number;
  /** Failed for good and still retained (the dead letters' originals). */
  failed: number;
  /** How long the oldest job ready to run has waited, in seconds; null until pg-boss's monitor has counted it. */
  oldestReadySeconds: number | null;
}

export interface StartJobsOptions {
  /** The service's database, on which jobs open `withOrg` or `withPlatform` and `job.dead` is written. */
  db: Kysely<VoiceDatabase>;
  /** Every job definition (collectJobs). */
  definitions: readonly JobDefinition[];
  /** The runner works queues, keeps schedules and turns dead letters into events; the edge only sends. */
  work: boolean;
  /** Where `job.dead` goes (W1-EVT). Required with `work`. */
  events?: EventSink<PlatformTransaction>;
  logger: Logger;
  /** pg-boss's database. Default: DATABASE_URL (packages/db). */
  connectionString?: string;
  /** Default: JOBS_POOL_MAX. */
  poolMax?: number;
  /** Default: JOBS_POLL_INTERVAL_MS. */
  pollIntervalMs?: number;
  /** Default: JOBS_STOP_TIMEOUT_MS. */
  stopTimeoutMs?: number;
  /** The `application_name` Postgres shows, such as `voice-runner-jobs`. */
  applicationName?: string;
  /**
   * How often the runner's scheduler checks for due schedules, in seconds (pg-boss accepts 1 to 45).
   * Default: pg-boss's own (30). Tests pass 1, so a scheduled run arrives in seconds.
   */
  cronMonitorIntervalSeconds?: number;
}

/** The started jobs: send, operate and stop. */
export interface Jobs {
  /**
   * Sends one job, after checking its data against the definition (IDs only, JOB_DATA_MAX_BYTES).
   * Resolves to its ID, or null when a singleton policy or key turned it away.
   */
  send<S extends z.ZodType>(
    definition: JobDefinition<S>,
    data: z.input<S>,
    options?: SendOptions,
  ): Promise<string | null>;
  /** Runs a failed or cancelled job again (`POST /v1/ops/jobs/{id}/retry`, 10.4). False when no such job can be retried. */
  retry(id: string): Promise<boolean>;
  /** Cancels a job that hasn't finished (`POST /v1/ops/jobs/{id}/cancel`, 10.4). False when no such job can be cancelled. */
  cancel(id: string): Promise<boolean>;
  /** Each defined queue's counts, and the dead letters', as of pg-boss's last monitor pass (every minute or so on the runner). */
  metrics(): Promise<QueueMetrics[]>;
  /** Stops working, waits up to the stop timeout for running jobs, and closes pg-boss's pool. */
  stop(): Promise<void>;
}

/** Starts pg-boss, creates the queues and, with `work`, the workers and schedules. */
export async function startJobs(options: StartJobsOptions): Promise<Jobs> {
  if (options.work && options.events === undefined) {
    throw new TypeError('startJobs: the runner needs `events` to report dead letters (job.dead)');
  }
  const settings = env.read();
  const pollIntervalMs = options.pollIntervalMs ?? settings.JOBS_POLL_INTERVAL_MS;
  const stopTimeoutMs = options.stopTimeoutMs ?? settings.JOBS_STOP_TIMEOUT_MS;
  const definitions = new Map<string, JobDefinition>();
  for (const definition of options.definitions) {
    if (definitions.has(definition.name)) throw new TypeError(`job ${definition.name} is defined twice`);
    definitions.set(definition.name, definition);
  }
  const logger = options.logger.child({ component: 'jobs' });

  const boss = new PgBoss({
    connectionString: options.connectionString ?? dbEnv.read().DATABASE_URL,
    schema: JOBS_SCHEMA,
    // A startup parameter, like the service pool's voice_none: every connection is voice_jobs from
    // its first query.
    options: `-c role=${JOBS_ROLE}`,
    max: options.poolMax ?? settings.JOBS_POOL_MAX,
    ...(options.applicationName === undefined ? {} : { application_name: options.applicationName }),
    // The migration creates the schema for voice_jobs; pg-boss creates and upgrades its tables in it,
    // under an advisory lock, so runners starting together migrate once (QUESTIONS.md Q1).
    createSchema: false,
    migrate: true,
    // Maintenance (expiry, retention, monitoring) and the cron scheduler run only where jobs are worked.
    supervise: options.work,
    schedule: options.work,
    ...(options.cronMonitorIntervalSeconds === undefined
      ? {}
      : { cronMonitorIntervalSeconds: options.cronMonitorIntervalSeconds }),
  });
  boss.on('error', (error: Error) => logger.error('pg-boss error', { error: error.message }));
  await boss.start();

  const queueOptions = (definition: JobDefinition) => ({
    policy: definition.policy,
    retryLimit: definition.retry.limit,
    retryDelay: definition.retry.delaySeconds,
    retryBackoff: definition.retry.backoff,
    // pg-boss takes a ceiling only with backoff.
    ...(definition.retry.backoff && definition.retry.maxDelaySeconds !== null
      ? { retryDelayMax: definition.retry.maxDelaySeconds }
      : {}),
    expireInSeconds: definition.timeoutSeconds,
    deadLetter: DEAD_LETTER_QUEUE,
  });

  if ((await boss.getQueue(DEAD_LETTER_QUEUE)) === null) {
    await boss.createQueue(DEAD_LETTER_QUEUE, { policy: 'standard', ...DEAD_LETTER_RETRY });
  }
  for (const definition of definitions.values()) {
    const existing = await boss.getQueue(definition.name);
    const wanted = queueOptions(definition);
    if (existing === null) {
      await boss.createQueue(definition.name, wanted);
      continue;
    }
    if (existing.policy !== definition.policy) {
      // pg-boss can't change a queue's policy in place; an operator migrates it (runbook.md).
      logger.error('job policy differs from its queue; keeping the queue', {
        job: definition.name,
        queue_policy: existing.policy,
        job_policy: definition.policy,
      });
    }
    if (options.work) {
      const { policy: _policy, deadLetter: _deadLetter, retryDelayMax, ...rest } = wanted;
      await boss.updateQueue(definition.name, {
        ...rest,
        deadLetter: DEAD_LETTER_QUEUE,
        retryDelayMax: retryDelayMax ?? null,
      });
    }
  }

  if (options.work) {
    const events = options.events as EventSink<PlatformTransaction>;
    const pollingIntervalSeconds = pollIntervalMs / 1_000;
    for (const definition of definitions.values()) {
      await boss.work(
        definition.name,
        {
          pollingIntervalSeconds,
          localConcurrency: definition.concurrency,
          batchSize: 1,
          includeMetadata: true,
          perJobResults: true,
        },
        (batch: JobWithMetadata<unknown>[]) => runBatch(definition, batch, options.db, logger),
      );
    }
    await boss.work(
      DEAD_LETTER_QUEUE,
      { pollingIntervalSeconds, batchSize: 1, includeMetadata: true },
      async (batch: JobWithMetadata<unknown>[]) => {
        for (const dead of batch) await reportDead(dead, options.db, events, logger);
      },
    );
    await syncSchedules(boss, definitions, logger);
  }

  let stopped = false;
  return {
    async send(definition, data, sendOptions = {}) {
      const known = definitions.get(definition.name);
      if (known === undefined) throw new TypeError(`job ${definition.name} was not given to startJobs`);
      const checked = checkData(definition.name, definition.data, data);
      return boss.send(definition.name, checked, {
        ...(sendOptions.singletonKey === undefined ? {} : { singletonKey: sendOptions.singletonKey }),
        ...(sendOptions.startAfter === undefined ? {} : { startAfter: sendOptions.startAfter }),
        ...(sendOptions.priority === undefined ? {} : { priority: sendOptions.priority }),
      });
    },
    async retry(id) {
      const name = await nameOf(boss, id);
      if (name === null) return false;
      return (await boss.retry(name, id)).affected > 0;
    },
    async cancel(id) {
      const name = await nameOf(boss, id);
      if (name === null) return false;
      return (await boss.cancel(name, id)).affected > 0;
    },
    async metrics() {
      const queues = await boss.getQueues([...definitions.keys(), DEAD_LETTER_QUEUE]);
      return queues
        .map((queue) => ({
          name: queue.name,
          ready: queue.readyCount,
          deferred: queue.deferredCount,
          active: queue.activeCount,
          failed: queue.failedCount,
          oldestReadySeconds: queue.readyOldestSeconds,
        }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      await boss.stop({ graceful: true, timeout: stopTimeoutMs, close: true });
    },
  };
}

/** One attempt of one job: check the data, run it, and report the outcome to pg-boss. */
async function runBatch(
  definition: JobDefinition,
  batch: JobWithMetadata<unknown>[],
  db: Kysely<VoiceDatabase>,
  parent: Logger,
): Promise<JobResult[]> {
  const results: JobResult[] = [];
  for (const job of batch) {
    const orgId: OrgId | null = orgIdOf(job.data);
    const attempt = job.retryCount + 1;
    const logger = parent.child({
      job: definition.name,
      job_id: job.id,
      attempt,
      ...(orgId === null ? {} : { org_id: orgId }),
    });
    let data: unknown;
    try {
      data = checkData(definition.name, definition.data, job.data);
    } catch (error) {
      // Data its own schema refuses won't pass on a retry either: straight to the dead letters.
      logger.error('job data refused by its schema; dead-lettered', { error: errorName(error) });
      results.push({ id: job.id, status: 'deadletter', output: { error: 'invalid_data' } });
      continue;
    }
    const started = Date.now();
    try {
      await definition.run({
        id: job.id,
        name: definition.name,
        data,
        orgId,
        attempt,
        signal: job.signal,
        logger,
        db,
      });
      logger.info('job completed', { ms: Date.now() - started });
      results.push({ id: job.id, status: 'completed' });
    } catch (error) {
      const last = job.retryCount >= job.retryLimit;
      logger[last ? 'error' : 'warn'](last ? 'job failed; no retries left' : 'job failed; will retry', {
        ms: Date.now() - started,
        error: errorName(error),
        message: error instanceof Error ? error.message : String(error),
      });
      // The stored output is only the error's name: pg-boss's tables keep no personal data (Q4).
      results.push({ id: job.id, status: 'failed', output: { error: errorName(error) } });
    }
  }
  return results;
}

/** Emits `job.dead` for a dead letter (10.5), as the platform. Throws to have pg-boss retry it. */
async function reportDead(
  dead: JobWithMetadata<unknown>,
  db: Kysely<VoiceDatabase>,
  events: EventSink<PlatformTransaction>,
  logger: Logger,
): Promise<void> {
  const jobId = dead.sourceId ?? dead.id;
  const jobName = dead.sourceName ?? DEAD_LETTER_QUEUE;
  const orgId = orgIdOf(dead.data);
  const attempts = (dead.sourceRetryCount ?? 0) + 1;
  await withPlatform(db, (tx) =>
    events.emit(tx, { type: 'job.dead', data: { job_id: jobId, job_name: jobName, org_id: orgId, attempts } }),
  );
  logger.error('job dead-lettered', {
    job: jobName,
    job_id: jobId,
    attempts,
    ...(orgId === null ? {} : { org_id: orgId }),
  });
}

/** Makes pg-boss's schedules match the definitions: adds and updates theirs, removes any other. */
async function syncSchedules(
  boss: PgBoss,
  definitions: ReadonlyMap<string, JobDefinition>,
  logger: Logger,
): Promise<void> {
  const wanted = new Set<string>();
  for (const definition of definitions.values()) {
    for (const schedule of definition.schedules) {
      const data = checkData(definition.name, definition.data, schedule.data);
      await boss.schedule(definition.name, schedule.cron, data, {
        tz: schedule.tz ?? 'UTC',
        precision: schedule.precision ?? 'minute',
        ...(schedule.key === undefined ? {} : { key: schedule.key }),
      });
      wanted.add(`${definition.name}\u0000${schedule.key ?? ''}`);
    }
  }
  for (const existing of await boss.getSchedules()) {
    if (wanted.has(`${existing.name}\u0000${existing.key ?? ''}`)) continue;
    await boss.unschedule(existing.name, existing.key ?? undefined);
    logger.info('schedule removed: no job defines it', { job: existing.name, key: existing.key ?? '' });
  }
}

/** The queue of a job, read from pg-boss's table by ID; null for an ID that isn't a job. */
async function nameOf(boss: PgBoss, id: string): Promise<string | null> {
  if (!UUID.test(id)) return null;
  const { rows } = await boss.getDb().executeSql(`SELECT name FROM ${JOBS_SCHEMA}.job WHERE id = $1 LIMIT 1`, [id]);
  const row = rows[0] as { name?: unknown } | undefined;
  return typeof row?.name === 'string' ? row.name : null;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

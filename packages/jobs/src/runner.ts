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
// pg-boss runs on a pool of its own, whose connections start in the `voice_jobs_owner` role
// (db/migrations/*_jobs_baseline.sql). That role owns the `pgboss` schema, since pg-boss creates its
// tables (and one per queue) at run time, and holds no privilege on any Voice table, so pg-boss's
// connections touch only its own schema. A job sent inside a module's transaction runs pg-boss's
// statements as `voice_jobs`, which changes rows only. A job's work on Voice tables goes through
// `withOrg` or `withPlatform` on the service's pool (QUESTIONS.md Q1, Q2).

import type { EventSink, OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import { errorReason, type Logger } from '@devresponse/voice-core';
import {
  createNotifications,
  currentModule,
  DB_ROLES,
  dbEnv,
  directUrl,
  inModule,
  type Notifications,
  type NotificationsHandle,
  type PlatformTransaction,
  transactionOf,
  type VoiceDatabase,
  withPlatform,
} from '@devresponse/voice-db';
import { CompiledQuery, type Kysely, sql } from 'kysely';
import { type Db, type JobResult, type JobWithMetadata, PgBoss } from 'pg-boss';
import { checkData, type JobDefinition, type JobSender, orgIdOf, RESERVED_PREFIX } from './definition.ts';

export type { SendOptions } from './definition.ts';

import { env } from './env.ts';

/** pg-boss's schema, owned by the `voice_jobs_owner` role (packages/db SCHEMA.md, `pgboss.*`). */
export const JOBS_SCHEMA = 'pgboss';
/** The role a job sent in a caller's transaction runs as: pg-boss's rows, no DDL, nothing else. */
export const JOBS_ROLE = DB_ROLES.jobs;
/** The role pg-boss's own pool runs as: owns its schema, so it may create its tables; nothing else. */
export const JOBS_OWNER_ROLE = DB_ROLES.jobsOwner;
/** Where every job goes once its retries are used up (design 5 "dead letters"; event `job.dead`). */
export const DEAD_LETTER_QUEUE = `${RESERVED_PREFIX}dead`;
/**
 * How often emitting `job.dead` for one dead letter is tried. The event sink writes to the Voice
 * database, so a failure is an outage, and the dead letter stays in its queue meanwhile.
 */
const DEAD_LETTER_RETRY = { retryLimit: 10, retryDelay: 30, retryBackoff: true, retryDelayMax: 3_600 } as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

/** A job's state in pg-boss, as `GET /v1/ops/jobs` shows it (10.4; the catalog's `JobStatus`). */
export type JobStatus = 'created' | 'retry' | 'active' | 'completed' | 'cancelled' | 'failed';

/** Every JobStatus, in pg-boss's order. */
export const JOB_STATUSES: readonly JobStatus[] = ['created', 'retry', 'active', 'completed', 'cancelled', 'failed'];

/** One job as the operator sees it (10.4 `/v1/ops/jobs`; the catalog's `Job`; QUESTIONS.md Q9). */
export interface JobRecord {
  /** pg-boss's ID, a UUID. */
  id: string;
  /** The job's name, which is its queue's (JobDefinition.name). */
  name: string;
  /** The organization its data names as `orgId`; null when it names none. */
  orgId: OrgId | null;
  status: JobStatus;
  /** Attempts started: 0 before the first, then one more for each run. */
  attempts: number;
  /**
   * Why the last attempt failed, while the job waits for its retry or after it failed for good: the
   * error's name, the only part the runner stores (Q4), or `timeout` when the attempt ran past its
   * time. Null in every other state.
   */
  lastError: string | null;
  createdAt: Date;
  /** The latest change pg-boss records: when the job was created, last started or finished. */
  updatedAt: Date;
}

/**
 * Where a page of `Jobs.list` ended: pass it back, unchanged, as `after` for the next page. `at` is the
 * last job's creation time to the microsecond, as pg-boss keeps it (a Date would lose the microseconds
 * and skip jobs created in the same millisecond).
 */
export interface JobListPosition {
  at: string;
  id: string;
}

export interface JobListOptions {
  /** Only jobs in this state. */
  status?: JobStatus;
  /** At most this many jobs, 1 to JOB_LIST_LIMIT_MAX. */
  limit: number;
  /** The `next` of the page before; left out for the first page. */
  after?: JobListPosition;
}

/** A page of jobs, newest first; `next` is null on the last page. */
export interface JobList {
  items: JobRecord[];
  next: JobListPosition | null;
}

/** The most jobs one `Jobs.list` page holds (the API's own page limit is lower). */
export const JOB_LIST_LIMIT_MAX = 500;

export interface StartJobsOptions {
  /** The service's database, on which jobs open `withOrg` or `withPlatform` and `job.dead` is written. */
  db: Kysely<VoiceDatabase>;
  /**
   * What every run gets as `job.services`: the server's `Services` (`@devresponse/voice-api-kit`), which a
   * job reads with `jobServices(job)` (AGENTS.md "Services"). Opaque here, because this library sits
   * below the API kit. Left out, `job.services` is undefined and `jobServices` throws.
   */
  services?: unknown;
  /** Every job definition (collectJobs). */
  definitions: readonly JobDefinition[];
  /** The runner works queues, keeps schedules and turns dead letters into events; the edge only sends. */
  work: boolean;
  /** Where `job.dead` goes (W1-EVT). Required with `work`. */
  events?: EventSink<PlatformTransaction>;
  logger: Logger;
  /** pg-boss's database. Default: packages/db `directUrl`. */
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
  /**
   * Where the runner LISTENs for the jobs that have `wakeOn`. Default: a connection of its own, opened
   * only when a definition has `wakeOn`, and closed by `stop`.
   */
  notifications?: Notifications;
}

/** After a wake's send is turned away (the job is already waiting or running), one more try this much later. */
export const WAKE_RETRY_MS = 1_000;

/** The started jobs: send, operate and stop. */
export interface Jobs {
  /** Sends one job (JobSender); a job's run gets the same function as `job.send`. */
  send: JobSender;
  /** Runs a failed or cancelled job again (`POST /v1/ops/jobs/{id}/retry`, 10.4). False when no such job can be retried. */
  retry(id: string): Promise<boolean>;
  /** Cancels a job that hasn't finished (`POST /v1/ops/jobs/{id}/cancel`, 10.4). False when no such job can be cancelled. */
  cancel(id: string): Promise<boolean>;
  /** Each defined queue's counts, and the dead letters', as of pg-boss's last monitor pass (every minute or so on the runner). */
  metrics(): Promise<QueueMetrics[]>;
  /**
   * The defined jobs pg-boss still keeps, newest first (`GET /v1/ops/jobs`, 10.4), in pages: by
   * creation time, then ID. Jobs of the dead letters' queue aren't listed, since each is a copy of a
   * failed job that is. Throws a TypeError for a limit outside 1 to JOB_LIST_LIMIT_MAX, an unknown
   * status, or an `after` that isn't an earlier page's `next` (QUESTIONS.md Q9).
   */
  list(options: JobListOptions): Promise<JobList>;
  /** One defined job by ID (`POST /v1/ops/jobs/{id}/retry|cancel` answer it, 10.4); null for any other ID. */
  get(id: string): Promise<JobRecord | null>;
  /** Stops working, waits up to the stop timeout for running jobs, and closes pg-boss's pool. */
  stop(): Promise<void>;
}

/**
 * pg-boss's `db` option over the caller's open transaction (`SendOptions.tx`; QUESTIONS.md Q10). Each
 * statement pg-boss runs for the send runs in that transaction as voice_jobs, the only role with rights
 * on pg-boss's schema, and the transaction's own role (the module's, `voice_<module>` or `voice_<module>_platform`) is put back right
 * after, so the caller's work goes on under row-level security. The organization setting is left as
 * it was. A statement that fails aborts the caller's transaction, which then rolls back with its
 * role; nothing is put back on a transaction that can't run another statement.
 */
function inTransaction(tx: OrgTransaction | PlatformTransaction): Db {
  const trx = transactionOf(tx);
  return {
    async executeSql(text: string, values: unknown[] = []) {
      const before = await sql<{ role: string }>`select current_setting('role') as role`.execute(trx);
      const role = before.rows[0]?.role;
      if (currentModule(tx) === null || role === undefined || !role.startsWith('voice_') || role === DB_ROLES.none) {
        throw new Error(`jobs: send in a transaction inside the sending module's inModule, not as role ${role}`);
      }
      await sql`select set_config('role', ${JOBS_ROLE}, true)`.execute(trx);
      const result = await trx.executeQuery(CompiledQuery.raw(text, values));
      await sql`select set_config('role', ${role}, true)`.execute(trx);
      return { rows: [...result.rows] };
    },
  };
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
    // Never through PgBouncer: pg-boss needs its startup role and its advisory locks.
    connectionString: options.connectionString ?? directUrl(dbEnv.read()),
    connectionTimeoutMillis: options.connectionString === undefined ? dbEnv.read().DATABASE_POOL_WAIT_MS : 5_000,
    schema: JOBS_SCHEMA,
    // A startup parameter, like the service pool's voice_none: every connection is voice_jobs_owner
    // from its first query.
    options: `-c role=${JOBS_OWNER_ROLE}`,
    max: options.poolMax ?? settings.JOBS_POOL_MAX,
    ...(options.applicationName === undefined ? {} : { application_name: options.applicationName }),
    // The migration creates the schema for voice_jobs_owner; pg-boss creates and upgrades its tables in it,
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

  /** Each queue's worker, for `notifyWorker`. */
  const workers = new Map<string, string>();
  /** Notifications on each `wakeOn` job's channel so far (JobContext.wakes). */
  const wakeCounts = new Map<string, number>();
  const wakeCount = (definition: JobDefinition): (() => number) | undefined =>
    definition.wakeOn === null ? undefined : () => wakeCounts.get(definition.name) ?? 0;
  const listeners: Array<() => Promise<void>> = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let notifications: Notifications | undefined;
  let ownNotifications: NotificationsHandle | undefined;
  let stopped = false;
  const stopping = new AbortController();

  const send: JobSender = async (definition, data, sendOptions = {}) => {
    if (definitions.get(definition.name) === undefined) {
      throw new TypeError(`job ${definition.name} was not given to startJobs`);
    }
    const checked = checkData(definition.name, definition.data, data);
    return boss.send(definition.name, checked, {
      ...(sendOptions.singletonKey === undefined ? {} : { singletonKey: sendOptions.singletonKey }),
      ...(sendOptions.startAfter === undefined ? {} : { startAfter: sendOptions.startAfter }),
      ...(sendOptions.priority === undefined ? {} : { priority: sendOptions.priority }),
      ...(sendOptions.tx === undefined ? {} : { db: inTransaction(sendOptions.tx) }),
    });
  };

  if (options.work) {
    const events = options.events as EventSink<PlatformTransaction>;
    const pollingIntervalSeconds = pollIntervalMs / 1_000;
    for (const definition of definitions.values()) {
      const worker = await boss.work(
        definition.name,
        {
          pollingIntervalSeconds,
          localConcurrency: definition.concurrency,
          batchSize: 1,
          includeMetadata: true,
          perJobResults: true,
        },
        (batch: JobWithMetadata<unknown>[]) =>
          runBatch(
            definition,
            batch,
            options.db,
            send,
            options.services,
            logger,
            wakeCount(definition),
            stopping.signal,
            (job) => coveredByRetry(boss, definition, job),
          ),
      );
      workers.set(definition.name, worker);
    }
    await boss.work(
      DEAD_LETTER_QUEUE,
      { pollingIntervalSeconds, batchSize: 1, includeMetadata: true },
      async (batch: JobWithMetadata<unknown>[]) => {
        for (const dead of batch) await reportDead(dead, options.db, events, logger);
      },
    );
    await syncSchedules(boss, definitions, logger);
    for (const definition of definitions.values()) {
      if (definition.wakeOn === null) continue;
      if (notifications === undefined && options.notifications !== undefined) notifications = options.notifications;
      if (notifications === undefined) {
        ownNotifications = openNotifications(options, logger);
        notifications = ownNotifications;
      }
      const wake = waker(definition);
      listeners.push(
        await notifications.listen(definition.wakeOn, { onNotify: () => wake(true), onReconnect: () => wake(true) }),
      );
      // Once at start: whatever was written while no runner listened runs now, not at the next schedule.
      wake(false);
    }
  }

  /**
   * Runs a `wakeOn` job now: sends it with its first schedule's data and wakes its worker. A send the
   * policy turns away (one is already waiting or running) is tried once more WAKE_RETRY_MS later, so
   * a notification that lands as a run ends still gets a run. Sends don't overlap.
   */
  function waker(definition: JobDefinition): (counted: boolean) => void {
    const data = definition.schedules[0]?.data ?? {};
    let sending = false;
    let again = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const go = async (retrying: boolean): Promise<void> => {
      if (stopped) return;
      if (sending) {
        again = true;
        return;
      }
      sending = true;
      try {
        do {
          again = false;
          const id = await send(definition, data);
          const worker = workers.get(definition.name);
          if (worker !== undefined) boss.notifyWorker(worker);
          if (id === null && !retrying && retry === undefined && !stopped) {
            const timer = setTimeout(() => {
              timers.delete(timer);
              retry = undefined;
              void go(true);
            }, WAKE_RETRY_MS);
            retry = timer;
            timers.add(timer);
          }
        } while (again && !stopped);
      } catch (error) {
        logger.warn('jobs: could not wake a job', { job: definition.name, error: errorName(error) });
      } finally {
        sending = false;
      }
    };
    return (counted) => {
      if (counted) wakeCounts.set(definition.name, (wakeCounts.get(definition.name) ?? 0) + 1);
      void go(false);
    };
  }

  return {
    send,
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
    async list(listOptions) {
      const { status, limit, after } = listOptions;
      if (!Number.isInteger(limit) || limit < 1 || limit > JOB_LIST_LIMIT_MAX) {
        throw new TypeError(`jobs.list: limit must be a whole number from 1 to ${JOB_LIST_LIMIT_MAX}`);
      }
      if (status !== undefined && !JOB_STATUSES.includes(status)) {
        throw new TypeError(`jobs.list: unknown status ${String(status)}`);
      }
      if (after !== undefined && (!UUID.test(after.id) || !POSITION_AT.test(after.at))) {
        throw new TypeError('jobs.list: after must be the `next` of an earlier page');
      }
      const values: unknown[] = [[...definitions.keys()]];
      const where = ['name = ANY($1::text[])'];
      if (status !== undefined) {
        values.push(status);
        where.push(`state = $${values.length}::${JOBS_SCHEMA}.job_state`);
      }
      if (after !== undefined) {
        values.push(after.at, after.id);
        where.push(`(created_on, id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`);
      }
      values.push(limit + 1);
      const query =
        `SELECT ${JOB_RECORD_COLUMNS} FROM ${JOBS_SCHEMA}.job WHERE ${where.join(' AND ')} ` +
        `ORDER BY created_on DESC, id DESC LIMIT $${values.length}`;
      const { rows } = await boss.getDb().executeSql(query, values);
      const page = (rows as JobRow[]).slice(0, limit);
      const last = page.at(-1);
      return {
        items: page.map(jobRecord),
        next: rows.length > limit && last !== undefined ? { at: last.created_at, id: last.id } : null,
      };
    },
    async get(id) {
      if (!UUID.test(id)) return null;
      const query = `SELECT ${JOB_RECORD_COLUMNS} FROM ${JOBS_SCHEMA}.job WHERE id = $1::uuid AND name = ANY($2::text[]) LIMIT 1`;
      const { rows } = await boss.getDb().executeSql(query, [id, [...definitions.keys()]]);
      const row = rows[0] as JobRow | undefined;
      return row === undefined ? null : jobRecord(row);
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
      stopping.abort();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const unlisten of listeners.splice(0)) await unlisten().catch(() => undefined);
      await ownNotifications?.close().catch(() => undefined);
      await boss.stop({ graceful: true, timeout: stopTimeoutMs, close: true });
    },
  };
}

/** The runner's own LISTEN connection, for the `wakeOn` jobs when no `notifications` was given. */
function openNotifications(options: StartJobsOptions, logger: Logger): NotificationsHandle {
  return createNotifications({
    ...(options.connectionString === undefined ? {} : { connectionString: options.connectionString }),
    applicationName: `${options.applicationName ?? 'voice-jobs'}-listen`,
    logger,
  });
}

/**
 * Whether another job with the same key and the same data already waits for its retry, so that retry
 * does this job's work too (QUESTIONS.md Q11). A `stately` queue holds one job per key in each state:
 * pg-boss has no room for a second one waiting to retry and would fail it for good after one attempt.
 * The answer holds until this job is settled: the waiting one can't start while this one runs.
 */
async function coveredByRetry(
  boss: PgBoss,
  definition: JobDefinition,
  job: JobWithMetadata<unknown>,
): Promise<boolean> {
  if (definition.policy !== 'stately') return false;
  const { rows } = await boss.getDb().executeSql(
    `SELECT 1 FROM ${JOBS_SCHEMA}.job AS mine JOIN ${JOBS_SCHEMA}.job AS other
        ON other.name = mine.name
       AND COALESCE(other.singleton_key, '') = COALESCE(mine.singleton_key, '')
       AND other.data IS NOT DISTINCT FROM mine.data
     WHERE mine.name = $1 AND mine.id = $2 AND other.id <> mine.id AND other.state = 'retry'
     LIMIT 1`,
    [definition.name, job.id],
  );
  return rows.length > 0;
}

/** One attempt of one job: check the data, run it, and report the outcome to pg-boss. */
async function runBatch(
  definition: JobDefinition,
  batch: JobWithMetadata<unknown>[],
  db: Kysely<VoiceDatabase>,
  send: JobSender,
  services: unknown,
  parent: Logger,
  wakes: (() => number) | undefined,
  stopping: AbortSignal,
  covered: (job: JobWithMetadata<unknown>) => Promise<boolean>,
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
        send,
        services,
        stopping,
        ...(wakes === undefined ? {} : { wakes }),
      });
      logger.info('job completed', { ms: Date.now() - started });
      results.push({ id: job.id, status: 'completed' });
    } catch (error) {
      const last = job.retryCount >= job.retryLimit;
      if (!last && (await covered(job).catch(() => false))) {
        logger.warn('job failed; the same job already waits for its retry', {
          ms: Date.now() - started,
          error: errorName(error),
          error_message: errorReason(error),
        });
        results.push({ id: job.id, status: 'completed' });
        continue;
      }
      logger[last ? 'error' : 'warn'](last ? 'job failed; no retries left' : 'job failed; will retry', {
        ms: Date.now() - started,
        error: errorName(error),
        error_message: errorReason(error),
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
    inModule(tx, 'ops', () =>
      events.emit(tx, { type: 'job.dead', data: { job_id: jobId, job_name: jobName, org_id: orgId, attempts } }),
    ),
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

/**
 * What `Jobs.list` and `Jobs.get` read of pg-boss's job table, through pg-boss's own pool, since only
 * pg-boss's roles may read it, never a module's (Q1). Of the data, only its `orgId` is read.
 */
const JOB_RECORD_COLUMNS = [
  'id::text AS id',
  'name',
  "data->>'orgId' AS org_id",
  'state::text AS state',
  'started_on IS NOT NULL AS started',
  'retry_count',
  "CASE WHEN state IN ('retry', 'failed') THEN output END AS failure",
  'created_on',
  `to_char(created_on AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at`,
  'GREATEST(created_on, started_on, completed_on) AS updated_on',
].join(', ');

/** JobListPosition.at as JOB_RECORD_COLUMNS writes it: UTC, to the microsecond. */
const POSITION_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

interface JobRow {
  id: string;
  name: string;
  org_id: string | null;
  state: string;
  started: boolean;
  retry_count: number | string;
  failure: unknown;
  created_on: Date | string;
  created_at: string;
  updated_on: Date | string;
}

/** A row of JOB_RECORD_COLUMNS as a JobRecord. */
function jobRecord(row: JobRow): JobRecord {
  return {
    id: row.id,
    name: row.name,
    orgId: typeof row.org_id === 'string' && row.org_id !== '' ? row.org_id : null,
    status: row.state as JobStatus,
    // pg-boss counts a retry when an attempt after the first starts (retry_count), so once the first
    // attempt has started, the attempts started are one more than that (QUESTIONS.md Q9).
    attempts: row.started ? Number(row.retry_count) + 1 : 0,
    lastError: failureOf(row.failure),
    createdAt: new Date(row.created_on),
    updatedAt: new Date(row.updated_on),
  };
}

/** The error name a failed attempt stored (`{ error }`, runBatch), or `timeout` for pg-boss's expiry. */
function failureOf(output: unknown): string | null {
  if (typeof output !== 'object' || output === null) return null;
  const { error, value } = output as { error?: unknown; value?: unknown };
  if (typeof error === 'string' && error !== '') return error;
  const message = (value as { message?: unknown } | null | undefined)?.message;
  return message === 'job timed out' ? 'timeout' : null;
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

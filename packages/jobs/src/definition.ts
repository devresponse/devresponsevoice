// Job definitions and their discovery (design 4.4, 6.2; AGENTS.md rule 4). A package declares its
// jobs in `src/jobs.ts`, as `export const jobs = [defineJob({ ... }), ...]`. apps/server finds every
// package's `jobs` export, and `collectJobs` checks them and hands them to `startJobs` (runner.ts).
//
// A job's data carries IDs only, never personal data: pg-boss's tables have no row-level security
// and keep their own retention (packages/db SCHEMA.md, `pgboss.*`). Work on Voice tables runs inside
// the job through `withOrg` or `withPlatform`, never on pg-boss's connection.

import type { OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { PlatformTransaction, VoiceDatabase } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import type { z } from 'zod';

const BRAND = Symbol.for('@devresponse/voice-jobs/definition');

/**
 * A job's name: lowercase words joined by dots, such as `billing.rate` or `knowledge.drift_check`,
 * at most 128 characters (the `job.dead` event's `job_name`). The `jobs.` prefix is this package's own.
 */
export const JOB_NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
export const JOB_NAME_MAX = 128;
/** The prefix of this package's own queues, such as the dead letters' (runner.ts). */
export const RESERVED_PREFIX = 'jobs.';

/**
 * The most a job's data may weigh as JSON. Data is IDs and a few flags (QUESTIONS.md Q4), so a
 * payload past this is almost certainly carrying content it shouldn't.
 */
export const JOB_DATA_MAX_BYTES = 2_048;

/**
 * Retries (design 5 "Jobs": retries, backoff). `limit` is how many times a failed job runs again,
 * so it runs at most `limit + 1` times; then it goes to the dead letters and `job.dead` is emitted.
 * With `backoff`, the delay doubles from `delaySeconds` on each retry, with jitter, up to
 * `maxDelaySeconds`.
 */
export interface JobRetry {
  limit: number;
  delaySeconds: number;
  backoff: boolean;
  maxDelaySeconds: number | null;
}

/** The retries a job gets unless it says otherwise (QUESTIONS.md Q5). */
export const DEFAULT_JOB_RETRY: Readonly<JobRetry> = Object.freeze({
  limit: 5,
  delaySeconds: 30,
  backoff: true,
  maxDelaySeconds: 3_600,
});

/** How long one attempt may run before it counts as failed and is retried, unless the job says otherwise. */
export const DEFAULT_JOB_TIMEOUT_SECONDS = 900;

/**
 * How many of a job may wait and run at once, across every runner (pg-boss queue policies):
 * - `standard`: any number.
 * - `singleton`: one running at a time; any number waiting.
 * - `stately`: at most one waiting and one running.
 * - `exclusive`: at most one, waiting or running.
 * - `short`: at most one waiting; any number running.
 * Each can be narrowed per key with `singletonKey` when sending, such as one per organization.
 */
export type JobPolicy = 'standard' | 'singleton' | 'stately' | 'exclusive' | 'short';

/** A recurring run (design 5 "Jobs": cron), sent by whichever runner's scheduler gets there first. */
export interface JobSchedule<D> {
  /** A cron expression, such as `*\/5 * * * *` for every 5 minutes. */
  cron: string;
  /** The IANA time zone the expression is read in. Default UTC. */
  tz?: string;
  /** The data each run gets. */
  data: D;
  /** Tells two schedules of one job apart. Default: none, so a job has one unnamed schedule. */
  key?: string;
  /**
   * `minute` (the default) sends at most one run a minute. `second` sends one for every occurrence of
   * an expression with a seconds field, such as `*\/10 * * * * *`.
   */
  precision?: 'minute' | 'second';
}

/** How a send narrows or delays one job (`Jobs.send`, `JobContext.send`). */
export interface SendOptions {
  /**
   * With policy `singleton`, `stately`, `exclusive` or `short`: the policy applies per key, such as an
   * organization ID. With `standard`, a key turns nothing away: every send makes a job (pg-boss 12
   * reads a standard queue's keys only for throttling, which this library doesn't offer).
   */
  singletonKey?: string;
  /** Run no earlier than this. */
  startAfter?: Date;
  /** Higher runs first. Default 0. */
  priority?: number;
  /**
   * Sends the job in this open transaction (`withOrg` or `withPlatform`), so it exists only if the
   * transaction commits, and no worker can start it before then (design 7.7 "Lifecycle": "every job
   * has a document from its first second"; 10.9 step 5; QUESTIONS.md Q10). Without it the job is
   * inserted at once on pg-boss's own connection, and may start before the caller's transaction
   * commits, or even after it rolls back. A test's own `JobSender` may ignore it.
   */
  tx?: OrgTransaction | PlatformTransaction;
}

/**
 * Sends one job, after checking its data against the definition (IDs only, JOB_DATA_MAX_BYTES).
 * Resolves to its ID, or null when a singleton policy or key turned it away. Throws for a job that
 * wasn't given to startJobs.
 */
export type JobSender = <S extends z.ZodType>(
  definition: JobDefinition<S>,
  data: z.input<S>,
  options?: SendOptions,
) => Promise<string | null>;

/** What a job's `run` receives for one attempt. */
export interface JobContext<D> {
  /** pg-boss's job ID: the same across retries, and the ID `/v1/ops/jobs/{id}` takes (10.4). */
  id: string;
  name: string;
  data: D;
  /** The organization the job runs for, when its data has an `orgId`; null otherwise. */
  orgId: OrgId | null;
  /** This attempt, from 1. */
  attempt: number;
  /** Aborted when the attempt times out or the runner stops: stop work and throw. */
  signal: AbortSignal;
  /** Carries the job's name, ID, attempt and organization. */
  logger: Logger;
  /** The Voice database. Open `withOrg` or `withPlatform` on it; a bare query is refused. */
  db: Kysely<VoiceDatabase>;
  /**
   * Sends another job, as the runner's `Jobs.send` does: a scheduled job fanning out per organization,
   * or an outbox relay (QUESTIONS.md Q2). A run that sends and then fails sends again on its retry, so
   * pass a `singletonKey` where a second copy would do harm.
   */
  send: JobSender;
  /**
   * The server's services (`startJobs({ services })`): read them with `jobServices(job)` from
   * `@devresponse/voice-api-kit` (AGENTS.md "Services"). Undefined when the runner was started without.
   */
  services: unknown;
  /**
   * For a job with `wakeOn`: how many notifications on its channel this process has had so far. A run
   * that reads it before a pass and sees it move after knows that something was written meanwhile.
   * Undefined for other jobs, and in a test's own context.
   */
  wakes?: () => number;
  /**
   * Aborted as soon as the runner starts to stop, while `signal` lets a run go on until the stop timeout.
   * For a run that works through a list and can leave the rest to the next run: end early, and return.
   * Undefined in a test's own context.
   */
  stopping?: AbortSignal;
}

/** A NOTIFY channel name, as `wakeOn` takes it: a lower-case SQL identifier. */
export const WAKE_CHANNEL = /^[a-z_][a-z0-9_]{0,62}$/;

export interface JobSpec<S extends z.ZodType> {
  name: string;
  /** The data's schema, checked when the job is sent and again when it runs. IDs only. */
  data: S;
  /** One attempt. Resolve to complete the job; throw to fail this attempt, which is retried. */
  run(job: JobContext<z.output<S>>): Promise<void>;
  retry?: Partial<JobRetry>;
  timeoutSeconds?: number;
  policy?: JobPolicy;
  /** Attempts of this job one runner works at once. Default 1. */
  concurrency?: number;
  schedules?: ReadonlyArray<JobSchedule<z.input<S>>>;
  /**
   * A NOTIFY channel that runs the job at once: the runner LISTENs on it, and on each notification (and
   * once when it starts, and after its connection comes back) sends the job with its first schedule's
   * data and wakes the worker. The schedule stays as the fallback. Needs a schedule.
   */
  wakeOn?: string;
}

/** A checked job definition, as `defineJob` returns it. */
export interface JobDefinition<S extends z.ZodType = z.ZodType> {
  readonly [BRAND]: true;
  readonly name: string;
  readonly data: S;
  // A method, so a definition of any data type is a JobDefinition (method parameters are bivariant).
  run(job: JobContext<z.output<S>>): Promise<void>;
  readonly retry: Readonly<JobRetry>;
  readonly timeoutSeconds: number;
  readonly policy: JobPolicy;
  readonly concurrency: number;
  readonly schedules: ReadonlyArray<JobSchedule<z.input<S>>>;
  readonly wakeOn: string | null;
}

const POLICIES: readonly JobPolicy[] = ['standard', 'singleton', 'stately', 'exclusive', 'short'];

function wholeNumber(value: number, min: number, max: number, what: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${what} must be a whole number from ${min} to ${max}; got ${value}`);
  }
  return value;
}

/** Checks a name against JOB_NAME and JOB_NAME_MAX. */
export function isJobName(name: string): boolean {
  return name.length <= JOB_NAME_MAX && JOB_NAME.test(name);
}

/**
 * Declares a job. Throws for a malformed name, retry, timeout, policy, concurrency or schedule, so
 * a package with a bad definition fails at start, not when the job first runs.
 */
export function defineJob<S extends z.ZodType>(spec: JobSpec<S>): JobDefinition<S> {
  if (!isJobName(spec.name)) {
    throw new TypeError(
      `job name ${JSON.stringify(spec.name)} must be lowercase words joined by dots, such as billing.rate, at most ${JOB_NAME_MAX} characters`,
    );
  }
  if (spec.name.startsWith(RESERVED_PREFIX)) {
    throw new TypeError(`job name ${spec.name}: the ${RESERVED_PREFIX} prefix belongs to packages/jobs`);
  }
  const retry: JobRetry = { ...DEFAULT_JOB_RETRY, ...spec.retry };
  wholeNumber(retry.limit, 0, 100, `${spec.name} retry.limit`);
  wholeNumber(retry.delaySeconds, 0, 86_400, `${spec.name} retry.delaySeconds`);
  if (retry.maxDelaySeconds !== null)
    wholeNumber(retry.maxDelaySeconds, 1, 604_800, `${spec.name} retry.maxDelaySeconds`);
  const timeoutSeconds = wholeNumber(
    spec.timeoutSeconds ?? DEFAULT_JOB_TIMEOUT_SECONDS,
    1,
    86_400,
    `${spec.name} timeoutSeconds`,
  );
  const policy = spec.policy ?? 'standard';
  if (!POLICIES.includes(policy)) throw new TypeError(`${spec.name} policy must be one of ${POLICIES.join(', ')}`);
  const concurrency = wholeNumber(spec.concurrency ?? 1, 1, 100, `${spec.name} concurrency`);
  const schedules = [...(spec.schedules ?? [])];
  const keys = new Set<string>();
  for (const schedule of schedules) {
    if (typeof schedule.cron !== 'string' || schedule.cron.trim() === '') {
      throw new TypeError(`${spec.name}: a schedule needs a cron expression`);
    }
    if (schedule.precision !== undefined && schedule.precision !== 'minute' && schedule.precision !== 'second') {
      throw new TypeError(`${spec.name}: a schedule's precision is minute or second`);
    }
    const key = schedule.key ?? '';
    if (keys.has(key)) throw new TypeError(`${spec.name}: two schedules with the key ${JSON.stringify(key)}`);
    keys.add(key);
    checkData(spec.name, spec.data, schedule.data);
  }
  const wakeOn = spec.wakeOn ?? null;
  if (wakeOn !== null) {
    if (!WAKE_CHANNEL.test(wakeOn)) throw new TypeError(`${spec.name}: wakeOn must be a lower-case SQL identifier`);
    if (schedules.length === 0) throw new TypeError(`${spec.name}: a job with wakeOn needs a schedule as its fallback`);
  }
  return Object.freeze({
    [BRAND]: true as const,
    name: spec.name,
    data: spec.data,
    run: spec.run,
    retry: Object.freeze(retry),
    timeoutSeconds,
    policy,
    concurrency,
    schedules: Object.freeze(schedules),
    wakeOn,
  });
}

export function isJobDefinition(value: unknown): value is JobDefinition {
  return typeof value === 'object' && value !== null && (value as { [BRAND]?: unknown })[BRAND] === true;
}

/**
 * Checks a job's data with its schema and JOB_DATA_MAX_BYTES, and returns what the schema gives.
 * Throws a TypeError naming the job, never the data (which may hold what it shouldn't).
 */
export function checkData<S extends z.ZodType>(name: string, schema: S, data: unknown): z.output<S> & object {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    const where = parsed.error.issues.map((issue) => issue.path.join('.') || '(root)').join(', ');
    throw new TypeError(`${name}: the job's data doesn't match its schema at ${where}`);
  }
  const value = parsed.data;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${name}: a job's data is an object`);
  }
  const bytes = new TextEncoder().encode(JSON.stringify(value)).length;
  if (bytes > JOB_DATA_MAX_BYTES) {
    throw new TypeError(`${name}: the job's data is ${bytes} bytes; at most ${JOB_DATA_MAX_BYTES}, IDs only`);
  }
  return value;
}

/** The organization a job's data names, as `orgId`; null when it names none. */
export function orgIdOf(data: unknown): OrgId | null {
  if (typeof data !== 'object' || data === null || !('orgId' in data)) return null;
  const orgId = (data as { orgId: unknown }).orgId;
  return typeof orgId === 'string' && orgId !== '' ? orgId : null;
}

/** One package's `src/jobs.ts` export, as apps/server's discovery finds it. */
export interface DiscoveredJobs {
  package: string;
  jobs: unknown;
}

/**
 * Checks what discovery found (AGENTS.md rule 4): each `jobs` export is an array of `defineJob`
 * results, and no job name appears twice across packages. Returns every definition. Throws naming
 * the package, so a bad `jobs.ts` stops the runner at start.
 */
export function collectJobs(found: readonly DiscoveredJobs[]): JobDefinition[] {
  const byName = new Map<string, string>();
  const all: JobDefinition[] = [];
  for (const entry of found) {
    if (!Array.isArray(entry.jobs)) {
      throw new TypeError(`${entry.package}: src/jobs.ts must export \`jobs\`, an array of defineJob(...) results`);
    }
    for (const job of entry.jobs) {
      if (!isJobDefinition(job)) {
        throw new TypeError(`${entry.package}: every entry of \`jobs\` must come from defineJob(...)`);
      }
      const other = byName.get(job.name);
      if (other !== undefined) throw new TypeError(`job ${job.name} is defined by both ${other} and ${entry.package}`);
      byName.set(job.name, entry.package);
      all.push(job);
    }
  }
  return all;
}

// The event relay (db/README.md, "Events"): carries each module's outbox to the modules that consume
// its events. A module declares what it consumes in its `src/consumers.ts`, as
// `export const consumers = [defineConsumer({ ... })]`; apps/server finds those exports, and
// `createRelayJobs` turns them into the relay's jobs.
//
// Order. Each consumer has a cursor per module (voice.relay_cursors) in commit order: rows are read
// only below the oldest transaction still running (`xid < pg_snapshot_xmin(pg_current_snapshot())`),
// in (xid, id) order, so a row can never appear behind a cursor, however long its transaction ran
// (the webhooks stream reads webhooks.events the same way, reader.ts). A consumer applies each of its
// rows with `applyEvent` (one transaction for the event's organization, at most once per consumer,
// never an aggregate version older than one it applied), and a row is marked published once every
// consumer of its module has passed it.
//
// Failures. A consumer whose event fails is held at that event alone; the other consumers go on. The
// failure is kept in voice.relay_attempts with the next attempt's time (exponential backoff, at most
// one attempt per run). After RELAY_MAX_ATTEMPTS the event goes to voice.relay_dead_letters, the
// consumer goes on, and a job `events.replay_dead_letter` is queued for it: it tries once more later,
// and when that fails too it is dead-lettered like any job (`job.dead`), so the operator sees it in
// `GET /v1/ops/jobs` and replays it with `POST /v1/ops/jobs/{id}/retry` once the cause is fixed.
//
// Runs. `events.relay` runs when an outbox is written (the runner LISTENs on voice_outbox: wakeOn),
// once when the runner starts, and every 5 seconds behind both (retries, a lost notification). A run
// stops within RELAY_RUN_BUDGET_MS, well inside its job timeout, and at its abort signal, keeping what
// it has done.
//
// When the relay starts, it writes the declarations into voice.subscriptions, so the database shows
// who listens to what.

import type { OrgTransaction } from '@devresponse/voice-contracts';
import type { ModuleTransaction } from '@devresponse/voice-db';
import {
  type AllTables,
  applyEvent,
  type ConsumeOutcome,
  inModule,
  inModulePlatform,
  isModuleName,
  MODULE_NAMES,
  type ModuleName,
  type PlatformTransaction,
  transactionOf,
  type VoiceDatabase,
  type VoiceEvent,
  withPlatform,
} from '@devresponse/voice-db';
import { type Kysely, sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { defineJob, type JobContext, type JobDefinition } from './definition.ts';

/** `<module>.<thing>.<verb>.v<N>`, each segment a name or `*` (one segment). */
export const SUBSCRIPTION_PATTERN = /^([a-z][a-z0-9_]*|\*)(\.([a-z][a-z0-9_]*|\*))+$/;
const CONSUMER_NAME = /^[a-z][a-z0-9_]*$/;

/** Rows the relay reads for one consumer of one module per pass. */
export const RELAY_BATCH = 200;
/** Attempts one event gets for one consumer before it is dead-lettered for that consumer. */
export const RELAY_MAX_ATTEMPTS = 10;
/** The wait after a first failure; it doubles with each further one, up to RELAY_RETRY_MAX_MS. */
export const RELAY_RETRY_BASE_MS = 2_000;
export const RELAY_RETRY_MAX_MS = 300_000;
/** events.relay's job timeout. */
export const RELAY_TIMEOUT_SECONDS = 120;
/** How long one run of events.relay may keep starting work: half its timeout. */
export const RELAY_RUN_BUDGET_MS = 60_000;
/** The channel voice.notify_outbox() sends on when an outbox is written (foundation migration). */
export const OUTBOX_CHANNEL = 'voice_outbox';
/** The role that owns the relay's bookkeeping (voice.relay_*, voice.subscriptions). */
const JOBS_ROLE = 'voice_jobs';
/** A cursor before every row: (0, the lowest uuid). */
const START = { xid: '0', id: '00000000-0000-0000-0000-000000000000' } as const;

/** The wait before attempt `attempts + 1`, after `attempts` failures. */
export function retryDelayMs(attempts: number): number {
  return Math.min(RELAY_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RELAY_RETRY_MAX_MS);
}

/** What a consumer's `handle` receives besides the event. */
export interface ConsumerContext {
  /** The event's transaction: an OrgTransaction for an organization's event, else a PlatformTransaction. */
  tx: OrgTransaction | PlatformTransaction;
  /** The relay job's context: its services (`jobServices(job)`), logger and `send`. */
  job: JobContext<unknown>;
}

export interface ConsumerSpec<M extends ModuleName = ModuleName> {
  /** Unique across the build, `<module>_<what>`, such as `inbox_calls`. */
  consumer: string;
  /** The consuming module: `handle` runs as it (inModule), and its consumed_events records the event. */
  module: M;
  /** Event types it takes: `calls.call.ended.v1`, or with `*` for one segment, `calls.call.*.v1`. */
  patterns: readonly string[];
  /**
   * Skip an event whose aggregate version is below the newest this consumer applied for the same
   * aggregate (applyEvent). Default true; turn it off only for a consumer whose events of one
   * aggregate must all apply whatever their order.
   */
  dropStale?: boolean;
  /** Applies one event, on the consuming module's tables. Throw to have the relay try it again on a later run. */
  handle(trx: ModuleTransaction<M>, event: VoiceEvent, context: ConsumerContext): Promise<void>;
}

const CONSUMER = Symbol('voice.consumer');

export interface ConsumerDefinition extends Readonly<Omit<ConsumerSpec, 'handle'>> {
  readonly [CONSUMER]: true;
  readonly matchers: readonly RegExp[];
  /** Runs `handle` as the consuming module (inModule) in the event's transaction `tx`. */
  run(tx: OrgTransaction | PlatformTransaction, event: VoiceEvent, context: Omit<ConsumerContext, 'tx'>): Promise<void>;
}

/** A consumer as defineConsumer returns it: `handle` keeps its module's table types. */
export interface ModuleConsumerDefinition<M extends ModuleName> extends ConsumerDefinition {
  readonly module: M;
  readonly handle: ConsumerSpec<M>['handle'];
}

/** A pattern as a regular expression that both JavaScript and Postgres (`~`) read the same way. */
function regexOf(pattern: string): string {
  return `^${pattern
    .split('.')
    .map((part) => (part === '*' ? '[a-z0-9_]+' : part))
    .join('\\.')}$`;
}

export function defineConsumer<M extends ModuleName>(spec: ConsumerSpec<M>): ModuleConsumerDefinition<M> {
  if (!CONSUMER_NAME.test(spec.consumer)) throw new TypeError(`consumer ${JSON.stringify(spec.consumer)}: bad name`);
  if (!isModuleName(spec.module)) throw new TypeError(`consumer ${spec.consumer}: not a module: ${spec.module}`);
  if (spec.patterns.length === 0) throw new TypeError(`consumer ${spec.consumer}: no patterns`);
  for (const pattern of spec.patterns) {
    if (!SUBSCRIPTION_PATTERN.test(pattern)) throw new TypeError(`consumer ${spec.consumer}: bad pattern ${pattern}`);
    const source = pattern.split('.', 1)[0] ?? '';
    if (source !== '*' && !isModuleName(source)) {
      throw new TypeError(`consumer ${spec.consumer}: pattern ${pattern} names no module`);
    }
  }
  return Object.freeze({
    ...spec,
    patterns: Object.freeze([...spec.patterns]),
    matchers: Object.freeze(spec.patterns.map((pattern) => new RegExp(regexOf(pattern)))),
    run: (tx: OrgTransaction | PlatformTransaction, event: VoiceEvent, context: Omit<ConsumerContext, 'tx'>) =>
      inModule(tx, spec.module, (trx) => spec.handle(trx, event, { ...context, tx })),
    [CONSUMER]: true as const,
  });
}

export function isConsumerDefinition(value: unknown): value is ConsumerDefinition {
  return typeof value === 'object' && value !== null && CONSUMER in value && value[CONSUMER] === true;
}

/** Whether `consumer` takes events of `type`. */
export function consumes(consumer: ConsumerDefinition, type: string): boolean {
  return consumer.matchers.some((matcher) => matcher.test(type));
}

/** Whether `consumer` may take any event of `module`'s outbox. */
function listensTo(consumer: ConsumerDefinition, module: ModuleName): boolean {
  return consumer.patterns.some((pattern) => {
    const source = pattern.split('.', 1)[0];
    return source === '*' || source === module;
  });
}

/** One package's `src/consumers.ts` export, as apps/server's discovery finds it. */
export interface DiscoveredConsumers {
  package: string;
  consumers: unknown;
}

/** Checks what discovery found: arrays of defineConsumer results, each consumer name once. */
export function collectConsumers(found: readonly DiscoveredConsumers[]): ConsumerDefinition[] {
  const out: ConsumerDefinition[] = [];
  const names = new Set<string>();
  for (const entry of found) {
    if (!Array.isArray(entry.consumers) || !entry.consumers.every(isConsumerDefinition)) {
      throw new TypeError(
        `${entry.package}: src/consumers.ts must export \`consumers\`, an array of defineConsumer(...)`,
      );
    }
    for (const consumer of entry.consumers) {
      if (names.has(consumer.consumer)) throw new TypeError(`consumer ${consumer.consumer} is defined twice`);
      names.add(consumer.consumer);
      out.push(consumer);
    }
  }
  return out;
}

/**
 * Runs `work` in a transaction of its own as voice_jobs, the role of the relay's bookkeeping
 * (voice.relay_*, voice.subscriptions). Its own transaction, so no module's work shares it and the
 * transaction's module role (inModule) can't be left out of step with the role that runs.
 */
export function asJobs<T>(db: Kysely<VoiceDatabase>, work: (trx: Transaction<AllTables>) => Promise<T>): Promise<T> {
  return withPlatform(db, async (tx) => {
    const trx = transactionOf(tx);
    await sql`select set_config('role', ${JOBS_ROLE}, true)`.execute(trx);
    return work(trx);
  });
}

interface OutboxRow {
  id: string;
  xid: string;
  org_id: string | null;
  type: string;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: string;
  occurred_at: Date;
  payload: Record<string, unknown>;
}

const OUTBOX_COLUMNS = sql`id::text as id, xid::text as xid, org_id, type, aggregate_type, aggregate_id,
  aggregate_version::text as aggregate_version, occurred_at, payload`;

function eventOf(module: ModuleName, row: OutboxRow): VoiceEvent {
  return {
    id: row.id,
    module,
    orgId: row.org_id,
    type: row.type,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    aggregateVersion: Number(row.aggregate_version),
    occurredAt: row.occurred_at.toISOString(),
    payload: row.payload,
  };
}

/** A place in a module's (xid, id) order; decimal xid, uuid id. */
interface Position {
  xid: string;
  id: string;
}

function isAfter(a: Position, b: Position): boolean {
  const ax = BigInt(a.xid);
  const bx = BigInt(b.xid);
  if (ax !== bx) return ax > bx;
  return a.id > b.id;
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

/**
 * Writes the declarations into voice.subscriptions: adds the new, removes what no consumer declares,
 * and forgets the cursors and pending attempts of consumers no longer declared (a consumer added back
 * later starts from the rows not yet published, like any new one). Dead letters stay.
 */
export async function syncSubscriptions(
  db: Kysely<VoiceDatabase>,
  consumers: readonly ConsumerDefinition[],
): Promise<void> {
  const wanted = consumers.flatMap((c) => c.patterns.map((pattern) => ({ consumer: c.consumer, pattern })));
  const names = consumers.map((c) => c.consumer);
  await asJobs(db, async (trx) => {
    const { rows } = await sql<{ consumer: string; pattern: string }>`
        select consumer, pattern from voice.subscriptions`.execute(trx);
    const key = (r: { consumer: string; pattern: string }) => `${r.consumer} ${r.pattern}`;
    const want = new Set(wanted.map(key));
    const have = new Set(rows.map(key));
    for (const row of rows) {
      if (!want.has(key(row))) {
        await sql`delete from voice.subscriptions where consumer = ${row.consumer} and pattern = ${row.pattern}`.execute(
          trx,
        );
      }
    }
    for (const row of wanted) {
      if (!have.has(key(row))) {
        await sql`insert into voice.subscriptions (consumer, pattern) values (${row.consumer}, ${row.pattern})`.execute(
          trx,
        );
      }
    }
    await sql`delete from voice.relay_cursors where consumer <> all(${names}::text[])`.execute(trx);
    await sql`delete from voice.relay_attempts where consumer <> all(${names}::text[])`.execute(trx);
  });
}

/** An event a consumer gave up on (voice.relay_dead_letters). */
export interface DeadLetter {
  consumer: string;
  eventId: string;
  module: ModuleName;
  eventType: string;
  orgId: string | null;
  attempts: number;
  lastError: string;
  status: 'dead' | 'replayed' | 'discarded';
  firstFailedAt: Date;
  deadAt: Date;
  resolvedAt: Date | null;
}

export interface RelayOptions {
  db: Kysely<VoiceDatabase>;
  consumers: readonly ConsumerDefinition[];
  job: JobContext<unknown>;
  /** @deprecated Ignored: attempts are kept in voice.relay_attempts. */
  failures?: Map<string, number>;
  /** Rows read per consumer and module. Default RELAY_BATCH. */
  batch?: number;
  modules?: readonly ModuleName[];
  /**
   * `<consumer> <event id>` of the attempts made in this run: an event is tried at most once per run
   * (the relay job passes one set to each of its passes). Default: a set for this pass.
   */
  tried?: Set<string>;
  /** Start no new event after this time (milliseconds since the epoch). */
  deadline?: number;
  /** Start no new event once this is aborted. */
  signal?: AbortSignal;
  /** Called after an event is dead-lettered for a consumer (the relay job queues its replay job). */
  onDeadLetter?: (letter: DeadLetter) => Promise<void>;
}

export interface RelayResult {
  /** Outbox rows marked published (every consumer of their module has passed them). */
  published: number;
  /** Events a consumer applied. */
  applied: number;
  /** Events a consumer skipped as older than one it applied (applyEvent `stale`). */
  stale: number;
  /** Events dead-lettered for a consumer. */
  deadLettered: number;
  /** Modules where a consumer is held at a failing event (failed now, or waiting for its next attempt). */
  held: ModuleName[];
  /** A consumer read a full batch and went through it: there may be more to read now. */
  more: boolean;
  /** The pass stopped early, at the deadline or the abort signal. */
  stopped: boolean;
}

interface Attempt {
  attempts: number;
  waiting: boolean;
  firstFailedAt: Date;
}

/** Consumer `consumer`'s cursors and pending attempts in `module`. */
async function readState(
  db: Kysely<VoiceDatabase>,
  module: ModuleName,
  names: readonly string[],
): Promise<{ cursors: Map<string, Position>; attempts: Map<string, Attempt> }> {
  return asJobs(db, async (trx) => {
    const cursors = await sql<{ consumer: string; xid: string; event_id: string }>`
      select consumer, xid::text as xid, event_id::text as event_id from voice.relay_cursors
       where module = ${module} and consumer = any(${names}::text[])`.execute(trx);
    const attempts = await sql<{
      consumer: string;
      event_id: string;
      attempts: number;
      waiting: boolean;
      first_failed_at: Date;
    }>`
      select consumer, event_id::text as event_id, attempts, next_attempt_at > now() as waiting, first_failed_at
        from voice.relay_attempts
       where module = ${module} and consumer = any(${names}::text[])`.execute(trx);
    return {
      cursors: new Map(cursors.rows.map((r) => [r.consumer, { xid: r.xid, id: r.event_id }])),
      attempts: new Map(
        attempts.rows.map((r) => [
          `${r.consumer} ${r.event_id}`,
          { attempts: r.attempts, waiting: r.waiting, firstFailedAt: r.first_failed_at },
        ]),
      ),
    };
  });
}

/**
 * The rows of `module` after `after` that `consumer` takes, committed and below the horizon, in
 * (xid, id) order; and the horizon itself, as a position before every row still to come.
 */
async function readRows(
  db: Kysely<VoiceDatabase>,
  module: ModuleName,
  consumer: ConsumerDefinition,
  after: Position,
  limit: number,
): Promise<{ rows: OutboxRow[]; horizon: Position }> {
  const regexes = consumer.patterns.map(regexOf);
  return withPlatform(db, (tx) =>
    inModulePlatform(tx, module, async (trx) => {
      // One statement, so the rows and the horizon come from one snapshot. Published rows are behind
      // every cursor, so the partial index on unpublished (xid, id) serves the read.
      const { rows } = await sql<OutboxRow & { horizon: string; present: boolean }>`
        select h.horizon, r.id is not null as present, r.*
          from (select pg_snapshot_xmin(pg_current_snapshot())::text as horizon) h
          left join lateral (
            select ${OUTBOX_COLUMNS}
              from ${sql.table(`${module}.outbox`)}
             where published_at is null
               and xid < pg_snapshot_xmin(pg_current_snapshot())
               and (xid, id) > (${after.xid}::xid8, ${after.id}::uuid)
               and type ~ any(${regexes}::text[])
             order by xid, id
             limit ${limit}
          ) r on true`.execute(trx);
      const horizon = { xid: rows[0]?.horizon ?? '0', id: START.id };
      return { rows: rows.filter((row) => row.present), horizon };
    }),
  );
}

/** Records a failed attempt; returns the attempts so far, and the dead letter when they ran out. */
async function recordFailure(
  db: Kysely<VoiceDatabase>,
  consumer: string,
  event: VoiceEvent,
  previous: Attempt | undefined,
  error: unknown,
): Promise<{ attempts: number; letter: DeadLetter | null }> {
  const attempts = (previous?.attempts ?? 0) + 1;
  const lastError = errorText(error);
  return asJobs(db, async (trx) => {
    if (attempts < RELAY_MAX_ATTEMPTS) {
      await sql`
        insert into voice.relay_attempts (consumer, event_id, module, attempts, next_attempt_at, last_error)
        values (${consumer}, ${event.id}::uuid, ${event.module}, ${attempts},
                now() + make_interval(secs => ${retryDelayMs(attempts) / 1000}), ${lastError})
        on conflict (consumer, event_id) do update
           set attempts = excluded.attempts, next_attempt_at = excluded.next_attempt_at,
               last_error = excluded.last_error`.execute(trx);
      return { attempts, letter: null };
    }
    const { rows } = await sql<{ dead_at: Date; first_failed_at: Date }>`
      insert into voice.relay_dead_letters
        (consumer, event_id, module, event_type, org_id, attempts, last_error, first_failed_at)
      values (${consumer}, ${event.id}::uuid, ${event.module}, ${event.type}, ${event.orgId}, ${attempts},
              ${lastError}, ${previous?.firstFailedAt ?? new Date()})
      on conflict (consumer, event_id) do update
         set attempts = voice.relay_dead_letters.attempts + excluded.attempts, last_error = excluded.last_error,
             status = 'dead', dead_at = now(), resolved_at = null
      returning dead_at, first_failed_at`.execute(trx);
    await sql`delete from voice.relay_attempts where consumer = ${consumer} and event_id = ${event.id}::uuid`.execute(
      trx,
    );
    const row = rows[0];
    return {
      attempts,
      letter: {
        consumer,
        eventId: event.id,
        module: event.module,
        eventType: event.type,
        orgId: event.orgId,
        attempts,
        lastError,
        status: 'dead',
        firstFailedAt: row?.first_failed_at ?? new Date(),
        deadAt: row?.dead_at ?? new Date(),
        resolvedAt: null,
      },
    };
  });
}

/** Applies one event for one consumer, as the consuming module, in the event's organization. */
function applyFor(consumer: ConsumerDefinition, event: VoiceEvent, job: JobContext<unknown>): Promise<ConsumeOutcome> {
  return applyEvent(
    job.db,
    consumer.module,
    consumer.consumer,
    event,
    (tx, e) => consumer.run(tx, e, { job }),
    consumer.dropStale === undefined ? {} : { dropStale: consumer.dropStale },
  );
}

/** One pass over every module's outbox, for every consumer. */
export async function relayOnce(options: RelayOptions): Promise<RelayResult> {
  const result: RelayResult = {
    published: 0,
    applied: 0,
    stale: 0,
    deadLettered: 0,
    held: [],
    more: false,
    stopped: false,
  };
  const batch = options.batch ?? RELAY_BATCH;
  const tried = options.tried ?? new Set<string>();
  const logger = options.job.logger;
  const out = () =>
    (options.deadline !== undefined && Date.now() >= options.deadline) || options.signal?.aborted === true;

  for (const module of options.modules ?? MODULE_NAMES) {
    if (out()) {
      result.stopped = true;
      break;
    }
    const listening = options.consumers.filter((c) => listensTo(c, module));
    const names = listening.map((c) => c.consumer);
    const state = listening.length === 0 ? null : await readState(options.db, module, names);
    let held = false;
    const ends: Position[] = [];
    for (const consumer of listening) {
      const start = state?.cursors.get(consumer.consumer) ?? START;
      let cursor: Position = start;
      let moved = false;
      let stop = false;
      const { rows, horizon } = await readRows(options.db, module, consumer, cursor, batch);
      for (const row of rows) {
        if (out()) {
          result.stopped = true;
          stop = true;
          break;
        }
        const event = eventOf(module, row);
        const key = `${consumer.consumer} ${event.id}`;
        const previous = state?.attempts.get(key);
        if (previous?.waiting === true || tried.has(key)) {
          held = true;
          stop = true;
          break;
        }
        try {
          const outcome = await applyFor(consumer, event, options.job);
          if (outcome === 'applied') result.applied += 1;
          if (outcome === 'stale') {
            result.stale += 1;
            logger.info('relay: skipped an event older than one the consumer applied', {
              event_id: event.id,
              event_type: event.type,
              consumer: consumer.consumer,
            });
          }
          if (previous !== undefined) {
            await asJobs(options.db, (trx) =>
              sql`delete from voice.relay_attempts where consumer = ${consumer.consumer} and event_id = ${event.id}::uuid`.execute(
                trx,
              ),
            );
          }
        } catch (error) {
          tried.add(key);
          const { attempts, letter } = await recordFailure(options.db, consumer.consumer, event, previous, error);
          const fields = {
            event_id: event.id,
            event_type: event.type,
            consumer: consumer.consumer,
            attempts,
            error: errorText(error),
          };
          if (letter === null) {
            logger.warn('relay: a consumer failed; this consumer waits for the next attempt', {
              ...fields,
              next_attempt_in_ms: retryDelayMs(attempts),
            });
            held = true;
            stop = true;
            break;
          }
          result.deadLettered += 1;
          logger.error('relay: dead-lettered an event a consumer keeps failing; the consumer goes on', fields);
          if (options.onDeadLetter !== undefined) {
            await options.onDeadLetter(letter).catch((sendError: unknown) =>
              logger.error("relay: could not queue the dead letter's replay", {
                ...fields,
                error: errorText(sendError),
              }),
            );
          }
        }
        cursor = { xid: row.xid, id: row.id };
        moved = true;
      }
      if (!stop) {
        if (rows.length < batch) {
          // Every row of this consumer's types below the horizon is behind it now.
          if (isAfter(horizon, cursor)) cursor = horizon;
        } else {
          result.more = true;
        }
      }
      // Stored only past a row it read: a cursor moved only to the horizon reads nothing new behind it,
      // so it needn't be written on every pass.
      if (moved) {
        const at = cursor;
        await asJobs(options.db, (trx) =>
          sql`
            insert into voice.relay_cursors (consumer, module, xid, event_id)
            values (${consumer.consumer}, ${module}, ${at.xid}::xid8, ${at.id}::uuid)
            on conflict (consumer, module) do update set xid = excluded.xid, event_id = excluded.event_id`.execute(trx),
        );
      }
      ends.push(cursor);
      if (result.stopped) break;
    }
    if (held) result.held.push(module);
    if (result.stopped && ends.length < listening.length) break;
    result.published += await publish(options.db, module, ends);
  }
  return result;
}

/**
 * Marks the rows of `module` that every consumer has passed (`ends`: each consumer's cursor) as
 * published, and counts them in voice.relay_state. With no consumer, every committed row below the
 * horizon is passed.
 */
async function publish(db: Kysely<VoiceDatabase>, module: ModuleName, ends: readonly Position[]): Promise<number> {
  let upTo: Position | null = null;
  for (const end of ends) if (upTo === null || isAfter(upTo, end)) upTo = end;
  const limit = upTo;
  const done = await withPlatform(db, (tx) =>
    inModulePlatform(tx, module, async (trx) => {
      const passed =
        limit === null
          ? sql`xid < pg_snapshot_xmin(pg_current_snapshot())`
          : sql`(xid, id) <= (${limit.xid}::xid8, ${limit.id}::uuid)`;
      const { rows } = await sql<{ n: number; last: string | null }>`
        with p as (
          update ${sql.table(`${module}.outbox`)} set published_at = now()
           where published_at is null and ${passed}
          returning xid, id
        )
        select count(*)::int as n, (select id::text from p order by xid desc, id desc limit 1) as last from p`.execute(
        trx,
      );
      return { n: rows[0]?.n ?? 0, last: rows[0]?.last ?? null };
    }),
  );
  if (done.n > 0) {
    await asJobs(db, (trx) =>
      sql`
        insert into voice.relay_state (module, last_published_at, last_event_id, events_published)
        values (${module}, now(), ${done.last}::uuid, ${done.n})
        on conflict (module) do update
           set last_published_at = excluded.last_published_at,
               last_event_id = excluded.last_event_id,
               events_published = voice.relay_state.events_published + excluded.events_published`.execute(trx),
    );
  }
  return done.n;
}

interface DeadLetterRow {
  consumer: string;
  event_id: string;
  module: string;
  event_type: string;
  org_id: string | null;
  attempts: number;
  last_error: string;
  status: DeadLetter['status'];
  first_failed_at: Date;
  dead_at: Date;
  resolved_at: Date | null;
}

function deadLetterOf(row: DeadLetterRow): DeadLetter {
  if (!isModuleName(row.module)) throw new Error(`voice.relay_dead_letters: not a module: ${row.module}`);
  return {
    consumer: row.consumer,
    eventId: row.event_id,
    module: row.module,
    eventType: row.event_type,
    orgId: row.org_id,
    attempts: row.attempts,
    lastError: row.last_error,
    status: row.status,
    firstFailedAt: row.first_failed_at,
    deadAt: row.dead_at,
    resolvedAt: row.resolved_at,
  };
}

const DEAD_LETTER_COLUMNS = sql`consumer, event_id::text as event_id, module, event_type, org_id, attempts, last_error,
  status, first_failed_at, dead_at, resolved_at`;

/** Dead letters, oldest first: by default only those still dead. */
export async function listDeadLetters(
  db: Kysely<VoiceDatabase>,
  options: { consumer?: string; status?: DeadLetter['status']; limit?: number } = {},
): Promise<DeadLetter[]> {
  const status = options.status ?? 'dead';
  const limit = options.limit ?? 100;
  return asJobs(db, async (trx) => {
    const { rows } = await sql<DeadLetterRow>`
      select ${DEAD_LETTER_COLUMNS} from voice.relay_dead_letters
       where status = ${status} and (${options.consumer ?? null}::text is null or consumer = ${options.consumer ?? null})
       order by dead_at, consumer, event_id
       limit ${limit}`.execute(trx);
    return rows.map(deadLetterOf);
  });
}

/** One dead letter, whatever its status; null when the consumer never gave up on that event. */
export async function getDeadLetter(
  db: Kysely<VoiceDatabase>,
  consumer: string,
  eventId: string,
): Promise<DeadLetter | null> {
  return asJobs(db, async (trx) => {
    const { rows } = await sql<DeadLetterRow>`
      select ${DEAD_LETTER_COLUMNS} from voice.relay_dead_letters
       where consumer = ${consumer} and event_id = ${eventId}::uuid`.execute(trx);
    return rows[0] === undefined ? null : deadLetterOf(rows[0]);
  });
}

/** What replaying one dead letter did. */
export type ReplayOutcome = ConsumeOutcome | 'not_dead' | 'event_gone';

/**
 * Applies a dead letter's event for its consumer once more (applyEvent: the event is skipped as
 * `stale` when the consumer has since applied a newer version of its aggregate, or as `repeat`), and
 * marks it replayed. `not_dead` when no such dead letter is still dead; `event_gone` when the outbox
 * no longer holds the event, which stays dead. Throws, leaving it dead with the new error, when the
 * consumer fails again or is no longer declared.
 */
export async function replayDeadLetter(options: {
  consumers: readonly ConsumerDefinition[];
  job: JobContext<unknown>;
  consumer: string;
  eventId: string;
}): Promise<ReplayOutcome> {
  const { job } = options;
  const db = job.db;
  const letter = await asJobs(db, async (trx) => {
    const { rows } = await sql<DeadLetterRow>`
      select ${DEAD_LETTER_COLUMNS} from voice.relay_dead_letters
       where consumer = ${options.consumer} and event_id = ${options.eventId}::uuid and status = 'dead'`.execute(trx);
    return rows[0] === undefined ? null : deadLetterOf(rows[0]);
  });
  if (letter === null) return 'not_dead';
  const consumer = options.consumers.find((c) => c.consumer === letter.consumer);
  if (consumer === undefined) throw new Error(`replay: consumer ${letter.consumer} is not declared in this build`);
  const row = await withPlatform(db, (tx) =>
    inModulePlatform(tx, letter.module, async (trx) => {
      const { rows } = await sql<OutboxRow>`
        select ${OUTBOX_COLUMNS} from ${sql.table(`${letter.module}.outbox`)} where id = ${letter.eventId}::uuid`.execute(
        trx,
      );
      return rows[0] ?? null;
    }),
  );
  if (row === null) return 'event_gone';
  let outcome: ConsumeOutcome;
  try {
    outcome = await applyFor(consumer, eventOf(letter.module, row), job);
  } catch (error) {
    await asJobs(db, (trx) =>
      sql`
        update voice.relay_dead_letters set attempts = attempts + 1, last_error = ${errorText(error)}
         where consumer = ${letter.consumer} and event_id = ${letter.eventId}::uuid`.execute(trx),
    );
    throw error;
  }
  await resolveDeadLetter(db, letter.consumer, letter.eventId, 'replayed');
  job.logger.info('relay: replayed a dead letter', {
    consumer: letter.consumer,
    event_id: letter.eventId,
    event_type: letter.eventType,
    outcome,
  });
  return outcome;
}

async function resolveDeadLetter(
  db: Kysely<VoiceDatabase>,
  consumer: string,
  eventId: string,
  status: 'replayed' | 'discarded',
): Promise<boolean> {
  return asJobs(db, async (trx) => {
    const { rows } = await sql<{ n: number }>`
      update voice.relay_dead_letters set status = ${status}, resolved_at = now()
       where consumer = ${consumer} and event_id = ${eventId}::uuid and status = 'dead'
      returning 1 as n`.execute(trx);
    return rows.length === 1;
  });
}

/** Gives up on a dead letter for good; false when no such dead letter is still dead. */
export function discardDeadLetter(db: Kysely<VoiceDatabase>, consumer: string, eventId: string): Promise<boolean> {
  return resolveDeadLetter(db, consumer, eventId, 'discarded');
}

/** Outbox rows stay this long after they are published (a consumer added later starts from now). */
export const OUTBOX_RETENTION_MS = 7 * 86_400_000;
/** A consumer forgets an aggregate's newest applied version after this long without an event of it. */
export const CONSUMED_VERSION_RETENTION_MS = 30 * 86_400_000;
/**
 * An outbox forgets an aggregate's newest version after this long without an event of it: longer
 * than CONSUMED_VERSION_RETENTION_MS, so a consumer has forgotten the aggregate before its versions
 * can start again at 1.
 */
export const EVENT_VERSION_RETENTION_MS = 90 * 86_400_000;

/**
 * Deletes published outbox rows past OUTBOX_RETENTION_MS (but not one still dead-lettered for a
 * consumer, which a replay reads), consumed-event marks past twice that, and the version marks past
 * their retentions. Returns the rows deleted.
 */
export async function purgeOutboxes(db: Kysely<VoiceDatabase>, now: Date = new Date()): Promise<number> {
  const published = new Date(now.getTime() - OUTBOX_RETENTION_MS);
  const consumed = new Date(now.getTime() - 2 * OUTBOX_RETENTION_MS);
  const consumedVersions = new Date(now.getTime() - CONSUMED_VERSION_RETENTION_MS);
  const eventVersions = new Date(now.getTime() - EVENT_VERSION_RETENTION_MS);
  const kept = await asJobs(db, async (trx) => {
    const { rows } = await sql<{ module: string; ids: string[] }>`
      select module, array_agg(event_id::text) as ids from voice.relay_dead_letters
       where status = 'dead' group by module`.execute(trx);
    return new Map(rows.map((r) => [r.module, r.ids]));
  });
  let deleted = 0;
  for (const module of MODULE_NAMES) {
    const keep = kept.get(module) ?? [];
    deleted += await withPlatform(db, (tx) =>
      inModulePlatform(tx, module, async (trx) => {
        const a = await sql`
          delete from ${sql.table(`${module}.outbox`)}
           where published_at < ${published} and id <> all(${keep}::uuid[])`.execute(trx);
        const b =
          await sql`delete from ${sql.table(`${module}.consumed_events`)} where applied_at < ${consumed}`.execute(trx);
        const c = await sql`
          delete from ${sql.table(`${module}.consumed_versions`)} where updated_at < ${consumedVersions}`.execute(trx);
        const d = await sql`
          delete from ${sql.table(`${module}.event_versions`)} where updated_at < ${eventVersions}`.execute(trx);
        return [a, b, c, d].reduce((sum, r) => sum + Number(r.numAffectedRows ?? 0n), 0);
      }),
    );
  }
  return deleted;
}

/** The replay job's data: which consumer's dead letter, and the event's organization for its logs. */
const REPLAY_DATA = z.strictObject({
  consumer: z.string().regex(CONSUMER_NAME),
  eventId: z.uuid(),
  orgId: z.string().min(1).optional(),
});

/** The name of the job that replays one dead letter. */
export const REPLAY_DEAD_LETTER_JOB = 'events.replay_dead_letter';

/**
 * The replay job as a sender names it (`jobs.send(replayDeadLetterJob, data)`), such as the operator's
 * `POST /v1/ops/jobs/dead-letters/{consumer}/{event_id}/replay`. A send needs only the name and the
 * data; the job that runs is the one createRelayJobs defines with the consumers, which every process
 * gives to startJobs. This one never runs.
 */
export const replayDeadLetterJob: JobDefinition<typeof REPLAY_DATA> = defineJob({
  name: REPLAY_DEAD_LETTER_JOB,
  data: REPLAY_DATA,
  async run() {
    throw new Error('replayDeadLetterJob only names the job for a send; createRelayJobs defines the one that runs');
  },
});

/**
 * The relay's jobs for these consumers:
 * - `events.relay`: one pass after another until nothing is left (RELAY_RUN_BUDGET_MS at most), run
 *   when an outbox is written (wakeOn voice_outbox), when the runner starts, and every 5 seconds;
 * - `events.replay_dead_letter`: queued for each dead letter, 5 minutes on; replays it, and after its
 *   retries is dead-lettered as a job (`job.dead`), to be retried by the operator;
 * - `events.outbox_purge`: every hour.
 * Always present, so outboxes are published and purged even with no consumer.
 */
export function createRelayJobs(consumers: readonly ConsumerDefinition[]): JobDefinition[] {
  let synced = false;
  const replay = defineJob({
    name: REPLAY_DEAD_LETTER_JOB,
    data: REPLAY_DATA,
    retry: { limit: 2, delaySeconds: 60, backoff: true },
    timeoutSeconds: 300,
    async run(job) {
      const outcome = await replayDeadLetter({
        consumers,
        job,
        consumer: job.data.consumer,
        eventId: job.data.eventId,
      });
      if (outcome === 'event_gone') {
        throw new Error('replay: the event is no longer in its outbox; discard the dead letter');
      }
    },
  });
  const relay = defineJob({
    name: 'events.relay',
    data: z.strictObject({}),
    policy: 'exclusive',
    retry: { limit: 0 },
    timeoutSeconds: RELAY_TIMEOUT_SECONDS,
    wakeOn: OUTBOX_CHANNEL,
    schedules: [{ cron: '*/5 * * * * *', precision: 'second', data: {} }],
    async run(job) {
      const deadline = Date.now() + RELAY_RUN_BUDGET_MS;
      if (!synced) {
        await syncSubscriptions(job.db, consumers);
        synced = true;
      }
      // Under steady writes a run lasts its whole budget, longer than a stopping runner waits. It ends as the
      // runner starts to stop, or pg-boss would fail it there and report a dead letter for nothing.
      const signal = job.stopping === undefined ? job.signal : AbortSignal.any([job.signal, job.stopping]);
      const tried = new Set<string>();
      const onDeadLetter = async (letter: DeadLetter) => {
        await job.send(
          replay,
          {
            consumer: letter.consumer,
            eventId: letter.eventId,
            ...(letter.orgId === null ? {} : { orgId: letter.orgId }),
          },
          { startAfter: new Date(Date.now() + RELAY_RETRY_MAX_MS) },
        );
      };
      // A wake that arrives during a pass (wakes() moves) means rows the pass may have missed.
      for (;;) {
        const wakes = job.wakes?.() ?? 0;
        const result = await relayOnce({
          db: job.db,
          consumers,
          job,
          tried,
          deadline,
          signal,
          onDeadLetter,
        });
        // Out of time or aborted: what is done is kept, and the next run goes on from there.
        if (result.stopped) break;
        if (!result.more && (job.wakes?.() ?? 0) === wakes) break;
      }
    },
  });
  const purge = defineJob({
    name: 'events.outbox_purge',
    data: z.strictObject({}),
    policy: 'exclusive',
    schedules: [{ cron: '17 * * * *', data: {} }],
    async run(job) {
      const deleted = await purgeOutboxes(job.db);
      if (deleted > 0) job.logger.info('outbox rows purged', { deleted });
    },
  });
  return [relay, replay, purge];
}

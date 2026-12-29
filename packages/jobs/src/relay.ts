// The event relay (db/README.md, "Events"): carries each module's outbox to the modules that consume
// its events. A module declares what it consumes in its `src/consumers.ts`, as
// `export const consumers = [defineConsumer({ ... })]`; apps/server finds those exports, and
// `createRelayJob` turns them into one job that runs every second on the runner.
//
// Each run, module by module, reads the oldest unpublished outbox rows as that module's platform
// role, applies each row to every consumer whose patterns match its type (`consumeEvent`: in one
// transaction for the event's organization, at most once per consumer), and marks the row published.
// Rows go in id order (uuidv7, so time order) and the run stops at a module's first row a consumer
// fails, so a consumer sees a module's events in order. A row that keeps failing for one consumer is
// skipped for that consumer after RELAY_MAX_ATTEMPTS runs and logged at error, so one bad event can't
// hold the module's stream back for good.
//
// When the relay starts, it writes the declarations into voice.subscriptions, so the database shows
// who listens to what.

import type { OrgTransaction } from '@devresponse/voice-contracts';
import type { ModuleTransaction } from '@devresponse/voice-db';
import {
  consumeEvent,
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
import { type Kysely, sql } from 'kysely';
import { z } from 'zod';
import { defineJob, type JobContext, type JobDefinition } from './definition.ts';

/** `<module>.<thing>.<verb>.v<N>`, each segment a name or `*` (one segment). */
export const SUBSCRIPTION_PATTERN = /^([a-z][a-z0-9_]*|\*)(\.([a-z][a-z0-9_]*|\*))+$/;
const CONSUMER_NAME = /^[a-z][a-z0-9_]*$/;

/** Rows the relay takes from one module per run. */
export const RELAY_BATCH = 200;
/** Runs one row may fail for one consumer before the relay skips it for that consumer. */
export const RELAY_MAX_ATTEMPTS = 5;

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

function matcherOf(pattern: string): RegExp {
  return new RegExp(
    `^${pattern
      .split('.')
      .map((part) => (part === '*' ? '[a-z0-9_]+' : part))
      .join('\\.')}$`,
  );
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
    matchers: Object.freeze(spec.patterns.map(matcherOf)),
    run: (tx: OrgTransaction | PlatformTransaction, event: VoiceEvent, context: Omit<ConsumerContext, 'tx'>) =>
      inModule(tx, spec.module, (trx) => spec.handle(trx, event, { ...context, tx })),
    [CONSUMER]: true as const,
  });
}

export function isConsumerDefinition(value: unknown): value is ConsumerDefinition {
  return typeof value === 'object' && value !== null && (value as Record<symbol, unknown>)[CONSUMER] === true;
}

/** Whether `consumer` takes events of `type`. */
export function consumes(consumer: ConsumerDefinition, type: string): boolean {
  return consumer.matchers.some((matcher) => matcher.test(type));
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

interface OutboxRow {
  id: string;
  org_id: string | null;
  type: string;
  aggregate_type: string;
  aggregate_id: string;
  aggregate_version: string;
  occurred_at: Date;
  payload: Record<string, unknown>;
}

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

/** Writes the declarations into voice.subscriptions: adds the new, removes what no consumer declares. */
export async function syncSubscriptions(
  db: Kysely<VoiceDatabase>,
  consumers: readonly ConsumerDefinition[],
): Promise<void> {
  const wanted = consumers.flatMap((c) => c.patterns.map((pattern) => ({ consumer: c.consumer, pattern })));
  await withPlatform(db, async (tx) => {
    const trx = transactionOf(tx);
    await sql`select set_config('role', 'voice_jobs', true)`.execute(trx);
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
    await sql`select set_config('role', 'voice_none', true)`.execute(trx);
  });
}

export interface RelayOptions {
  db: Kysely<VoiceDatabase>;
  consumers: readonly ConsumerDefinition[];
  job: JobContext<unknown>;
  /** Failures per `<event id> <consumer>` across runs. The relay job keeps one for its process. */
  failures: Map<string, number>;
  batch?: number;
  modules?: readonly ModuleName[];
}

export interface RelayResult {
  published: number;
  applied: number;
  /** Modules whose run stopped at a failing row. */
  held: ModuleName[];
}

/** One pass over every module's outbox. */
export async function relayOnce(options: RelayOptions): Promise<RelayResult> {
  const result: RelayResult = { published: 0, applied: 0, held: [] };
  const batch = options.batch ?? RELAY_BATCH;
  for (const module of options.modules ?? MODULE_NAMES) {
    const rows = await withPlatform(options.db, (tx) =>
      inModulePlatform(tx, module, async (trx) => {
        const { rows } = await sql<OutboxRow>`
          select id::text, org_id, type, aggregate_type, aggregate_id, aggregate_version::text, occurred_at, payload
            from ${sql.table(`${module}.outbox`)}
           where published_at is null
           order by id
           limit ${batch}`.execute(trx);
        return rows;
      }),
    );
    const done: string[] = [];
    let held = false;
    for (const row of rows) {
      const event = eventOf(module, row);
      for (const consumer of options.consumers) {
        if (!consumes(consumer, event.type)) continue;
        const key = `${event.id} ${consumer.consumer}`;
        try {
          const fresh = await consumeEvent(options.db, consumer.module, consumer.consumer, event, (tx, e) =>
            consumer.run(tx, e, { job: options.job }),
          );
          if (fresh) result.applied += 1;
          options.failures.delete(key);
        } catch (error) {
          const attempts = (options.failures.get(key) ?? 0) + 1;
          if (attempts >= RELAY_MAX_ATTEMPTS) {
            options.failures.delete(key);
            options.job.logger.error('relay: skipped an event a consumer keeps failing', {
              event_id: event.id,
              event_type: event.type,
              consumer: consumer.consumer,
              attempts,
              error: error instanceof Error ? error.message : String(error),
            });
            continue;
          }
          options.failures.set(key, attempts);
          options.job.logger.warn('relay: a consumer failed; trying again on the next run', {
            event_id: event.id,
            event_type: event.type,
            consumer: consumer.consumer,
            attempts,
            error: error instanceof Error ? error.message : String(error),
          });
          held = true;
          break;
        }
      }
      if (held) break;
      done.push(event.id);
    }
    if (done.length > 0) {
      await withPlatform(options.db, (tx) =>
        inModulePlatform(tx, module, async (trx) => {
          await sql`
            update ${sql.table(`${module}.outbox`)} set published_at = now()
             where id = any(${done}::uuid[]) and published_at is null`.execute(trx);
          const last = done.at(-1) ?? null;
          await sql`select set_config('role', 'voice_jobs', true)`.execute(trx);
          await sql`
            insert into voice.relay_state (module, last_published_at, last_event_id, events_published)
            values (${module}, now(), ${last}::uuid, ${done.length})
            on conflict (module) do update
               set last_published_at = excluded.last_published_at,
                   last_event_id = excluded.last_event_id,
                   events_published = voice.relay_state.events_published + excluded.events_published`.execute(trx);
        }),
      );
      result.published += done.length;
    }
    if (held) result.held.push(module);
  }
  return result;
}

/** Outbox rows stay this long after they are published (a consumer added later starts from now). */
export const OUTBOX_RETENTION_MS = 7 * 86_400_000;

/** Deletes published outbox rows past OUTBOX_RETENTION_MS and consumed-event marks past twice that. */
export async function purgeOutboxes(db: Kysely<VoiceDatabase>, now: Date = new Date()): Promise<number> {
  const published = new Date(now.getTime() - OUTBOX_RETENTION_MS);
  const consumed = new Date(now.getTime() - 2 * OUTBOX_RETENTION_MS);
  let deleted = 0;
  for (const module of MODULE_NAMES) {
    deleted += await withPlatform(db, (tx) =>
      inModulePlatform(tx, module, async (trx) => {
        const a = await sql`delete from ${sql.table(`${module}.outbox`)} where published_at < ${published}`.execute(
          trx,
        );
        const b =
          await sql`delete from ${sql.table(`${module}.consumed_events`)} where applied_at < ${consumed}`.execute(trx);
        return Number(a.numAffectedRows ?? 0n) + Number(b.numAffectedRows ?? 0n);
      }),
    );
  }
  return deleted;
}

/**
 * The relay's jobs for these consumers: `events.relay` every second (one at a time) and
 * `events.outbox_purge` every hour. Always present, so outboxes are published and purged even with
 * no consumer.
 */
export function createRelayJobs(consumers: readonly ConsumerDefinition[]): JobDefinition[] {
  const failures = new Map<string, number>();
  let synced = false;
  const relay = defineJob({
    name: 'events.relay',
    data: z.strictObject({}),
    policy: 'exclusive',
    retry: { limit: 0 },
    timeoutSeconds: 120,
    schedules: [{ cron: '* * * * * *', precision: 'second', data: {} }],
    async run(job) {
      if (!synced) {
        await syncSubscriptions(job.db, consumers);
        synced = true;
      }
      for (let round = 0; round < 10; round += 1) {
        const result = await relayOnce({ db: job.db, consumers, job: job as JobContext<unknown>, failures });
        if (result.published < RELAY_BATCH) break;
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
  return [relay as unknown as JobDefinition, purge as unknown as JobDefinition];
}

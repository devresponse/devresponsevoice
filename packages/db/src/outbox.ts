// Publishing and applying events between modules (db/README.md, "Events").
//
// A module publishes a change with `emit(tx, event)` inside `inModule`: the event goes into the
// module's own outbox in the same transaction as the change, so it exists exactly when the change
// does. The relay (packages/jobs) hands each event to the consumers that subscribe to its type, as a
// job. A consumer applies it with `consumeEvent`, which records the event's id in the consumer's
// module's `consumed_events` in the same transaction as the work, so an event delivered twice is
// applied once, and the aggregate's version in `consumed_versions`, so an event older than one it
// already applied for that aggregate (a late retry, a replayed dead letter) is not applied.
//
// Versions: `emit` keeps the newest version each aggregate got in the module's `event_versions`, in
// the same transaction as the event. An event that names its version (the row's `version` column)
// gets that or the newest so far, whichever is higher; one that names none (the public events the
// webhooks sink writes) gets one past the newest. So an aggregate's versions only go up, in commit
// order (the row lock makes a second writer wait for the first to commit), whichever code emits.

import type { OrgTransaction } from '@devresponse/voice-contracts';
import { type Kysely, sql } from 'kysely';
import type { ModuleName } from './modules.ts';
import type { AllTables } from './schema/index.ts';
import {
  type AnyTransaction,
  currentModule,
  inModulePlatform,
  orgOf,
  type PlatformTransaction,
  transactionOf,
  withOrg,
  withPlatform,
} from './transactions.ts';

/** `<module>.<thing>.<verb>.v<N>`, such as `calls.call.ended.v1`. */
export const EVENT_TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+\.v[0-9]+$/;

export interface NewEvent {
  /** `<module>.<thing>.<verb>.v<N>`; the module must be the one the transaction runs as. */
  type: string;
  /** What changed, such as `call`, and its id. */
  aggregateType: string;
  aggregateId: string;
  /**
   * The changed row's version (its `version` column), so a consumer can drop an older event. Left out,
   * the event gets one past the newest version this module's outbox gave the aggregate. Either way it
   * is never below an earlier event's of the same aggregate (see above).
   */
  aggregateVersion?: number | string | undefined;
  payload: Record<string, unknown>;
  /** When it happened. Default: now. */
  occurredAt?: Date;
  /** The organization, for a platform transaction's event about one organization. */
  orgId?: string | null;
}

/** An event as the relay hands it to a consumer. */
export interface VoiceEvent {
  id: string;
  module: ModuleName;
  orgId: string | null;
  type: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  occurredAt: string;
  payload: Record<string, unknown>;
}

/** Writes `event` to the outbox of the module `tx` runs as now, and returns its id. */
export async function emit(tx: AnyTransaction, event: NewEvent): Promise<string> {
  const module = currentModule(tx);
  if (module === null) throw new Error("emit: call it inside inModule, so the event goes to that module's outbox");
  if (!EVENT_TYPE.test(event.type) || event.type.split('.', 1)[0] !== module) {
    throw new TypeError(`emit: ${module} publishes only ${module}.<thing>.<verb>.v<N> events, not ${event.type}`);
  }
  const orgId = orgOf(tx) ?? event.orgId ?? null;
  let given: number | null = null;
  if (event.aggregateVersion !== undefined) {
    given = Number(event.aggregateVersion);
    if (!Number.isSafeInteger(given) || given < 1) {
      throw new TypeError(`emit: bad aggregate version ${event.aggregateVersion}`);
    }
  }
  const versions = sql.table(`${module}.event_versions`);
  const { rows } = await sql<{ id: string }>`
    with version as (
      insert into ${versions} as v (org_id, aggregate_type, aggregate_id, version)
      values (${orgId}, ${event.aggregateType}, ${event.aggregateId}, coalesce(${given}::bigint, 1))
      on conflict on constraint event_versions_aggregate do update
        set version = case when ${given}::bigint is null then v.version + 1
                           else greatest(v.version, ${given}::bigint) end,
            updated_at = now()
      returning v.version
    )
    insert into ${sql.table(`${module}.outbox`)}
      (org_id, type, aggregate_type, aggregate_id, aggregate_version, occurred_at, payload)
    select ${orgId}, ${event.type}, ${event.aggregateType}, ${event.aggregateId}, version.version,
           ${event.occurredAt ?? new Date()}, ${JSON.stringify(event.payload)}::jsonb
      from version
    returning id`.execute(transactionOf(tx));
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('emit: the outbox returned no id');
  return id;
}

/** What `applyEvent` did: ran the work, skipped a repeat, or skipped an event older than one applied. */
export type ConsumeOutcome = 'applied' | 'repeat' | 'stale';

export interface ConsumeOptions {
  /**
   * Skip an event whose aggregate version is below the newest this consumer applied for the same
   * aggregate (of the same source module and organization). Default true; equal versions apply.
   */
  dropStale?: boolean;
}

/**
 * Applies `event` once for `consumer` of `module`: in one transaction for the event's organization (or
 * a platform one for an event of no organization), records the event id in
 * `<module>.consumed_events` and the aggregate's version in `<module>.consumed_versions`, and runs
 * `work`, which enters its module with inModule as any service does. Resolves to `repeat`, without
 * running `work`, when the event was applied before, and to `stale` when this consumer already applied
 * a newer version of the aggregate (the event is then recorded as consumed and not applied).
 */
export async function applyEvent(
  db: Kysely<unknown> | Kysely<AllTables>,
  module: ModuleName,
  consumer: string,
  event: VoiceEvent,
  work: (tx: OrgTransaction | PlatformTransaction, event: VoiceEvent) => Promise<void>,
  options: ConsumeOptions = {},
): Promise<ConsumeOutcome> {
  const dropStale = options.dropStale ?? true;
  const body = async (tx: OrgTransaction | PlatformTransaction): Promise<ConsumeOutcome> => {
    const outcome = await inModulePlatform(tx, module, async (trx): Promise<ConsumeOutcome> => {
      const { rows } = await sql<{ n: number }>`
        insert into ${sql.table(`${module}.consumed_events`)} (consumer, event_id)
        values (${consumer}, ${event.id}::uuid)
        on conflict do nothing
        returning 1 as n`.execute(trx);
      if (rows.length !== 1) return 'repeat';
      if (!dropStale) return 'applied';
      // Takes the aggregate's row lock, so two events of one aggregate apply one after the other.
      const newer = await sql<{ n: number }>`
        insert into ${sql.table(`${module}.consumed_versions`)} as c
          (consumer, source_module, org_id, aggregate_type, aggregate_id, version)
        values (${consumer}, ${event.module}, ${event.orgId}, ${event.aggregateType}, ${event.aggregateId},
                ${event.aggregateVersion})
        on conflict on constraint consumed_versions_aggregate do update
          set version = excluded.version, updated_at = now()
          where c.version <= excluded.version
        returning 1 as n`.execute(trx);
      return newer.rows.length === 1 ? 'applied' : 'stale';
    });
    if (outcome === 'applied') await work(tx, event);
    return outcome;
  };
  return event.orgId === null ? withPlatform(db, body) : withOrg(db, event.orgId, body);
}

/**
 * `applyEvent`, resolving true when `work` ran and false when the event was a repeat or stale.
 */
export async function consumeEvent(
  db: Kysely<unknown> | Kysely<AllTables>,
  module: ModuleName,
  consumer: string,
  event: VoiceEvent,
  work: (tx: OrgTransaction | PlatformTransaction, event: VoiceEvent) => Promise<void>,
  options: ConsumeOptions = {},
): Promise<boolean> {
  return (await applyEvent(db, module, consumer, event, work, options)) === 'applied';
}

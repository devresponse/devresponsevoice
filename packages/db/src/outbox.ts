// Publishing and applying events between modules (db/README.md, "Events").
//
// A module publishes a change with `emit(tx, event)` inside `inModule`: the event goes into the
// module's own outbox in the same transaction as the change, so it exists exactly when the change
// does. The relay (packages/jobs) hands each event to the consumers that subscribe to its type, as a
// job. A consumer applies it with `consumeEvent`, which records the event's id in the consumer's
// module's `consumed_events` in the same transaction as the work, so an event delivered twice is
// applied once.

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
  /** The changed row's version (its `version` column), so a consumer can drop an older event. */
  aggregateVersion: number | string;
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
  const version = Number(event.aggregateVersion);
  if (!Number.isSafeInteger(version) || version < 1)
    throw new TypeError(`emit: bad aggregate version ${event.aggregateVersion}`);
  const { rows } = await sql<{ id: string }>`
    insert into ${sql.table(`${module}.outbox`)}
      (org_id, type, aggregate_type, aggregate_id, aggregate_version, occurred_at, payload)
    values (${orgId}, ${event.type}, ${event.aggregateType}, ${event.aggregateId}, ${version},
            ${event.occurredAt ?? new Date()}, ${JSON.stringify(event.payload)}::jsonb)
    returning id`.execute(transactionOf(tx));
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('emit: the outbox returned no id');
  return id;
}

/**
 * Applies `event` once for `consumer` of `module`: in one transaction for the event's organization (or
 * a platform one for an event of no organization), records the event id in
 * `<module>.consumed_events` and runs `work`, which enters its module with inModule as any service
 * does. Resolves false, without running `work`, when the event was applied before.
 */
export async function consumeEvent(
  db: Kysely<unknown> | Kysely<AllTables>,
  module: ModuleName,
  consumer: string,
  event: VoiceEvent,
  work: (tx: OrgTransaction | PlatformTransaction, event: VoiceEvent) => Promise<void>,
): Promise<boolean> {
  const body = async (tx: OrgTransaction | PlatformTransaction): Promise<boolean> => {
    const fresh = await inModulePlatform(tx, module, async (trx) => {
      const { rows } = await sql<{ n: number }>`
        insert into ${sql.table(`${module}.consumed_events`)} (consumer, event_id)
        values (${consumer}, ${event.id}::uuid)
        on conflict do nothing
        returning 1 as n`.execute(trx);
      return rows.length === 1;
    });
    if (!fresh) return false;
    await work(tx, event);
    return true;
  };
  return event.orgId === null ? withPlatform(db, body) : withOrg(db, event.orgId, body);
}

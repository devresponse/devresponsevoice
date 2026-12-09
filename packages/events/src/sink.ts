// emit(tx, event) (design 20.6; 10.9 "Source"; contracts `EventSink`, Q40): writes the event as an
// `events` row in the caller's own transaction, queues one webhook delivery with its own payload copy
// per endpoint that wants it (10.5), and sends one wake-up notification per transaction (10.9
// "Wake-up"). Everything rolls back with the change it reports.
//
// An organization's event is emitted in `withOrg`'s OrgTransaction and takes its organization from
// it; an operator event in `withPlatform`'s PlatformTransaction, with a null org_id (contracts Q31).

import {
  EVENT_CATALOG,
  EVENT_DELIVERY,
  type EventEnvelope,
  type EventId,
  type EventInput,
  type EventSink,
  type EventType,
  isEventType,
  type OrgTransaction,
  parseEventData,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { isOpenTransaction, orgDb, type PlatformTransaction, platformDb } from '@devresponse/voice-db';
import { sql, type Transaction } from 'kysely';
import type { EventsDatabase } from './tables.ts';

/** The channel of the wake-up notification (10.9 "Wake-up"). Its payload is empty: nobody depends on it. */
export const EVENTS_NOTIFY_CHANNEL = 'events';

/** The sink the composition root hands to domain services (OrgTransaction) and to F5's runner (PlatformTransaction). */
export type VoiceEventSink = EventSink<OrgTransaction> & EventSink<PlatformTransaction>;

export interface EventSinkOptions {
  /**
   * Sends the wake-up notification in `trx`. Default: `pg_notify('events', '')`. Tests wrap it to
   * count notifications; it runs at most once per transaction.
   */
  notify?: (trx: Transaction<EventsDatabase>) => Promise<void>;
}

async function pgNotify(trx: Transaction<EventsDatabase>): Promise<void> {
  await sql`select pg_notify(${EVENTS_NOTIFY_CHANNEL}, '')`.execute(trx);
}

/** Reads an event from a caller that may not be typed: JavaScript, a cast, JSON from a queue. */
function readInput(event: unknown): { type: EventType; data: unknown } {
  if (typeof event !== 'object' || event === null || !('type' in event) || !('data' in event)) {
    throw new TypeError('an event is { type, data } (20.1 row 6)');
  }
  const { type, data } = event;
  if (!isEventType(type)) throw new TypeError(`not an event in the catalog: ${String(type)} (20.1 row 6)`);
  return { type, data };
}

/** The organization a transaction handle runs as: a string for withOrg's, null for withPlatform's. */
function scopeOf(tx: unknown): { orgId: string | null } {
  if (!isOpenTransaction(tx)) {
    throw new TypeError('emit takes the open transaction withOrg or withPlatform gave (20.6)');
  }
  const orgId = (tx as { orgId?: unknown }).orgId;
  return { orgId: typeof orgId === 'string' && orgId !== '' ? orgId : null };
}

/** Whether an endpoint subscribed to `type`: an empty list means every webhook event. */
export function endpointWants(eventTypes: readonly string[], type: EventType): boolean {
  return EVENT_CATALOG[type].webhook && (eventTypes.length === 0 || eventTypes.includes(type));
}

export function createEventSink(options: EventSinkOptions = {}): VoiceEventSink {
  const notify = options.notify ?? pgNotify;
  /** Transactions that already sent their wake-up: one per transaction, not per event (10.9). */
  const notified = new WeakSet<object>();

  const emit = async (tx: OrgTransaction | PlatformTransaction, event: EventInput): Promise<EventId> => {
    const { orgId } = scopeOf(tx);
    const { type, data } = readInput(event);
    const parsed = parseEventData(type, data);
    const definition = EVENT_CATALOG[type];
    if (definition.audience === 'org' && orgId === null) {
      throw new TypeError(`${type} belongs to an organization: emit it in the organization's transaction (20.6)`);
    }
    if (definition.audience === 'operator' && orgId !== null) {
      throw new TypeError(`${type} is an operator event: emit it in withPlatform's transaction (20.6)`);
    }
    const trx =
      orgId === null
        ? platformDb<EventsDatabase>(tx as PlatformTransaction)
        : orgDb<EventsDatabase>(tx as OrgTransaction);

    const row = await trx
      .insertInto('events')
      .values({ org_id: orgId, type, payload: JSON.stringify(parsed) })
      .returning(['id', 'at'])
      .executeTakeFirstOrThrow();
    const id = String(row.id);

    if (definition.webhook) {
      const envelope = {
        id,
        type,
        timestamp: row.at.toISOString(),
        org_id: orgId,
        data: parsed,
      } as EventEnvelope;
      await queueDeliveries(trx, orgId, envelope);
    }

    if (!notified.has(tx)) {
      notified.add(tx);
      await notify(trx);
    }
    return id;
  };

  return { emit } as unknown as VoiceEventSink;
}

/**
 * One `webhook_deliveries` row per enabled endpoint of the event's scope that wants it, each with its
 * own copy of the envelope (10.5). In an organization's transaction, row-level security shows only its
 * endpoints; operator events go only to the operator's, whose org_id is null (contracts Q31).
 */
async function queueDeliveries(
  trx: Transaction<EventsDatabase>,
  orgId: string | null,
  envelope: EventEnvelope,
): Promise<void> {
  let query = trx.selectFrom('webhook_endpoints').select(['id', 'event_types']).where('enabled', '=', true);
  query = orgId === null ? query.where('org_id', 'is', null) : query.where('org_id', '=', orgId);
  // Key-share locks: a concurrent DELETE of an endpoint waits for this transaction, so the deliveries'
  // foreign keys can't fail and roll back the change that emitted.
  const endpoints = await query.forKeyShare().execute();
  const wanted = endpoints.filter((endpoint) => endpointWants(endpoint.event_types, envelope.type));
  if (wanted.length === 0) return;
  const retryUntil = sql<Date>`now() + make_interval(secs => ${EVENT_DELIVERY.WEBHOOK_RETRY_WINDOW_MS / 1000})`;
  await trx
    .insertInto('webhook_deliveries')
    .values(
      wanted.map((endpoint) => ({
        id: newId('webhookDelivery'),
        org_id: orgId,
        endpoint_id: endpoint.id,
        event_id: envelope.id,
        payload: JSON.stringify(envelope),
        status: 'pending' as const,
        next_attempt_at: sql<Date>`now()`,
        retry_until: retryUntil,
      })),
    )
    .execute();
}

/** The server's `events` service (api-kit `DomainServices`): organizations' events, in `withOrg`. */
export function createOrgEventSink(options: EventSinkOptions = {}): EventSink<OrgTransaction> {
  return createEventSink(options);
}

/** The server's `platformEvents` service: operator events, in `withPlatform`. */
export function createPlatformEventSink(options: EventSinkOptions = {}): EventSink<PlatformTransaction> {
  return createEventSink(options);
}

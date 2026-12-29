// The events the knowledge module consumes from other modules (packages/jobs relay; db/README.md,
// "Events"). Each handler runs as the knowledge module (inModule), in the event's organization's
// transaction, once per event.
//
// - The service catalogue is the appointments module's (`/v1/services`, appointments.services). Each
//   change of a service arrives as appointments.service.created.v1, .updated.v1 or .deleted.v1, with
//   the payload `{ service_id, service }`, `service` being the service as `GET /v1/services/{id}`
//   answers it (catalog ServiceSchema; absent or null on a deletion). Knowledge keeps a searchable copy:
//   a fact of kind `service` with the service's ID and the payload the facts have always had, its one
//   chunk rewritten and its embedding queued, so searchKnowledge, the FAQ and service passages and the
//   tools getServices and findService answer as before. A deletion deletes the fact, its chunk with it,
//   and queues its removal from the external indexes. Each service's newest version applied is kept
//   (knowledge.service_versions, after a deletion too): an older event, or one that arrives after the
//   deletion, changes nothing. An organization deleted takes no event, so a late one never brings back
//   facts its purge removed (review item 30).
// - calls.call.deleted.v1: the unanswered questions noted on the call go with it, as the old foreign
//   key to the call did (ON DELETE CASCADE).

import { jobServices, org } from '@devresponse/voice-api-kit';
import { moneyFromJson, type OrgTransaction } from '@devresponse/voice-contracts';
import type { VoiceEvent } from '@devresponse/voice-db';
import { type ConsumerContext, defineConsumer, type JobSender } from '@devresponse/voice-jobs';
import { sql } from 'kysely';
import type { z } from 'zod';
import { scoped } from './db.ts';
import { indexFact } from './fact-routes.ts';
import { checkedService, FactRefused, FactStore, type ServicePayload } from './facts.ts';
import { queueRemoval } from './outbox.ts';

export const SERVICE_EVENTS = [
  'appointments.service.created.v1',
  'appointments.service.updated.v1',
  'appointments.service.deleted.v1',
] as const;

type ServiceJson = z.infer<typeof org.ServiceSchema>;

/** The service's ID of an appointments.service.* event: the payload's, else the aggregate's. */
function serviceIdOf(event: VoiceEvent): string {
  const id = event.payload.service_id;
  return typeof id === 'string' && id !== '' ? id : event.aggregateId;
}

/** A service as `/v1/services/{id}` answers it, as the facts' service payload (src/facts.ts). */
export function servicePayloadOf(service: ServiceJson): ServicePayload {
  return checkedService({
    name: service.name,
    description: service.description,
    durationMinutes: service.duration_minutes,
    price: service.price === null ? null : moneyFromJson(service.price),
    priceNote: service.price_note,
    booking: service.booking,
  });
}

/**
 * Applies one appointments.service.* event to the organization's searchable copy, in `tx` (an
 * organization's transaction). A created or updated service whose JSON the catalog refuses, or that the
 * tools' check refuses, is logged and left as it was: a bad copy would make getServices answer
 * `unavailable`.
 */
export async function applyServiceEvent(
  tx: OrgTransaction,
  event: VoiceEvent,
  deps: { now: () => Date; send: JobSender; warn?: (message: string, fields: Record<string, unknown>) => void },
): Promise<'written' | 'deleted' | 'skipped'> {
  const serviceId = serviceIdOf(event);
  const store = new FactStore({ now: deps.now });
  return scoped(tx, async (db) => {
    const owner = await db.selectFrom('core.orgs').select('kit_status').where('id', '=', tx.orgId).executeTakeFirst();
    if (owner === undefined || owner.kit_status === 'deleted') return 'skipped';
    // The newest version wins, under the row's lock; an older or repeated one is skipped.
    const claimed = await db
      .insertInto('knowledge.service_versions')
      .values({ org_id: tx.orgId, service_id: serviceId, source_version: String(event.aggregateVersion) })
      .onConflict((conflict) =>
        conflict
          .columns(['org_id', 'service_id'])
          .doUpdateSet({ source_version: (eb) => eb.ref('excluded.source_version'), applied_at: sql`now()` })
          .where('knowledge.service_versions.source_version', '<', (eb) => eb.ref('excluded.source_version')),
      )
      .returning('service_id')
      .executeTakeFirst();
    if (claimed === undefined) {
      deps.warn?.('knowledge.service_event_stale', { event_id: event.id, service_id: serviceId });
      return 'skipped';
    }
    if (event.type === 'appointments.service.deleted.v1') {
      const gone = await store.remove(tx, 'service', serviceId);
      // Its chunk went with it (ON DELETE CASCADE); external indexes drop it through the index queue.
      if (gone) await queueRemoval(deps.send, tx, serviceId);
      return gone ? 'deleted' : 'skipped';
    }
    const parsed = org.ServiceSchema.safeParse(event.payload.service);
    if (!parsed.success || parsed.data.id !== serviceId) {
      deps.warn?.('knowledge.service_event_unreadable', { event_id: event.id, service_id: serviceId });
      return 'skipped';
    }
    let payload: ServicePayload;
    try {
      payload = servicePayloadOf(parsed.data);
    } catch (error) {
      if (!(error instanceof FactRefused)) throw error;
      deps.warn?.('knowledge.service_event_refused', { event_id: event.id, service_id: serviceId });
      return 'skipped';
    }
    const fact = await store.putService(tx, serviceId, payload, new Date(parsed.data.created_at));
    if (fact === null) {
      deps.warn?.('knowledge.service_id_taken', { event_id: event.id, service_id: serviceId });
      return 'skipped';
    }
    await indexFact(tx, fact, deps.now(), deps.send);
    return 'written';
  });
}

/** The call's ID of a calls.call.deleted.v1 event: the payload's, else the aggregate's. */
function callIdOf(event: VoiceEvent): string {
  const id = event.payload.call_id;
  return typeof id === 'string' && id !== '' ? id : event.aggregateId;
}

/** Deletes the unanswered questions noted on a deleted call. Answers how many. */
export async function applyCallDeleted(tx: OrgTransaction, event: VoiceEvent): Promise<number> {
  return scoped(tx, async (db) => {
    const deleted = await db
      .deleteFrom('knowledge.unanswered_questions')
      .where('source_module', '=', 'calls')
      .where('source_id', '=', callIdOf(event))
      .executeTakeFirst();
    return Number(deleted.numDeletedRows);
  });
}

function orgTransaction(context: ConsumerContext, event: VoiceEvent): OrgTransaction | null {
  // Every event here is an organization's; one without an organization has nothing to apply.
  return event.orgId === null ? null : (context.tx as OrgTransaction);
}

export const consumers = [
  defineConsumer({
    consumer: 'knowledge_services',
    module: 'knowledge',
    patterns: SERVICE_EVENTS,
    async handle(_trx, event, context) {
      const tx = orgTransaction(context, event);
      if (tx === null) return;
      await applyServiceEvent(tx, event, {
        now: jobServices(context.job).now,
        send: context.job.send,
        warn: (message, fields) => context.job.logger.warn(message, fields),
      });
    },
  }),
  defineConsumer({
    consumer: 'knowledge_calls',
    module: 'knowledge',
    patterns: ['calls.call.deleted.v1'],
    async handle(_trx, event, context) {
      const tx = orgTransaction(context, event);
      if (tx === null) return;
      await applyCallDeleted(tx, event);
    },
  }),
];

// CallHandoff (contracts src/domains/call-handoff.ts; 9.1 step 5, 4b; QUESTIONS.md Q258, Q260 there):
// how call setup and the dialer give a call to the runners, and how call setup passes on the call
// events an engine sends by webhook.
//
// A hand-over is the call's `call_state` row with no holder yet, written in the caller's transaction,
// plus a NOTIFY on HANDOFF_CHANNEL that wakes the runners once it commits. The sweeper on every
// runner copy takes any row without a live lease, so a lost NOTIFY only delays the pick-up by one
// sweep (QUESTIONS.md Q2). Webhook events go to `call_engine_events`, once per provider event ID
// within the call, and a NOTIFY on EVENTS_CHANNEL with the call's ID wakes the copy that holds it.

import {
  type CallHandoff,
  type CallId,
  DomainError,
  type OrgTransaction,
  type VoiceEvent,
  VoiceEventSchema,
} from '@devresponse/voice-contracts';
import { sql } from 'kysely';
import { runnerOrgDb } from './tables.ts';

/** NOTIFY channel: a call was handed over; the payload is empty (a hint only: 4.4). */
export const HANDOFF_CHANNEL = 'calls_runner_handoff';

/** NOTIFY channel: webhook events were delivered; the payload is the call's ID (a hint only). */
export const EVENTS_CHANNEL = 'calls_runner_events';

export class PostgresCallHandoff implements CallHandoff {
  async handOff(tx: OrgTransaction, callId: CallId): Promise<void> {
    const db = runnerOrgDb(tx);
    const call = await db.selectFrom('calls').select(['id', 'ended_at']).where('id', '=', callId).executeTakeFirst();
    if (call === undefined) throw new DomainError('not_found', 'No such call.');
    // A call that has ended has nothing left to follow; one already waiting or held keeps its row.
    if (call.ended_at !== null) return;
    const written = await db
      .insertInto('call_state')
      .values({ call_id: callId, org_id: tx.orgId })
      .onConflict((oc) => oc.column('call_id').doNothing())
      .returning('call_id')
      .executeTakeFirst();
    if (written !== undefined) await sql`select pg_notify(${HANDOFF_CHANNEL}, '')`.execute(db);
  }

  async deliverEvents(tx: OrgTransaction, callId: CallId, events: readonly VoiceEvent[]): Promise<void> {
    const db = runnerOrgDb(tx);
    const call = await db.selectFrom('calls').select('id').where('id', '=', callId).executeTakeFirst();
    if (call === undefined) throw new DomainError('not_found', 'No such call.');
    const seen = new Set<string>();
    const fresh: VoiceEvent[] = [];
    for (const event of events) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      fresh.push(VoiceEventSchema.parse(event));
    }
    if (fresh.length === 0) return;
    // One insert per event, in the order given, so `seq` keeps that order.
    let added = 0;
    for (const event of fresh) {
      const row = await db
        .insertInto('call_engine_events')
        .values({ org_id: tx.orgId, call_id: callId, event_id: event.id, event: JSON.stringify(event) })
        .onConflict((oc) => oc.columns(['call_id', 'event_id']).doNothing())
        .returning('event_id')
        .executeTakeFirst();
      if (row !== undefined) added++;
    }
    if (added > 0) await sql`select pg_notify(${EVENTS_CHANNEL}, ${callId})`.execute(db);
  }
}

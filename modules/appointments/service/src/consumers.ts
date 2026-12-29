// The calls module's events this module takes (db/README.md, "Events"; brief rule 3 (c)). Each
// handler runs as the appointments module (the relay's inModule), in the event's organization.
// - appointments_call_messages, calls.callback.requested.v1: a message taken on a call queues the
//   call's staff email (staff-emails.ts), as takeMessage did when both lived here. The job's own
//   singleton key keeps it to one per call.
// - appointments_call_deleted, calls.call.deleted.v1: a deleted call leaves nothing pointing at it.
//   Its appointments stay, with no call named (the old foreign key's ON DELETE SET NULL); the changes
//   it asked staff for and the tool changes it made go (ON DELETE CASCADE).

import type { CallId, OrgTransaction } from '@devresponse/voice-contracts';
import type { AllTables, VoiceEvent } from '@devresponse/voice-db';
import { defineConsumer } from '@devresponse/voice-jobs';
import type { Transaction } from 'kysely';
import { queueStaffEmail } from './staff-emails.ts';

/** The call an event of the calls module names: `call_id` in its payload, else the aggregate. */
function callOf(event: VoiceEvent, aggregate: string): CallId | null {
  const fromPayload = event.payload.call_id;
  if (typeof fromPayload === 'string' && fromPayload.length > 0) return fromPayload as CallId;
  return event.aggregateType === aggregate ? (event.aggregateId as CallId) : null;
}

export const callMessagesConsumer = defineConsumer({
  consumer: 'appointments_call_messages',
  module: 'appointments',
  patterns: ['calls.callback.requested.v1'],
  async handle(_trx, event, { tx, job }) {
    if (event.orgId === null) return;
    const callId = typeof event.payload.call_id === 'string' ? (event.payload.call_id as CallId) : null;
    // A message with no call (none is taken that way today) has no call email to queue.
    if (callId === null) return;
    await queueStaffEmail(job, tx as OrgTransaction, callId);
  },
});

/** Clears what a deleted call leaves in this module (consumer appointments_call_deleted). */
export async function forgetCall(trx: Transaction<AllTables>, orgId: string, callId: CallId): Promise<void> {
  await trx
    .updateTable('appointments.appointments')
    .set({ source_module: null, source_id: null })
    .where('org_id', '=', orgId)
    .where('source_module', '=', 'calls')
    .where('source_id', '=', callId)
    .execute();
  await trx
    .deleteFrom('appointments.change_requests')
    .where('org_id', '=', orgId)
    .where('source_module', '=', 'calls')
    .where('source_id', '=', callId)
    .execute();
  await trx
    .deleteFrom('appointments.tool_changes')
    .where('org_id', '=', orgId)
    .where('source_module', '=', 'calls')
    .where('source_id', '=', callId)
    .execute();
}

export const callDeletedConsumer = defineConsumer({
  consumer: 'appointments_call_deleted',
  module: 'appointments',
  patterns: ['calls.call.deleted.v1'],
  async handle(trx, event) {
    if (event.orgId === null) return;
    const callId = callOf(event, 'call');
    if (callId === null) return;
    await forgetCall(trx, event.orgId, callId);
  },
});

export const consumers = [callMessagesConsumer, callDeletedConsumer];

// The calls module's events this module takes (db/README.md, "Events"; brief rule 3 (c)). Each
// handler runs as the appointments module (the relay's inModule), in the event's organization.
// - appointments_call_messages, calls.callback.requested.v1: a message taken on a call queues the
//   call's staff email (staff-emails.ts), as takeMessage did when both lived here. The job's own
//   singleton key keeps it to one per call.
// - appointments_call_deleted, calls.call.deleted.v1: a deleted call leaves nothing pointing at it.
//   Its appointments stay, with no call named (the old foreign key's ON DELETE SET NULL); the changes
//   it asked staff for and the tool changes it made go (ON DELETE CASCADE).
// - appointments_contact_merged, core.contact.merged.v1: a merged contact's appointments move to the
//   contact it was merged into.

import type { CallId, OrgTransaction } from '@devresponse/voice-contracts';
import type { ModuleTransaction, VoiceEvent } from '@devresponse/voice-db';
import { defineConsumer } from '@devresponse/voice-jobs';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import { APPOINTMENT_COLUMNS, type AppointmentRow, emitAppointment } from './appointments.ts';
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

/**
 * Clears what a deleted call leaves in this module (consumer appointments_call_deleted). Each
 * appointment that loses its source gets appointments.appointment.updated.v1 (review item 28).
 */
export async function forgetCall(
  tx: OrgTransaction,
  trx: ModuleTransaction<'appointments'>,
  orgId: string,
  callId: CallId,
): Promise<void> {
  const changed = await trx
    .updateTable('appointments.appointments')
    .set({ source_module: null, source_id: null })
    .where('org_id', '=', orgId)
    .where('source_module', '=', 'calls')
    .where('source_id', '=', callId)
    .returning(APPOINTMENT_COLUMNS)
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
  for (const row of changed) await emitAppointment(tx, 'appointments.appointment.updated.v1', row as AppointmentRow);
}

export const callDeletedConsumer = defineConsumer({
  consumer: 'appointments_call_deleted',
  module: 'appointments',
  patterns: ['calls.call.deleted.v1'],
  async handle(trx, event, { tx }) {
    if (event.orgId === null) return;
    const callId = callOf(event, 'call');
    if (callId === null) return;
    await forgetCall(tx as OrgTransaction, trx, event.orgId, callId);
  },
});

const MergedPayload = z.object({ contact_id: z.string().min(1), merged_into_id: z.string().min(1).nullish() });

/**
 * The contact a merged one now is: its merged_into_id followed to a contact not merged itself
 * (core keeps chains one step long, but an event can arrive after a later merge). Null when gone.
 */
export async function survivorOf(trx: Transaction<AllTables>, id: string): Promise<string | null> {
  let current = id;
  for (let step = 0; step < 16; step += 1) {
    const row = await trx
      .selectFrom('core.contacts')
      .select('merged_into_id')
      .where('id', '=', current)
      .executeTakeFirst();
    if (row === undefined) return null;
    if (row.merged_into_id === null) return current;
    current = row.merged_into_id;
  }
  return null;
}

/**
 * appointments_contact_merged, core.contact.merged.v1: the merged contact's appointments move to the
 * contact it now is, each with appointments.appointment.updated.v1 (review item 27). Its foreign key
 * keeps core from deleting a contact that still has appointments, so a survivor that is gone leaves
 * them where they are.
 */
export const contactMergedConsumer = defineConsumer({
  consumer: 'appointments_contact_merged',
  module: 'appointments',
  patterns: ['core.contact.merged.v1'],
  async handle(trx, event, { tx }) {
    if (event.orgId === null) return;
    const payload = MergedPayload.parse(event.payload);
    const into = await survivorOf(trx, payload.merged_into_id ?? payload.contact_id);
    if (into === null || into === payload.contact_id) return;
    const moved = await trx
      .updateTable('appointments.appointments')
      .set({ contact_id: into })
      .where('org_id', '=', event.orgId)
      .where('contact_id', '=', payload.contact_id)
      .returning(APPOINTMENT_COLUMNS)
      .execute();
    for (const row of moved) {
      await emitAppointment(tx as OrgTransaction, 'appointments.appointment.updated.v1', row as AppointmentRow);
    }
  },
});

export const consumers = [callMessagesConsumer, callDeletedConsumer, contactMergedConsumer];

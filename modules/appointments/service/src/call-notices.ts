// The staff email after a call (staff-emails.ts) reads the call, counts the messages it left and
// records what it told staff. Those rows are the calls module's (`calls.calls`,
// `calls.callback_requests`, `calls.staff_notices`): each function here is one nested
// `inModule(tx, 'calls')` call (brief rule 3 (b)), and none touches an appointments table.

import type { CallId, OrgTransaction } from '@devresponse/voice-contracts';
import { inModule } from '@devresponse/voice-db';

/** When the call started and ended, read as the calls module; null when there is no such call. */
export async function callTimes(
  tx: OrgTransaction,
  callId: CallId,
): Promise<{ started_at: Date; ended_at: Date | null } | null> {
  const row = await inModule(tx, 'calls', (db) =>
    db
      .selectFrom('calls.calls')
      .select(['started_at', 'ended_at'])
      .where('org_id', '=', tx.orgId)
      .where('id', '=', callId)
      .executeTakeFirst(),
  );
  return row ?? null;
}

/** How many messages (and urgent ones) the call left, counted as the calls module. */
export async function callMessageCounts(
  tx: OrgTransaction,
  callId: CallId,
): Promise<{ total: number; urgent: number }> {
  const row = await inModule(tx, 'calls', (db) =>
    db
      .selectFrom('calls.callback_requests')
      .select((eb) => [
        eb.fn.countAll<string>().as('n'),
        eb.fn.count<string>('id').filterWhere('urgent', '=', true).as('urgent'),
      ])
      .where('org_id', '=', tx.orgId)
      .where('call_id', '=', callId)
      .executeTakeFirstOrThrow(),
  );
  return { total: Number(row.n), urgent: Number(row.urgent) };
}

/** What an earlier staff email for the call told, read as the calls module. */
export async function readStaffNotice(
  tx: OrgTransaction,
  callId: CallId,
): Promise<{ messages: number; bookings: number; changes: number } | undefined> {
  return inModule(tx, 'calls', (db) =>
    db
      .selectFrom('calls.staff_notices')
      .select(['messages', 'bookings', 'changes'])
      .where('org_id', '=', tx.orgId)
      .where('call_id', '=', callId)
      .executeTakeFirst(),
  );
}

/** Records what the staff email for the call told, written as the calls module. */
export async function writeStaffNotice(
  tx: OrgTransaction,
  callId: CallId,
  told: { messages: number; bookings: number; changes: number; outcome: string; sentAt: Date },
): Promise<void> {
  const values = {
    messages: told.messages,
    bookings: told.bookings,
    changes: told.changes,
    outcome: told.outcome,
    sent_at: told.sentAt,
  };
  await inModule(tx, 'calls', (db) =>
    db
      .insertInto('calls.staff_notices')
      .values({ org_id: tx.orgId, call_id: callId, ...values })
      .onConflict((oc) => oc.columns(['org_id', 'call_id']).doUpdateSet(values))
      .execute(),
  );
}

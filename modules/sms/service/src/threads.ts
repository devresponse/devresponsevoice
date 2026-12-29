// Threads: one per business number and other number (sms.threads). A thread names the contact core
// gives the other number (core.contact_identities, kind `phone`, followed to the contact it was merged
// into); texts only ever carry a number, so the phone is the one identity that links a thread. The
// link is set when the thread is made and kept right by core's contact events (contacts.ts).

import { newPrefixedId } from '@devresponse/voice-core';
import type { AnyTransaction } from '@devresponse/voice-db';
import { emitThread } from './events.ts';
import type { SmsTrx } from './scope.ts';

/** Merges followed at most: a longer chain is a loop or a bug, and the link stays where it got. */
const MERGE_HOPS = 10;

/** The prefix of a thread's ID. */
export const THREAD_ID_PREFIX = 'smt';
/** The prefix of a text's ID. */
export const MESSAGE_ID_PREFIX = 'sms';

/** The contact `id` was merged into, at the end of the chain; null when it no longer exists. */
export async function survivorOf(trx: SmsTrx, id: string): Promise<string | null> {
  let current = id;
  for (let hop = 0; hop < MERGE_HOPS; hop += 1) {
    const row = await trx
      .selectFrom('core.contacts')
      .select('merged_into_id')
      .where('id', '=', current)
      .executeTakeFirst();
    if (row === undefined) return null;
    if (row.merged_into_id === null) return current;
    current = row.merged_into_id;
  }
  return current;
}

/** The contact core gives a number now, or null. Inside the sms module, as the organization. */
export async function contactForPhone(trx: SmsTrx, e164: string): Promise<string | null> {
  const found = await trx
    .selectFrom('core.contact_identities')
    .select('contact_id')
    .where('kind', '=', 'phone')
    .where('value_norm', '=', e164)
    .orderBy('is_primary', 'desc')
    .executeTakeFirst();
  return found === undefined ? null : survivorOf(trx, found.contact_id);
}

export interface ThreadRow {
  id: string;
  org_id: string;
  phone_number_id: string;
  other_e164: string;
  contact_id: string | null;
  opted_out_at: Date | null;
}

/**
 * The thread between the organization's number and `other`, made when there is none, locked for this
 * transaction, with `last_message_at` moved to `at`. A contact the caller names is linked when the
 * thread has none; otherwise a new thread takes the contact core gives the number. A thread made or
 * newly linked is emitted as `sms.thread.updated.v1`.
 */
export async function touchThread(
  tx: AnyTransaction,
  trx: SmsTrx,
  input: { orgId: string; phoneNumberId: string; other: string; contactId?: string | null; at: Date },
): Promise<ThreadRow> {
  const columns = ['id', 'org_id', 'phone_number_id', 'other_e164', 'contact_id', 'opted_out_at'] as const;
  // A contact the caller names counts only while core has it (followed to where it was merged).
  const given = input.contactId ? await survivorOf(trx, input.contactId) : null;
  const existing = await trx
    .selectFrom('sms.threads')
    .select(columns)
    .where('org_id', '=', input.orgId)
    .where('phone_number_id', '=', input.phoneNumberId)
    .where('other_e164', '=', input.other)
    .forUpdate()
    .executeTakeFirst();
  if (existing !== undefined) {
    const link = existing.contact_id === null && given !== null ? given : existing.contact_id;
    const row = await trx
      .updateTable('sms.threads')
      .set({ last_message_at: input.at, contact_id: link })
      .where('id', '=', existing.id)
      .returning(columns)
      .executeTakeFirstOrThrow();
    if (link !== existing.contact_id) await emitThread(tx, trx, row.id);
    return row;
  }
  const contactId = given ?? (await contactForPhone(trx, input.other));
  const inserted = await trx
    .insertInto('sms.threads')
    .values({
      id: newPrefixedId(THREAD_ID_PREFIX),
      org_id: input.orgId,
      phone_number_id: input.phoneNumberId,
      other_e164: input.other,
      contact_id: contactId,
      last_message_at: input.at,
    })
    .onConflict((oc) => oc.columns(['org_id', 'phone_number_id', 'other_e164']).doNothing())
    .returning(columns)
    .executeTakeFirst();
  if (inserted === undefined) {
    // Made by another transaction since the read above: take that one.
    return touchThread(tx, trx, input);
  }
  await emitThread(tx, trx, inserted.id);
  return inserted;
}

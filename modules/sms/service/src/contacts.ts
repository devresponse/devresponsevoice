// Which contact a thread names, kept right by core's events (port brief rule 6; db/README.md "Events").
// A thread's other number is its one identity, so the link is the contact core gives that number now
// (threads.ts contactForPhone, phone first, followed through merges). Each event recomputes the link
// of every thread that names one of the event's contacts or has one of its numbers, from core as it is
// then, so events applied late or twice give the same result. A thread whose link changes is emitted
// as `sms.thread.updated.v1`, which the inbox follows.

import type { AnyTransaction } from '@devresponse/voice-db';
import { emitThread } from './events.ts';
import type { SmsTrx } from './scope.ts';
import { contactForPhone } from './threads.ts';

/** What core's contact events carry (core.contact.created.v1, .updated.v1, .merged.v1, .deleted.v1). */
export interface ContactEventPayload {
  contact_id: string;
  identities: Array<{ kind: string; value_norm: string }>;
  merged_into_id: string | null;
}

/** Reads a contact event's payload, or throws: a payload that isn't one is core's bug. */
export function contactPayload(payload: Record<string, unknown>): ContactEventPayload {
  const { contact_id, identities, merged_into_id } = payload;
  if (typeof contact_id !== 'string' || contact_id === '') throw new TypeError('a contact event has a contact_id');
  const list = Array.isArray(identities) ? identities : [];
  return {
    contact_id,
    identities: list.flatMap((one: unknown) => {
      const { kind, value_norm } = (one ?? {}) as Record<string, unknown>;
      return typeof kind === 'string' && typeof value_norm === 'string' ? [{ kind, value_norm }] : [];
    }),
    merged_into_id: typeof merged_into_id === 'string' ? merged_into_id : null,
  };
}

/**
 * Applies a contact event to the organization's threads. Answers how many links changed. For a deleted
 * contact, a thread its foreign key already unlinked (ON DELETE SET NULL) is emitted too, so the inbox
 * hears of it. Inside the sms module, in the event's organization's transaction.
 */
export async function relinkThreads(
  tx: AnyTransaction,
  trx: SmsTrx,
  event: ContactEventPayload,
  options: { deleted?: boolean } = {},
): Promise<number> {
  const contacts = [event.contact_id, ...(event.merged_into_id ? [event.merged_into_id] : [])];
  const phones = event.identities.filter((one) => one.kind === 'phone').map((one) => one.value_norm);
  const candidates = await trx
    .selectFrom('sms.threads')
    .select(['id', 'other_e164', 'contact_id'])
    .where((eb) =>
      eb.or([eb('contact_id', 'in', contacts), ...(phones.length === 0 ? [] : [eb('other_e164', 'in', phones)])]),
    )
    .orderBy('id')
    .forUpdate()
    .execute();
  let changed = 0;
  for (const row of candidates) {
    const contact = await contactForPhone(trx, row.other_e164);
    if (contact === row.contact_id) {
      if (options.deleted && contact === null) await emitThread(tx, trx, row.id);
      continue;
    }
    await trx.updateTable('sms.threads').set({ contact_id: contact }).where('id', '=', row.id).execute();
    await emitThread(tx, trx, row.id);
    changed += 1;
  }
  return changed;
}

// Contacts in the inbox (core.contact.created/updated/merged/deleted.v1, payload
// `{contact_id, identities: [{kind, value_norm}], merged_into_id?}`). A conversation is a contact's
// once core knows who its other party is. Each event recomputes, from core as it is now, the contact
// of every channel thread it may concern: the threads that name the contact (or the one it was merged
// into), and the threads that group by one of its identities (phone first). A thread whose contact
// changes takes its items along (inbox.link_contact): into the contact's open conversation, or the
// conversation itself becomes the contact's. So events applied late or twice give the same result.

import type { AnyTransaction } from '@devresponse/voice-db';
import { orgOf } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { contactOf, identitiesFrom, identityKey, identityOfKey, ranked, survivorOf } from './identity.ts';
import { linkThread } from './projection.ts';
import type { InboxTrx } from './scope.ts';

export const CONTACT_EVENTS = [
  'core.contact.created.v1',
  'core.contact.updated.v1',
  'core.contact.merged.v1',
  'core.contact.deleted.v1',
] as const;

export interface ContactPayload {
  contactId: string;
  keys: string[];
  mergedIntoId: string | null;
}

/** Reads a contact event's payload, or throws: a payload that isn't one is core's bug. */
export function contactPayload(payload: Record<string, unknown>): ContactPayload {
  const { contact_id, identities, merged_into_id } = payload;
  if (typeof contact_id !== 'string' || contact_id === '') throw new TypeError('a contact event has a contact_id');
  return {
    contactId: contact_id,
    keys: ranked(identitiesFrom(identities)).map(identityKey),
    mergedIntoId: typeof merged_into_id === 'string' && merged_into_id !== '' ? merged_into_id : null,
  };
}

/** The contact a thread belongs to now: its own, followed through merges, else its identity's. */
async function currentContact(
  trx: InboxTrx,
  thread: { contact_id: string | null; identity_key: string | null },
): Promise<string | null> {
  if (thread.contact_id !== null) {
    const survivor = await survivorOf(trx, thread.contact_id);
    if (survivor !== null) return survivor;
  }
  const identity = identityOfKey(thread.identity_key);
  return identity === null ? null : contactOf(trx, [identity]);
}

/** Applies one contact event. Answers how many threads changed contact. */
export async function applyContactEvent(tx: AnyTransaction, trx: InboxTrx, payload: ContactPayload): Promise<number> {
  const org = orgOf(tx);
  if (org === null) return 0;
  const contacts = [payload.contactId, ...(payload.mergedIntoId === null ? [] : [payload.mergedIntoId])];
  const threads = await trx
    .selectFrom('inbox.source_threads')
    .select(['source_module', 'source_thread_id', 'contact_id', 'identity_key'])
    .where('org_id', '=', org)
    .where((eb) =>
      eb.or([
        eb('contact_id', 'in', contacts),
        ...(payload.keys.length === 0 ? [] : [eb('identity_key', 'in', payload.keys)]),
      ]),
    )
    .orderBy('source_module')
    .orderBy('source_thread_id')
    .execute();
  let changed = 0;
  for (const thread of threads) {
    const contact = await currentContact(trx, thread);
    if (contact === thread.contact_id) continue;
    await linkThread(trx, org, thread.source_module, thread.source_thread_id, contact);
    changed += 1;
  }

  // Conversations that name the contact with no thread left (only notes): they follow the contact too.
  const survivor = payload.mergedIntoId === null ? null : await survivorOf(trx, payload.mergedIntoId);
  const orphans = await trx
    .selectFrom('inbox.conversations')
    .select(['id', 'status'])
    .where('org_id', '=', org)
    .where('contact_id', '=', payload.contactId)
    .execute();
  for (const orphan of orphans) {
    const gone = (await survivorOf(trx, payload.contactId)) !== payload.contactId;
    if (!gone) continue;
    const active = orphan.status === 'open' || orphan.status === 'snoozed';
    const target =
      survivor === null || !active
        ? undefined
        : await trx
            .selectFrom('inbox.conversations')
            .select('id')
            .where('org_id', '=', org)
            .where('contact_id', '=', survivor)
            .where('status', 'in', ['open', 'snoozed'])
            .executeTakeFirst();
    if (target !== undefined) {
      await sql`select inbox.merge_conversation(${org}, ${orphan.id}, ${target.id})`.execute(trx);
    } else {
      await trx
        .updateTable('inbox.conversations')
        .set({ contact_id: survivor })
        .where('org_id', '=', org)
        .where('id', '=', orphan.id)
        .execute();
    }
  }
  return changed;
}

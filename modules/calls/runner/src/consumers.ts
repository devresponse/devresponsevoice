// The calls module's consumers of other modules' events (packages/jobs relay; db/README.md, "Events").
//
// Contact links (replaces the old database trigger voice_link_contact_calls, which can't reach from
// core into calls): a call names the contact its other party's number belongs to. Call setup sets
// calls.calls.contact_id when it writes an inbound call; an outbound call takes its task's contact when
// written (calls baseline trigger outbound_call_contact); these events keep it right afterwards.
// - core.contact.created.v1 / core.contact.updated.v1: the contact's phone identities take the calls
//   that have no contact yet from those numbers (inbound: the caller's; outbound: the callee's). A call
//   that has a contact keeps it when that contact's number changes: the call was still theirs.
// - core.contact.merged.v1: everything of this module the merged contact has moves to the contact it
//   now is (merged_into_id followed to the end of its chain, since a later merge can come first): its
//   calls, voicemails, callback requests, call tasks, texted verification codes (so the rate limit
//   still counts them), the verifications on calls, and its PIN when the survivor has none (the
//   survivor's own PIN wins otherwise). The survivor then also takes the unlinked calls of its numbers.
//   When the survivor is gone, the calls lose their link as on a deletion.
// - core.contact.deleted.v1: the contact's calls keep everything else, without the link.
//
// The payload is `{contact_id, identities: [{kind, value_norm}], merged_into_id?}`. Only identities
// core still has for that contact (read in the same transaction) are used, and a contact that is gone
// or merged away takes no calls, so an event applied late never links a call to a contact that no
// longer has its number. It runs as the calls module in the event's organization: row-level security
// keeps it to that organization's calls.

import type { ModuleTransaction, VoiceEvent } from '@devresponse/voice-db';
import { defineConsumer } from '@devresponse/voice-jobs';
import { sql } from 'kysely';
import { z } from 'zod';

/** The other party's number of a call, as the index calls_org_unlinked_number has it. */
const OTHER_PARTY = sql<string>`(case direction when 'inbound' then from_number else to_number end)`;

const ContactEventPayload = z.object({
  contact_id: z.string().min(1),
  identities: z.array(z.object({ kind: z.string(), value_norm: z.string() })).default([]),
  merged_into_id: z.string().min(1).nullish(),
});

/** The contact's phone numbers among `claimed` that core still gives it, or none when it is gone or merged away. */
async function currentPhones(
  trx: ModuleTransaction<'calls'>,
  contactId: string,
  claimed: readonly string[],
): Promise<string[]> {
  const contact = await trx
    .selectFrom('core.contacts')
    .select(['id', 'merged_into_id'])
    .where('id', '=', contactId)
    .executeTakeFirst();
  if (contact === undefined || contact.merged_into_id !== null) return [];
  let query = trx
    .selectFrom('core.contact_identities')
    .select('value_norm')
    .where('contact_id', '=', contactId)
    .where('kind', '=', 'phone');
  if (claimed.length > 0) query = query.where('value_norm', 'in', [...claimed]);
  const rows = await query.execute();
  return rows.map((row) => row.value_norm);
}

/** Links the calls from `phones` that have no contact to `contactId`. Resolves to the number linked. */
async function linkUnlinked(
  trx: ModuleTransaction<'calls'>,
  contactId: string,
  phones: readonly string[],
): Promise<number> {
  if (phones.length === 0) return 0;
  const result = await trx
    .updateTable('calls.calls')
    .set({ contact_id: contactId })
    .where('contact_id', 'is', null)
    .where(OTHER_PARTY, 'in', [...phones])
    .executeTakeFirst();
  return Number(result.numUpdatedRows);
}

/**
 * The contact `id` now is: its merged_into_id followed until a contact not merged itself. Null when a
 * contact on the way is gone (or the chain doesn't end, which core's merges never leave).
 */
export async function survivorOf(trx: ModuleTransaction<'calls'>, id: string): Promise<string | null> {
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

/** Moves what this module keeps for contact `from` to contact `to` (a merge; see the header). */
async function moveContact(trx: ModuleTransaction<'calls'>, from: string, to: string): Promise<void> {
  for (const table of [
    'calls.calls',
    'calls.voicemails',
    'calls.callback_requests',
    'calls.tasks',
    'calls.verification_codes',
  ] as const) {
    await trx.updateTable(table).set({ contact_id: to }).where('contact_id', '=', from).execute();
  }
  await trx
    .updateTable('calls.verifications')
    .set({ pending_contact_id: to })
    .where('pending_contact_id', '=', from)
    .execute();
  // A call where both were verified the same way keeps the survivor's row.
  await trx
    .updateTable('calls.verified_contacts as v')
    .set({ contact_id: to })
    .where('v.contact_id', '=', from)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('calls.verified_contacts as w')
            .select('w.call_id')
            .whereRef('w.org_id', '=', 'v.org_id')
            .whereRef('w.call_id', '=', 'v.call_id')
            .whereRef('w.method', '=', 'v.method')
            .where('w.contact_id', '=', to),
        ),
      ),
    )
    .execute();
  await trx.deleteFrom('calls.verified_contacts').where('contact_id', '=', from).execute();
  const survivorPin = await trx
    .selectFrom('calls.contact_pins')
    .select('contact_id')
    .where('contact_id', '=', to)
    .executeTakeFirst();
  if (survivorPin === undefined) {
    await trx.updateTable('calls.contact_pins').set({ contact_id: to }).where('contact_id', '=', from).execute();
  } else {
    await trx.deleteFrom('calls.contact_pins').where('contact_id', '=', from).execute();
  }
}

/** Applies one core.contact.*.v1 event to calls.calls.contact_id. */
export async function applyContactEvent(trx: ModuleTransaction<'calls'>, event: VoiceEvent): Promise<void> {
  const payload = ContactEventPayload.parse(event.payload);
  const contactId = payload.contact_id;
  const claimed = payload.identities.filter((identity) => identity.kind === 'phone').map((i) => i.value_norm);
  switch (event.type) {
    case 'core.contact.created.v1':
    case 'core.contact.updated.v1': {
      // Only the numbers the event names: one added since comes with an updated event of its own.
      if (claimed.length === 0) return;
      await linkUnlinked(trx, contactId, await currentPhones(trx, contactId, claimed));
      return;
    }
    case 'core.contact.merged.v1': {
      const into = await survivorOf(trx, payload.merged_into_id ?? contactId);
      if (into === contactId) return;
      if (into === null) {
        await trx.updateTable('calls.calls').set({ contact_id: null }).where('contact_id', '=', contactId).execute();
        return;
      }
      await moveContact(trx, contactId, into);
      // The merged contact's numbers now belong to the survivor: it takes their unlinked calls too.
      await linkUnlinked(trx, into, await currentPhones(trx, into, []));
      return;
    }
    case 'core.contact.deleted.v1':
      await trx.updateTable('calls.calls').set({ contact_id: null }).where('contact_id', '=', contactId).execute();
      return;
  }
}

export const contactLinks = defineConsumer({
  consumer: 'calls_contact_links',
  module: 'calls',
  patterns: ['core.contact.created.v1', 'core.contact.updated.v1', 'core.contact.merged.v1', 'core.contact.deleted.v1'],
  handle: (trx, event) => applyContactEvent(trx, event),
});

export const consumers = [contactLinks];

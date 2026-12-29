// Which contact a conversation names (Yuri, 28 December 2026, for the unified inbox). The visitor typed
// the number and the address, and nobody checked them: the link says whom the conversation looks like,
// never that the visitor proved who they are, so nothing ever shows a visitor a contact's data
// because of it.
//
// The contact is the one core.contact_identities gives the visitor's number, else their address, else
// their account in the messaging app, followed to the contact it was merged into. A conversation takes
// it when it starts and when the visitor gives their details; a contact created, changed, merged or
// deleted later reaches the conversations through core's events (consumers.ts), which recompute the
// link from core as it is then, so events applied late or twice give the same result.

import type { AnyTransaction } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { CHAT_EVENTS, emailNorm, emitConversation, identitiesOf, type VisitorFields } from './events.ts';
import { type ChatTrx, scoped } from './scope.ts';

/** Merges followed at most: a longer chain is a loop or a bug, and the link stays where it got. */
const MERGE_HOPS = 10;

/** The contact `id` was merged into, at the end of the chain; null when it no longer exists. */
async function survivorOf(trx: ChatTrx, id: string): Promise<string | null> {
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

/** The contact a visitor's details belong to now, or null. Inside the chat module, as the organization. */
export async function contactFor(trx: ChatTrx, visitor: VisitorFields): Promise<string | null> {
  for (const identity of identitiesOf(visitor)) {
    const found = await trx
      .selectFrom('core.contact_identities')
      .select('contact_id')
      .where('kind', '=', identity.kind)
      .where('value_norm', '=', identity.value_norm)
      .executeTakeFirst();
    if (found === undefined) continue;
    const contact = await survivorOf(trx, found.contact_id);
    if (contact !== null) return contact;
  }
  return null;
}

/** What core's contact events carry (core.contact.created.v1, .updated.v1, .merged.v1, .deleted.v1). */
export interface ContactEventPayload {
  contact_id: string;
  identities: Array<{ kind: string; value_norm: string }>;
  merged_into_id?: string | null;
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
 * Applies a contact event to the organization's conversations: every conversation that names one of
 * the contacts, or whose visitor has one of the identities, gets the contact core gives it now. Each
 * conversation whose link changes is emitted as `chat.conversation.updated.v1`; for a deleted contact,
 * also each one its foreign key unlinked (ON DELETE SET NULL) before the event came. Answers how many
 * this changed. Inside the chat module, in the event's organization's transaction.
 */
export function relinkConversations(
  tx: AnyTransaction,
  event: ContactEventPayload,
  options: { deleted?: boolean } = {},
): Promise<number> {
  return scoped(tx, (trx) => relinkConversationsIn(tx, trx, event, options));
}

async function relinkConversationsIn(
  tx: AnyTransaction,
  trx: ChatTrx,
  event: ContactEventPayload,
  options: { deleted?: boolean },
): Promise<number> {
  const contacts = [event.contact_id, ...(event.merged_into_id ? [event.merged_into_id] : [])];
  const phones = event.identities.filter((one) => one.kind === 'phone').map((one) => one.value_norm);
  const emails = event.identities.flatMap((one) =>
    one.kind === 'email' ? [emailNorm(one.value_norm) ?? one.value_norm] : [],
  );
  const apps = event.identities.filter((one) => one.kind === 'telegram' || one.kind === 'whatsapp');
  const visitors = event.identities.filter((one) => one.kind === 'chat_visitor').map((one) => one.value_norm);
  const candidates = await trx
    .selectFrom('chat.conversations')
    .select(['id', 'channel', 'channel_conversation', 'visitor_phone', 'visitor_email', 'contact_id'])
    .where((eb) =>
      eb.or([
        eb('contact_id', 'in', contacts),
        ...(phones.length === 0 ? [] : [eb('visitor_phone', 'in', phones)]),
        ...(emails.length === 0 ? [] : [eb(sql`lower(btrim(visitor_email))`, 'in', emails)]),
        ...(visitors.length === 0 ? [] : [eb.and([eb('channel', '=', 'web'), eb('id', 'in', visitors)])]),
        // The column allows whatsapp too, which no adapter connects yet (contracts ChatChannelKind).
        ...apps.map((one) =>
          eb.and([eb('channel', '=', one.kind as 'telegram'), eb('channel_conversation', '=', one.value_norm)]),
        ),
      ]),
    )
    .orderBy('id')
    .forUpdate()
    .execute();
  let changed = 0;
  for (const row of candidates) {
    const contact = await contactFor(trx, row);
    if (contact === row.contact_id) {
      // A deleted contact's foreign key already unlinked its conversations, without an event.
      if (options.deleted && contact === null) await emitConversation(tx, trx, CHAT_EVENTS.conversationUpdated, row.id);
      continue;
    }
    await trx.updateTable('chat.conversations').set({ contact_id: contact }).where('id', '=', row.id).execute();
    await emitConversation(tx, trx, CHAT_EVENTS.conversationUpdated, row.id);
    changed += 1;
  }
  return changed;
}

/**
 * Recomputes one conversation's link from core as it is now, after the conversation's own change
 * committed (consumer chat_conversation_links, on chat.conversation.started.v1 and .updated.v1).
 *
 * A conversation's transaction reads core.contact_identities while it writes the visitor's details.
 * A contact core adds meanwhile commits first, and core's event can be applied before the
 * conversation commits; that run can't see the conversation, and the conversation saw no contact,
 * so neither links them (review item 26). The conversation's own event is applied after it
 * committed: if core's change committed before this run reads core, this run links it; if after, core's
 * event is applied later still and finds the conversation. Emits chat.conversation.updated.v1 when the
 * link changes, whose second run then changes nothing. Answers whether it changed.
 */
export function relinkConversation(tx: AnyTransaction, id: string): Promise<boolean> {
  return scoped(tx, async (trx) => {
    const row = await trx
      .selectFrom('chat.conversations')
      .select(['id', 'channel', 'channel_conversation', 'visitor_phone', 'visitor_email', 'contact_id'])
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) return false;
    const contact = await contactFor(trx, row);
    if (contact === row.contact_id) return false;
    await trx.updateTable('chat.conversations').set({ contact_id: contact }).where('id', '=', id).execute();
    await emitConversation(tx, trx, CHAT_EVENTS.conversationUpdated, id);
    return true;
  });
}

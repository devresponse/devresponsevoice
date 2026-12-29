// Applying the channels' records to the inbox (db/README.md, "The inbox"; inbox baseline functions).
// Every consumer turns its event into an ItemInput, a thread contact change or a deletion, and calls
// one of these inside the inbox module, in the transaction that records the event in
// inbox.consumed_events. They are safe to repeat and to reorder:
//   * an item is keyed by (org, source module, source ID, occurred_at), and changes only for a newer
//     source version (inbox.upsert_item);
//   * a conversation's summary is recomputed from its items;
//   * an item that exists stays in its conversation; a new incoming item on a conversation marked done
//     (or trash) starts a new one; a spam conversation keeps what comes after; a new message wakes a
//     snoozed conversation.

import type { AnyTransaction } from '@devresponse/voice-db';
import { inModulePlatform, orgOf } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { emitConversationUpdated } from './events.ts';
import { type Identity, identityKey, ranked, resolveContact } from './identity.ts';
import { type InboxTrx, inboxId } from './scope.ts';

export type InboxChannel =
  | 'call'
  | 'voicemail'
  | 'chat'
  | 'telegram'
  | 'whatsapp'
  | 'sms'
  | 'email'
  | 'note'
  | 'system';
export type ItemKind = 'incoming' | 'outgoing' | 'note' | 'activity';
export type AuthorKind = 'contact' | 'agent' | 'staff' | 'system';
export type Delivery = 'pending' | 'sent' | 'delivered' | 'failed';
export type SourceModule = 'calls' | 'chat' | 'sms' | 'email';

/** First characters an item keeps of a text. */
export const PREVIEW_CHARS = 280;

/** The first 280 characters, whole code points; null for nothing. */
export function previewOf(text: string | null | undefined): string | null {
  if (text == null) return null;
  const trimmed = text.trim();
  if (trimmed === '') return null;
  const points = Array.from(trimmed);
  return points.length <= PREVIEW_CHARS ? trimmed : points.slice(0, PREVIEW_CHARS).join('');
}

/** One source record, as a channel's event gives it. */
export interface ItemInput {
  sourceModule: SourceModule;
  sourceId: string;
  /** The channel's thread: a chat conversation, an SMS or email thread, a call. */
  sourceThreadId: string;
  /** The record's own version after the change the event reports. */
  sourceVersion: number;
  /** The record's creation time. Null when the event doesn't say: the stored item's, else `fallbackAt`. */
  occurredAt: Date | null;
  channel: InboxChannel;
  kind: ItemKind;
  authorKind: AuthorKind;
  authorId?: string | null;
  authorName?: string | null;
  subject?: string | null;
  preview?: string | null;
  searchText?: string | null;
  bodyRef?: string | null;
  attachments?: unknown[];
  delivery?: Delivery | null;
  needsAction?: boolean;
  /** The contact the channel names; null when it names none. */
  contactId: string | null;
  /**
   * Whether `contactId` is the channel's word on the thread's contact. False for an event that never
   * carries one (a hand-off written by calls/messages), so its null doesn't unlink the thread.
   */
  contactKnown: boolean;
  /** How the other party is reached, any order. */
  identities: readonly Identity[];
}

export type ApplyOutcome = 'applied' | 'stale';

interface ExistingItem {
  conversation_id: string;
  occurred_at: Date;
  source_version: string;
}

function orgId(tx: AnyTransaction): string {
  const org = orgOf(tx);
  if (org === null) throw new Error('the inbox applies an organization’s records in its transaction');
  return org;
}

async function existingItem(
  trx: InboxTrx,
  org: string,
  module: string,
  sourceId: string,
): Promise<ExistingItem | null> {
  const row = await trx
    .selectFrom('inbox.items')
    .select(['conversation_id', 'occurred_at', 'source_version'])
    .where('org_id', '=', org)
    .where('source_module', '=', module)
    .where('source_id', '=', sourceId)
    .orderBy('occurred_at')
    .executeTakeFirst();
  return row ?? null;
}

interface ThreadRow {
  conversation_id: string;
  contact_id: string | null;
  status: string;
}

async function threadOf(trx: InboxTrx, org: string, module: string, threadId: string): Promise<ThreadRow | null> {
  const row = await trx
    .selectFrom('inbox.source_threads as st')
    .innerJoin('inbox.conversations as c', (join) =>
      join.onRef('c.org_id', '=', 'st.org_id').onRef('c.id', '=', 'st.conversation_id'),
    )
    .select(['st.conversation_id', 'st.contact_id', 'c.status'])
    .where('st.org_id', '=', org)
    .where('st.source_module', '=', module)
    .where('st.source_thread_id', '=', threadId)
    .executeTakeFirst();
  return row ?? null;
}

/** The key items group by before a contact is known: the best identity, else the thread itself. */
export function keyFor(module: string, threadId: string, identities: readonly Identity[]): string {
  const best = ranked(identities)[0];
  return best === undefined ? `${module === 'calls' ? 'call' : module}:${threadId}` : identityKey(best);
}

/** Links the thread to `contact` (null: none) when its stored contact differs. Returns its conversation. */
export async function linkThread(
  trx: InboxTrx,
  org: string,
  module: string,
  threadId: string,
  contact: string | null,
): Promise<string | null> {
  const thread = await threadOf(trx, org, module, threadId);
  if (thread === null) return null;
  if (thread.contact_id === contact) return thread.conversation_id;
  const { rows } = await sql<{ id: string | null }>`
    select inbox.link_contact(${org}, ${module}, ${threadId}, ${contact}, ${inboxId('conversation')}) as id`.execute(
    trx,
  );
  return rows[0]?.id ?? null;
}

/** Applies one source record. `fallbackAt` is the event's time, for a record whose event names none. */
export async function applyItem(
  tx: AnyTransaction,
  trx: InboxTrx,
  input: ItemInput,
  fallbackAt: Date,
): Promise<ApplyOutcome> {
  const org = orgId(tx);
  const existing = await existingItem(trx, org, input.sourceModule, input.sourceId);
  if (existing !== null && Number(existing.source_version) >= input.sourceVersion) return 'stale';
  const occurredAt = existing?.occurred_at ?? input.occurredAt ?? fallbackAt;

  const contact = await resolveContact(trx, input.contactId, input.identities);
  // The thread's contact as the channel says it now; a null is the channel's word only when it gives one.
  if (input.contactKnown || contact !== null) {
    await linkThread(trx, org, input.sourceModule, input.sourceThreadId, contact);
  }

  // Linking may have moved the thread's items: read the item's conversation again.
  const current = existing === null ? null : await existingItem(trx, org, input.sourceModule, input.sourceId);
  let conversationId: string;
  if (current !== null) {
    // An item stays where it is: a delivery update of an old message doesn't start a conversation.
    conversationId = current.conversation_id;
  } else {
    const thread = await threadOf(trx, org, input.sourceModule, input.sourceThreadId);
    const keep =
      thread !== null &&
      (thread.status === 'open' ||
        thread.status === 'snoozed' ||
        thread.status === 'spam' ||
        input.kind !== 'incoming');
    if (thread !== null && keep) {
      conversationId = thread.conversation_id;
    } else {
      const { rows } = await sql<{ id: string }>`
        select inbox.resolve_conversation(
          ${org}, ${input.sourceModule}, ${input.sourceThreadId}, ${contact},
          ${keyFor(input.sourceModule, input.sourceThreadId, input.identities)}, ${inboxId('conversation')}
        ) as id`.execute(trx);
      const id = rows[0]?.id;
      if (id === undefined) throw new Error('inbox.resolve_conversation returned nothing');
      conversationId = id;
    }
  }

  const attachments = JSON.stringify(input.attachments ?? []);
  const { rows } = await sql<{ applied: boolean }>`
    select inbox.upsert_item(
      p_id => ${inboxId('item', occurredAt.getTime())},
      p_org_id => ${org},
      p_conversation_id => ${conversationId},
      p_occurred_at => ${occurredAt},
      p_channel => ${input.channel},
      p_kind => ${input.kind},
      p_source_module => ${input.sourceModule},
      p_source_id => ${input.sourceId},
      p_source_thread_id => ${input.sourceThreadId},
      p_source_version => ${input.sourceVersion},
      p_author_kind => ${input.authorKind},
      p_author_id => ${input.authorId ?? null},
      p_author_name => ${input.authorName ?? null},
      p_subject => ${input.subject ?? null},
      p_preview => ${previewOf(input.preview)},
      p_search_text => ${input.searchText ?? null},
      p_body_ref => ${input.bodyRef ?? null},
      p_attachments => ${attachments}::jsonb,
      p_delivery => ${input.delivery ?? null},
      p_needs_action => ${input.needsAction ?? false}
    ) as applied`.execute(trx);
  const applied = rows[0]?.applied === true;
  if (!applied) return 'stale';

  if (existing === null && input.kind === 'incoming') await wake(tx, trx, org, conversationId, fallbackAt);
  return 'applied';
}

/** A new message wakes a snoozed conversation (as a mail client does). */
async function wake(tx: AnyTransaction, trx: InboxTrx, org: string, conversationId: string, at: Date): Promise<void> {
  const row = await trx
    .updateTable('inbox.conversations')
    .set({ status: 'open', snoozed_until: null, status_changed_at: sql<Date>`now()` })
    .where('org_id', '=', org)
    .where('id', '=', conversationId)
    .where('status', '=', 'snoozed')
    .returningAll()
    .executeTakeFirst();
  if (row !== undefined) await emitConversationUpdated(tx, row, { by: null, fields: ['status'], at });
}

/** Removes a deleted source record's item. Answers how many items went (0 or 1). */
export async function removeItem(tx: AnyTransaction, trx: InboxTrx, module: string, sourceId: string): Promise<number> {
  const { rows } = await sql<{ removed: number }>`
    select inbox.delete_item(${orgId(tx)}, ${module}, ${sourceId}) as removed`.execute(trx);
  return Number(rows[0]?.removed ?? 0);
}

/** Removes every item of a deleted channel thread. */
export async function removeThread(
  tx: AnyTransaction,
  trx: InboxTrx,
  module: string,
  threadId: string,
): Promise<number> {
  const { rows } = await sql<{ removed: number }>`
    select inbox.delete_thread(${orgId(tx)}, ${module}, ${threadId}) as removed`.execute(trx);
  return Number(rows[0]?.removed ?? 0);
}

/**
 * A thread's contact as its channel says it now (a chat conversation updated, an SMS or email thread
 * updated): the thread's items follow it. Nothing for a thread the inbox has no item of yet.
 */
export async function relinkThread(
  tx: AnyTransaction,
  trx: InboxTrx,
  module: SourceModule,
  threadId: string,
  named: string | null,
  identities: readonly Identity[],
): Promise<string | null> {
  const contact = await resolveContact(trx, named, identities);
  return linkThread(trx, orgId(tx), module, threadId, contact);
}

/**
 * Counts the event in inbox.projection_state (applied, or skipped as older than what the inbox has),
 * as the platform: the row is the module's, not any organization's.
 */
export async function recordProjection(
  tx: AnyTransaction,
  event: { id: string; module: string; occurredAt: string },
  outcome: ApplyOutcome | 'ignored',
): Promise<void> {
  const applied = outcome === 'applied' ? 1 : 0;
  const skipped = outcome === 'applied' ? 0 : 1;
  await inModulePlatform(tx, 'inbox', async (trx) => {
    await sql`
      insert into inbox.projection_state (source_module, last_event_id, last_occurred_at, events_applied, events_skipped)
      values (${event.module}, ${event.id}::uuid, ${event.occurredAt}::timestamptz, ${applied}, ${skipped})
      on conflict (source_module) do update set
        last_event_id = excluded.last_event_id,
        last_occurred_at = greatest(inbox.projection_state.last_occurred_at, excluded.last_occurred_at),
        events_applied = inbox.projection_state.events_applied + excluded.events_applied,
        events_skipped = inbox.projection_state.events_skipped + excluded.events_skipped`.execute(trx);
  });
}

/**
 * Writes an item the inbox makes itself into a known conversation: a note, or an activity such as a
 * reply its channel could not send. Nothing when the conversation is gone. Answers the item's ID.
 */
export async function addOwnItem(
  tx: AnyTransaction,
  trx: InboxTrx,
  input: {
    conversationId: string;
    sourceModule: string;
    sourceId: string;
    channel: 'note' | 'system';
    kind: 'note' | 'activity';
    authorKind: AuthorKind;
    authorId: string | null;
    preview: string;
    searchText?: string | null;
    delivery?: Delivery | null;
    at: Date;
  },
): Promise<string | null> {
  const org = orgId(tx);
  const conversation = await trx
    .selectFrom('inbox.conversations')
    .select('id')
    .where('org_id', '=', org)
    .where('id', '=', input.conversationId)
    .executeTakeFirst();
  if (conversation === undefined) return null;
  const id = inboxId('item', input.at.getTime());
  await sql`
    select inbox.upsert_item(
      p_id => ${id},
      p_org_id => ${org},
      p_conversation_id => ${input.conversationId},
      p_occurred_at => ${input.at},
      p_channel => ${input.channel},
      p_kind => ${input.kind},
      p_source_module => ${input.sourceModule},
      p_source_id => ${input.sourceId},
      p_source_thread_id => ${input.conversationId},
      p_source_version => ${1},
      p_author_kind => ${input.authorKind},
      p_author_id => ${input.authorId},
      p_preview => ${previewOf(input.preview)},
      p_search_text => ${input.searchText ?? input.preview},
      p_delivery => ${input.delivery ?? null}
    )`.execute(trx);
  const row = await trx
    .selectFrom('inbox.items')
    .select('id')
    .where('org_id', '=', org)
    .where('source_module', '=', input.sourceModule)
    .where('source_id', '=', input.sourceId)
    .executeTakeFirst();
  return row?.id ?? null;
}

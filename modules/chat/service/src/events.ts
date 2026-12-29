// The chat module's internal events (db/migrations/20261229000300_chat_baseline.sql header; db/README.md,
// "Events"), written to chat.outbox in the same transaction as the change, for the inbox and any other
// module that follows chat. Each payload carries what an inbox item needs, so a consumer never has to
// read chat's tables: the organization, the conversation and its channel, the contact it is linked to,
// how the visitor is reached, and for a message its sender and the first 280 characters of its text.
//
// `occurred_at` is the record's own creation time, which never changes (the inbox keys its items by
// it); the event's `aggregate_version` and the payload's `version` are the row's `version` after the
// change, so a consumer can drop an event older than what it has.
//
// Hand-offs also go out as the public `message.created` through the event sink (team.ts). The sink
// writes that one to chat.outbox too, as `chat.message.created.v1` with aggregate_type `message`. So
// the events here about a conversation's messages are named `chat.chat_message.*.v1`, with
// aggregate_type `chat_message`, and the two never share a type.

import type { ChatConversationChannel } from '@devresponse/voice-contracts';
import { type AnyTransaction, emit } from '@devresponse/voice-db';
import type { ChatTrx } from './scope.ts';

export const CHAT_EVENTS = {
  conversationStarted: 'chat.conversation.started.v1',
  conversationUpdated: 'chat.conversation.updated.v1',
  conversationDeleted: 'chat.conversation.deleted.v1',
  messageCreated: 'chat.chat_message.created.v1',
  messageUpdated: 'chat.chat_message.updated.v1',
  handoffRequested: 'chat.handoff.requested.v1',
  handoffHandled: 'chat.handoff.handled.v1',
  handoffDeleted: 'chat.handoff.deleted.v1',
} as const;

/** How much of a text an event carries. */
export const PREVIEW_CHARS = 280;

/** The first 280 characters, whole code points. */
export function preview(text: string): string {
  const points = Array.from(text);
  return points.length <= PREVIEW_CHARS ? text : points.slice(0, PREVIEW_CHARS).join('');
}

/** A way the visitor is reached, as core.contact_identities names it (kind, value_norm). */
export interface VisitorIdentity {
  kind: 'phone' | 'email' | 'telegram' | 'whatsapp' | 'chat_visitor';
  value_norm: string;
}

/** What identifies a conversation's visitor. */
export interface VisitorFields {
  id: string;
  channel: string;
  channel_conversation: string | null;
  visitor_phone: string | null;
  visitor_email: string | null;
}

/** A visitor's email as core normalizes it; null for none. */
export function emailNorm(email: string | null): string | null {
  const norm = email?.trim().toLowerCase() ?? '';
  return norm === '' ? null : norm;
}

/**
 * How the visitor is reached, best first: the number they gave (E.164), the address they gave, their
 * account in the messaging app, and on the website the conversation itself (`chat_visitor`, the
 * conversation's ID, the inbox's `chat:<id>` key). The visitor typed the number and the address, and
 * nobody checked them.
 */
export function identitiesOf(row: VisitorFields): VisitorIdentity[] {
  const out: VisitorIdentity[] = [];
  if (row.visitor_phone !== null) out.push({ kind: 'phone', value_norm: row.visitor_phone });
  const email = emailNorm(row.visitor_email);
  if (email !== null) out.push({ kind: 'email', value_norm: email });
  if ((row.channel === 'telegram' || row.channel === 'whatsapp') && row.channel_conversation !== null) {
    out.push({ kind: row.channel, value_norm: row.channel_conversation });
  }
  if (row.channel === 'web') out.push({ kind: 'chat_visitor', value_norm: row.id });
  return out;
}

const iso = (at: Date | null): string | null => at?.toISOString() ?? null;

/** What every event about a conversation says of it. */
function conversationPart(row: ConversationFields) {
  const identities = identitiesOf(row);
  return {
    org_id: row.org_id,
    conversation_id: row.id,
    channel: row.channel as ChatConversationChannel | 'whatsapp',
    contact_id: row.contact_id,
    visitor: identities[0] ?? null,
    identities,
  };
}

interface ConversationFields extends VisitorFields {
  org_id: string;
  contact_id: string | null;
}

const CONVERSATION_COLUMNS = [
  'c.id',
  'c.org_id',
  'c.widget_id',
  'c.channel',
  'c.channel_conversation',
  'c.contact_id',
  'c.visitor_name',
  'c.visitor_phone',
  'c.visitor_email',
  'c.language',
  'c.answering',
  'c.staff_at',
  'c.waiting_since',
  'c.message_count',
  'c.last_message_at',
  'c.created_at',
  'c.version',
] as const;

/**
 * Emits `chat.conversation.started.v1` or `chat.conversation.updated.v1` with the conversation as it
 * is now. Inside the chat module (`scoped`). Nothing when it is gone.
 */
export async function emitConversation(
  tx: AnyTransaction,
  trx: ChatTrx,
  type: typeof CHAT_EVENTS.conversationStarted | typeof CHAT_EVENTS.conversationUpdated,
  id: string,
): Promise<void> {
  const row = await trx
    .selectFrom('chat.conversations as c')
    .select(CONVERSATION_COLUMNS)
    .where('c.id', '=', id)
    .executeTakeFirst();
  if (row === undefined) return;
  await emit(tx, {
    type,
    aggregateType: 'chat_conversation',
    aggregateId: row.id,
    aggregateVersion: row.version,
    orgId: row.org_id,
    payload: {
      ...conversationPart(row),
      widget_id: row.widget_id,
      visitor_name: row.visitor_name,
      language: row.language,
      answering: row.answering,
      staff_at: iso(row.staff_at),
      waiting_since: iso(row.waiting_since),
      message_count: row.message_count,
      last_message_at: row.last_message_at.toISOString(),
      occurred_at: row.created_at.toISOString(),
      version: Number(row.version),
    },
  });
}

/** Who wrote a message, as the inbox shows it: the visitor, the automated assistant, or the team. */
export function senderOf(sender: string): 'visitor' | 'ai' | 'staff' {
  if (sender === 'agent') return 'ai';
  return sender === 'staff' ? 'staff' : 'visitor';
}

/**
 * Emits `chat.chat_message.created.v1` or `chat.chat_message.updated.v1` for each message, in `seq` order, with
 * the message as it is now. Inside the chat module.
 */
export async function emitMessages(
  tx: AnyTransaction,
  trx: ChatTrx,
  type: typeof CHAT_EVENTS.messageCreated | typeof CHAT_EVENTS.messageUpdated,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  const rows = await trx
    .selectFrom('chat.messages as m')
    .innerJoin('chat.conversations as c', (join) =>
      join.onRef('c.org_id', '=', 'm.org_id').onRef('c.id', '=', 'm.conversation_id'),
    )
    .select([
      'c.id',
      'c.org_id',
      'c.channel',
      'c.channel_conversation',
      'c.contact_id',
      'c.visitor_phone',
      'c.visitor_email',
      'm.id as message_id',
      'm.seq',
      'm.sender',
      'm.author_id',
      'm.answered_by',
      'm.text',
      'm.delivery',
      'm.created_at',
      'm.version',
    ])
    .where('m.id', 'in', ids)
    .orderBy('m.conversation_id')
    .orderBy('m.seq')
    .execute();
  for (const row of rows) {
    await emit(tx, {
      type,
      aggregateType: 'chat_message',
      aggregateId: row.message_id,
      aggregateVersion: row.version,
      orgId: row.org_id,
      payload: {
        ...conversationPart(row),
        message_id: row.message_id,
        seq: row.seq,
        sender: senderOf(row.sender),
        answered_by: row.answered_by,
        author_id: row.author_id,
        text_preview: preview(row.text),
        delivery: row.delivery,
        occurred_at: row.created_at.toISOString(),
        version: Number(row.version),
      },
    });
  }
}

const HANDOFF_COLUMNS = [
  'c.id',
  'c.org_id',
  'c.channel',
  'c.channel_conversation',
  'c.contact_id',
  'c.visitor_phone',
  'c.visitor_email',
  'h.id as handoff_id',
  'h.name',
  'h.phone',
  'h.email',
  'h.body',
  'h.urgent',
  'h.handled_at',
  'h.handled_by',
  'h.created_at',
  'h.version',
] as const;

/** Hand-off requests with their conversation, for their events. */
function handoffsWith(trx: ChatTrx) {
  return trx
    .selectFrom('chat.handoff_requests as h')
    .innerJoin('chat.conversations as c', (join) =>
      join.onRef('c.org_id', '=', 'h.org_id').onRef('c.id', '=', 'h.conversation_id'),
    )
    .select(HANDOFF_COLUMNS);
}

export type HandoffEventRow = Awaited<ReturnType<ReturnType<typeof handoffsWith>['executeTakeFirstOrThrow']>>;

/** One hand-off event (calls/messages builds the same for the hand-offs it writes; apps/server holds the two together). */
export function handoffEvent(
  type: (typeof CHAT_EVENTS)[keyof typeof CHAT_EVENTS],
  row: HandoffEventRow,
  version: number,
) {
  return {
    type,
    aggregateType: 'chat_handoff',
    aggregateId: row.handoff_id,
    aggregateVersion: version,
    orgId: row.org_id,
    payload: {
      ...conversationPart(row),
      handoff_id: row.handoff_id,
      name: row.name,
      phone: row.phone,
      email: row.email,
      text_preview: preview(row.body),
      urgent: row.urgent,
      handled: row.handled_at !== null,
      handled_at: iso(row.handled_at),
      handled_by: row.handled_by,
      occurred_at: row.created_at.toISOString(),
      version,
    },
  };
}

/** Emits `chat.handoff.requested.v1` or `chat.handoff.handled.v1` with the request as it is now. */
export async function emitHandoff(
  tx: AnyTransaction,
  trx: ChatTrx,
  type: typeof CHAT_EVENTS.handoffRequested | typeof CHAT_EVENTS.handoffHandled,
  id: string,
): Promise<void> {
  const row = await handoffsWith(trx).where('h.id', '=', id).executeTakeFirst();
  if (row === undefined) return;
  await emit(tx, handoffEvent(type, row, Number(row.version)));
}

/**
 * Emits `chat.handoff.deleted.v1` for each hand-off request of these conversations, which go with
 * their conversation when it is deleted (ON DELETE CASCADE: a hand-off is kept as long as its
 * conversation). Call it right before the conversations are deleted, in the same transaction, so the
 * events say what was there; each one's version is one past the row's. Inside the chat module.
 */
export async function emitHandoffsDeleted(
  tx: AnyTransaction,
  trx: ChatTrx,
  conversationIds: readonly string[],
): Promise<void> {
  if (conversationIds.length === 0) return;
  const rows = await handoffsWith(trx)
    .where('h.conversation_id', 'in', conversationIds)
    .orderBy('h.conversation_id')
    .orderBy('h.id')
    .execute();
  for (const row of rows) {
    await emit(tx, handoffEvent(CHAT_EVENTS.handoffDeleted, row, Number(row.version) + 1));
  }
}

/** A conversation as it was when deleted: what `chat.conversation.deleted.v1` says of it. */
export interface DeletedConversation extends ConversationFields {
  created_at: Date;
  version: string;
}

export const DELETED_COLUMNS = [
  'id',
  'org_id',
  'channel',
  'channel_conversation',
  'contact_id',
  'visitor_phone',
  'visitor_email',
  'created_at',
  'version',
] as const;

/**
 * Emits `chat.conversation.deleted.v1` for each conversation deleted. Its version is one past the
 * last row's, so it is newer than any event about the conversation. Inside the chat module; in a
 * platform transaction each event takes the row's organization.
 */
export async function emitDeleted(tx: AnyTransaction, rows: readonly DeletedConversation[]): Promise<void> {
  for (const row of rows) {
    const version = Number(row.version) + 1;
    await emit(tx, {
      type: CHAT_EVENTS.conversationDeleted,
      aggregateType: 'chat_conversation',
      aggregateId: row.id,
      aggregateVersion: version,
      orgId: row.org_id,
      payload: { ...conversationPart(row), occurred_at: row.created_at.toISOString(), version },
    });
  }
}

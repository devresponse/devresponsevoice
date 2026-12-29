// The inbox's own events (inbox.outbox; db/migrations/20261229001100_inbox_baseline.sql header). The
// inbox never writes another module's tables: what the team asks of a channel goes out as an event for
// that channel's consumer.
//   inbox.conversation.updated.v1  status, snooze, assignee or subject changed (by a person, the
//                                  unsnooze job, or a new message waking a snoozed conversation)
//   inbox.conversation.closed.v1   marked done; `requests` lists the voicemails, messages and chat
//                                  requests in it still waiting, which calls/messages marks handled
//   inbox.reply.requested.v1       a reply for the sms, email or chat module to send (shape fixed in
//                                  the channels brief; the channel's own message event, carrying
//                                  `reply_id` where it can, brings it back as an item)
//   inbox.note.created.v1          a note for the team

import type { InboxConversationsTable } from '@devresponse/voice-db';
import { type AnyTransaction, emit } from '@devresponse/voice-db';
import type { Selectable } from 'kysely';

export const INBOX_EVENTS = {
  conversationUpdated: 'inbox.conversation.updated.v1',
  conversationClosed: 'inbox.conversation.closed.v1',
  replyRequested: 'inbox.reply.requested.v1',
  noteCreated: 'inbox.note.created.v1',
} as const;

export type ConversationRow = Selectable<InboxConversationsTable>;

const iso = (at: Date | null): string | null => at?.toISOString() ?? null;

function conversationPart(row: ConversationRow) {
  return {
    conversation_id: row.id,
    contact_id: row.contact_id,
    identity: row.identity_key,
    status: row.status,
    assignee_id: row.assignee_id,
    snoozed_until: iso(row.snoozed_until),
    subject: row.subject,
    version: Number(row.version),
  };
}

/** What a conversation still waits on: an item of calls or chat flagged needs_action. */
export interface OpenRequest {
  source_module: string;
  source_id: string;
  /** `callback` (a message taken on a call), `voicemail`, or `handoff` (a chat visitor's request). */
  kind: 'callback' | 'voicemail' | 'handoff';
}

export async function emitConversationUpdated(
  tx: AnyTransaction,
  row: ConversationRow,
  change: { by: string | null; fields: readonly string[]; at: Date },
): Promise<void> {
  await emit(tx, {
    type: INBOX_EVENTS.conversationUpdated,
    aggregateType: 'inbox_conversation',
    aggregateId: row.id,
    aggregateVersion: row.version,
    orgId: row.org_id,
    payload: {
      ...conversationPart(row),
      changed: [...change.fields],
      changed_by: change.by,
      occurred_at: change.at.toISOString(),
    },
  });
}

export async function emitConversationClosed(
  tx: AnyTransaction,
  row: ConversationRow,
  close: { by: string | null; at: Date; requests: readonly OpenRequest[] },
): Promise<void> {
  await emit(tx, {
    type: INBOX_EVENTS.conversationClosed,
    aggregateType: 'inbox_conversation',
    aggregateId: row.id,
    aggregateVersion: row.version,
    orgId: row.org_id,
    payload: {
      ...conversationPart(row),
      closed_by: close.by,
      closed_at: close.at.toISOString(),
      requests: close.requests.map((one) => ({ ...one })),
    },
  });
}

/** `inbox.reply.requested.v1`, exactly as the channels brief fixes it. */
export interface ReplyRequested {
  reply_id: string;
  conversation_id: string;
  channel: 'sms' | 'email' | 'chat';
  source_module: 'sms' | 'email' | 'chat';
  source_thread_id: string;
  contact_id: string | null;
  to: string | null;
  subject: string | null;
  body_text: string;
  author_id: string;
  author_name: string | null;
  requested_at: string;
}

export async function emitReplyRequested(tx: AnyTransaction, reply: ReplyRequested): Promise<void> {
  await emit(tx, {
    type: INBOX_EVENTS.replyRequested,
    aggregateType: 'inbox_reply',
    aggregateId: reply.reply_id,
    aggregateVersion: 1,
    payload: { ...reply },
  });
}

export async function emitNoteCreated(
  tx: AnyTransaction,
  note: { noteId: string; itemId: string; conversationId: string; authorId: string; preview: string; at: Date },
): Promise<void> {
  await emit(tx, {
    type: INBOX_EVENTS.noteCreated,
    aggregateType: 'inbox_note',
    aggregateId: note.noteId,
    aggregateVersion: 1,
    payload: {
      note_id: note.noteId,
      item_id: note.itemId,
      conversation_id: note.conversationId,
      author_id: note.authorId,
      preview: note.preview,
      occurred_at: note.at.toISOString(),
    },
  });
}

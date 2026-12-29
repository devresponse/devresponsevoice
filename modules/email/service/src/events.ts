// The email module's internal events (db/migrations email baseline header; db/README.md, "Events"),
// written to email.outbox in the same transaction as the change, for the inbox and any other module that
// follows email. Each payload carries what an inbox item needs, so a consumer never reads email's
// tables: the thread, its counterpart and contact, the direction, the sender and recipients, the first
// 280 characters, the status, and the inbox reply a mail sends.
//
// `occurred_at` is the record's own time (a mail's `occurred_at`, a thread's `created_at`), which never
// changes; the event's `aggregate_version` and the payload's `version` are the row's `version` after the
// change, so a consumer can drop an event older than what it has.

import { type AnyTransaction, emit } from '@devresponse/voice-db';
import type { EmailTrx } from './scope.ts';

export const EMAIL_EVENTS = {
  threadUpdated: 'email.thread.updated.v1',
  messageReceived: 'email.message.received.v1',
  messageQueued: 'email.message.queued.v1',
  messageUpdated: 'email.message.updated.v1',
  messageDeleted: 'email.message.deleted.v1',
  /** An inbox reply the module could not write as a mail (no mailbox, no address): the inbox shows it failed. */
  replyFailed: 'email.reply.failed.v1',
} as const;

export type MessageEventType =
  | typeof EMAIL_EVENTS.messageReceived
  | typeof EMAIL_EVENTS.messageQueued
  | typeof EMAIL_EVENTS.messageUpdated;

/** How the counterpart is reached, as core.contact_identities names it. */
export function identitiesOf(counterpart: string): Array<{ kind: 'email'; value_norm: string }> {
  return [{ kind: 'email', value_norm: counterpart }];
}

/** Emits `email.thread.updated.v1` with the thread as it is now. Inside the email module. Nothing when it is gone. */
export async function emitThread(tx: AnyTransaction, trx: EmailTrx, threadId: string): Promise<void> {
  const row = await trx.selectFrom('email.threads').selectAll().where('id', '=', threadId).executeTakeFirst();
  if (row === undefined) return;
  await emit(tx, {
    type: EMAIL_EVENTS.threadUpdated,
    aggregateType: 'email_thread',
    aggregateId: row.id,
    aggregateVersion: row.version,
    orgId: row.org_id,
    payload: {
      org_id: row.org_id,
      thread_id: row.id,
      mailbox_id: row.mailbox_id,
      contact_id: row.contact_id,
      counterpart: row.counterpart,
      identities: identitiesOf(row.counterpart),
      subject: row.subject,
      message_count: row.message_count,
      last_message_at: row.last_message_at.toISOString(),
      occurred_at: row.created_at.toISOString(),
      version: Number(row.version),
    },
  });
}

/**
 * Emits a message event for each mail, oldest first, with the mail as it is now and its thread's
 * contact. Inside the email module.
 */
export async function emitMessages(
  tx: AnyTransaction,
  trx: EmailTrx,
  type: MessageEventType,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  const rows = await trx
    .selectFrom('email.messages as m')
    .innerJoin('email.threads as t', (join) =>
      join.onRef('t.org_id', '=', 'm.org_id').onRef('t.id', '=', 'm.thread_id'),
    )
    .select([
      'm.id',
      'm.org_id',
      'm.thread_id',
      'm.mailbox_id',
      'm.direction',
      'm.message_id_header',
      'm.from_address',
      'm.from_name',
      'm.to_addresses',
      'm.cc_addresses',
      'm.subject',
      'm.snippet',
      'm.status',
      'm.error',
      'm.reply_id',
      'm.has_attachments',
      'm.sent_by_kind',
      'm.sent_by_id',
      'm.occurred_at',
      'm.status_at',
      'm.version',
      't.contact_id',
      't.counterpart',
    ])
    .where('m.id', 'in', ids)
    .orderBy('m.occurred_at')
    .orderBy('m.id')
    .execute();
  for (const row of rows) {
    await emit(tx, {
      type,
      aggregateType: 'email_message',
      aggregateId: row.id,
      aggregateVersion: row.version,
      orgId: row.org_id,
      payload: {
        org_id: row.org_id,
        message_id: row.id,
        thread_id: row.thread_id,
        mailbox_id: row.mailbox_id,
        contact_id: row.contact_id,
        counterpart: row.counterpart,
        identities: identitiesOf(row.counterpart),
        direction: row.direction === 'inbound' ? 'incoming' : 'outgoing',
        from: row.from_address,
        from_name: row.from_name,
        to: row.to_addresses[0] ?? null,
        to_all: row.to_addresses,
        cc: row.cc_addresses,
        subject: row.subject,
        preview: row.snippet ?? '',
        message_id_header: row.message_id_header,
        has_attachments: row.has_attachments,
        status: row.status,
        error: row.error,
        reply_id: row.reply_id,
        sent_by_kind: row.sent_by_kind,
        sent_by_id: row.sent_by_id,
        status_at: row.status_at.toISOString(),
        occurred_at: row.occurred_at.toISOString(),
        version: Number(row.version),
      },
    });
  }
}

/** What a deleted mail's event says of it: enough for the inbox to let its item go. */
export interface DeletedMessage {
  id: string;
  org_id: string;
  thread_id: string;
  contact_id: string | null;
  occurred_at: Date;
  version: string;
}

/** Emits `email.message.deleted.v1` for each deleted mail. Inside the email module. */
export async function emitDeleted(tx: AnyTransaction, rows: readonly DeletedMessage[]): Promise<void> {
  for (const row of rows) {
    await emit(tx, {
      type: EMAIL_EVENTS.messageDeleted,
      aggregateType: 'email_message',
      aggregateId: row.id,
      aggregateVersion: Number(row.version) + 1,
      orgId: row.org_id,
      payload: {
        org_id: row.org_id,
        message_id: row.id,
        thread_id: row.thread_id,
        contact_id: row.contact_id,
        occurred_at: row.occurred_at.toISOString(),
        version: Number(row.version) + 1,
      },
    });
  }
}

/** Emits `email.reply.failed.v1`: an inbox reply that could not be written as a mail. */
export async function emitReplyFailed(
  tx: AnyTransaction,
  reply: { orgId: string; replyId: string; conversationId: string | null; code: string; message: string },
): Promise<void> {
  await emit(tx, {
    type: EMAIL_EVENTS.replyFailed,
    aggregateType: 'inbox_reply',
    aggregateId: reply.replyId,
    aggregateVersion: 1,
    orgId: reply.orgId,
    payload: {
      org_id: reply.orgId,
      reply_id: reply.replyId,
      conversation_id: reply.conversationId,
      code: reply.code,
      message: reply.message,
    },
  });
}

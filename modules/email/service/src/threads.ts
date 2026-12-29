// Reading the email channel (/v1/email/threads, /v1/email/messages/{id}/body): threads the latest first,
// a thread's mails the oldest first with their attachments, and a mail's text from object storage.

import type { Services } from '@devresponse/voice-api-kit';
import { DomainError, type OrgTransaction } from '@devresponse/voice-contracts';
import { type Selectable, sql } from 'kysely';
import { type EmailDb, scoped } from './scope.ts';
import { getText } from './storage.ts';
import { htmlToText } from './text.ts';

export type ThreadRow = Selectable<EmailDb['email.threads']> & { person_name: string | null };
export type MessageRow = Selectable<EmailDb['email.messages']>;
export type AttachmentRow = Selectable<EmailDb['email.attachments']>;

/** A position in a list: a time and the ID that breaks its ties. */
export interface Position {
  at: Date;
  id: string;
}

export function threadJson(row: ThreadRow) {
  return {
    id: row.id,
    mailbox_id: row.mailbox_id,
    counterpart: row.counterpart,
    subject: row.subject,
    contact_id: row.contact_id,
    person_name: row.person_name,
    message_count: row.message_count,
    last_message_at: row.last_message_at.toISOString(),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

export function messageJson(row: MessageRow, attachments: readonly AttachmentRow[]) {
  return {
    id: row.id,
    thread_id: row.thread_id,
    direction: row.direction as 'inbound' | 'outbound',
    from_address: row.from_address,
    from_name: row.from_name,
    to: row.to_addresses,
    cc: row.cc_addresses,
    subject: row.subject,
    snippet: row.snippet,
    status: row.status as 'received' | 'queued' | 'sending' | 'sent' | 'delivered' | 'bounced' | 'failed' | 'spam',
    error: row.error,
    attachments: attachments.map((one) => ({
      id: one.id,
      file_name: one.file_name,
      content_type: one.content_type,
      size_bytes: Number(one.size_bytes),
      inline: one.inline,
    })),
    reply_id: row.reply_id,
    sent_by_kind: row.sent_by_kind as 'staff' | 'agent' | 'system' | null,
    sent_by_id: row.sent_by_id,
    occurred_at: row.occurred_at.toISOString(),
    status_at: row.status_at.toISOString(),
  };
}

export async function listThreads(
  tx: OrgTransaction,
  options: { limit: number; after?: Position; mailboxId?: string; contactId?: string },
): Promise<{ items: ThreadRow[]; next: Position | null }> {
  return scoped(tx, async (trx) => {
    let query = trx
      .selectFrom('email.threads')
      .selectAll()
      // The contact's name, else the one the counterpart's latest mail with a name came under.
      .select(
        sql<string | null>`coalesce(
          (select nullif(btrim(k.display_name), '') from core.contacts k
            where k.org_id = email.threads.org_id and k.id = email.threads.contact_id),
          (select btrim(m.from_name) from email.messages m
            where m.org_id = email.threads.org_id and m.thread_id = email.threads.id
              and m.direction = 'inbound' and btrim(m.from_name) <> ''
            order by m.occurred_at desc, m.id desc limit 1)
        )`.as('person_name'),
      )
      .orderBy('last_message_at', 'desc')
      .orderBy('id', 'desc')
      .limit(options.limit + 1);
    if (options.mailboxId !== undefined) query = query.where('mailbox_id', '=', options.mailboxId);
    if (options.contactId !== undefined) query = query.where('contact_id', '=', options.contactId);
    const after = options.after;
    if (after !== undefined) {
      query = query.where((eb) =>
        eb.or([
          eb('last_message_at', '<', after.at),
          eb.and([eb('last_message_at', '=', after.at), eb('id', '<', after.id)]),
        ]),
      );
    }
    const rows = await query.execute();
    const items = rows.slice(0, options.limit);
    const last = items.at(-1);
    return {
      items,
      next: rows.length > options.limit && last !== undefined ? { at: last.last_message_at, id: last.id } : null,
    };
  });
}

/** A thread's mails, the oldest first, with their attachments; `not_found` for a thread the organization doesn't have. */
export async function listMessages(
  tx: OrgTransaction,
  threadId: string,
  options: { limit: number; after?: Position },
): Promise<{ items: Array<{ row: MessageRow; attachments: AttachmentRow[] }>; next: Position | null }> {
  return scoped(tx, async (trx) => {
    const thread = await trx.selectFrom('email.threads').select('id').where('id', '=', threadId).executeTakeFirst();
    if (thread === undefined) throw new DomainError('not_found', 'No email thread with that ID.');
    let query = trx
      .selectFrom('email.messages')
      .selectAll()
      .where('thread_id', '=', threadId)
      .orderBy('occurred_at')
      .orderBy('id')
      .limit(options.limit + 1);
    const after = options.after;
    if (after !== undefined) {
      query = query.where((eb) =>
        eb.or([eb('occurred_at', '>', after.at), eb.and([eb('occurred_at', '=', after.at), eb('id', '>', after.id)])]),
      );
    }
    const rows = await query.execute();
    const page = rows.slice(0, options.limit);
    const files =
      page.length === 0
        ? []
        : await trx
            .selectFrom('email.attachments')
            .selectAll()
            .where(
              'message_id',
              'in',
              page.map((row) => row.id),
            )
            .orderBy('created_at')
            .orderBy('id')
            .execute();
    const last = page.at(-1);
    return {
      items: page.map((row) => ({ row, attachments: files.filter((file) => file.message_id === row.id) })),
      next: rows.length > options.limit && last !== undefined ? { at: last.occurred_at, id: last.id } : null,
    };
  });
}

/** One mail with its attachments; `not_found` for a mail the organization doesn't have. */
export async function getMessage(
  tx: OrgTransaction,
  id: string,
): Promise<{ row: MessageRow; attachments: AttachmentRow[] }> {
  return scoped(tx, async (trx) => {
    const row = await trx.selectFrom('email.messages').selectAll().where('id', '=', id).executeTakeFirst();
    if (row === undefined) throw new DomainError('not_found', 'No email message with that ID.');
    const attachments = await trx
      .selectFrom('email.attachments')
      .selectAll()
      .where('message_id', '=', id)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return { row, attachments };
  });
}

/** An attachment of the mail `messageId`; `not_found` when the mail has no such file. */
export async function getAttachment(tx: OrgTransaction, messageId: string, id: string): Promise<AttachmentRow> {
  const row = await scoped(tx, (trx) =>
    trx
      .selectFrom('email.attachments')
      .selectAll()
      .where('id', '=', id)
      .where('message_id', '=', messageId)
      .executeTakeFirst(),
  );
  if (row === undefined) throw new DomainError('not_found', 'This email has no such attachment.');
  return row;
}

/**
 * A mail's text from object storage: its text part, else the text of its HTML. `not_found` for a mail
 * the organization doesn't have, and once retention deleted its body.
 */
export async function messageText(s: Services, tx: OrgTransaction, id: string): Promise<string> {
  const row = await scoped(tx, (trx) =>
    trx.selectFrom('email.messages').select(['text_key', 'html_key']).where('id', '=', id).executeTakeFirst(),
  );
  if (row === undefined) throw new DomainError('not_found', 'No email message with that ID.');
  const text = row.text_key === null ? null : await getText(s.adapters, row.text_key);
  if (text !== null) return text;
  const html = row.html_key === null ? null : await getText(s.adapters, row.html_key);
  if (html !== null) return htmlToText(html);
  throw new DomainError('not_found', "This mail's text is no longer kept.");
}

// The events the email module applies (packages/jobs relay.ts; db/README.md, "Events"):
//
// - `email_contacts`, core's contact events: a contact created, given another address, merged or
//   deleted sets, moves or clears email.threads.contact_id (contacts.ts), as chat and calls do.
// - `email_inbox_replies`, the inbox's `inbox.reply.requested.v1` for the email channel: the reply a
//   staff member wrote in the unified inbox goes out as a mail (EmailService, send.ts) with its
//   reply_id, on the thread it answers. A reply that can't be written (no mailbox to send from, an
//   address that isn't one) is emitted as `email.reply.failed.v1`, so the inbox can show it failed.

import { jobServices } from '@devresponse/voice-api-kit';
import type { OrgTransaction } from '@devresponse/voice-contracts';
import { DomainError } from '@devresponse/voice-contracts';
import { defineConsumer } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { contactPayload, relinkThreads } from './contacts.ts';
import { emitReplyFailed } from './events.ts';
import type { EmailTrx } from './scope.ts';
import { queueMail } from './send.ts';

export const CONTACT_EVENTS = [
  'core.contact.created.v1',
  'core.contact.updated.v1',
  'core.contact.merged.v1',
  'core.contact.deleted.v1',
] as const;

export const INBOX_REPLY_REQUESTED = 'inbox.reply.requested.v1';

export const emailContactsConsumer = defineConsumer({
  consumer: 'email_contacts',
  module: 'email',
  patterns: CONTACT_EVENTS,
  async handle(trx, event, { tx }) {
    await relinkThreads(tx, trx as unknown as EmailTrx, contactPayload(event.payload), {
      deleted: event.type === 'core.contact.deleted.v1',
    });
  },
});

/** The part of `inbox.reply.requested.v1` the email channel reads (channels brief, shared shapes). */
export const InboxReplySchema = z.object({
  reply_id: z.string().min(1),
  conversation_id: z.string().nullish(),
  channel: z.string(),
  source_module: z.string().nullish(),
  source_thread_id: z.string().nullish(),
  contact_id: z.string().nullish(),
  to: z.string().nullish(),
  subject: z.string().nullish(),
  body_text: z.string(),
  author_id: z.string().nullish(),
});

export const emailInboxRepliesConsumer = defineConsumer({
  consumer: 'email_inbox_replies',
  module: 'email',
  patterns: [INBOX_REPLY_REQUESTED],
  async handle(_trx, event, { tx, job }) {
    if (event.orgId === null) return;
    const parsed = InboxReplySchema.safeParse(event.payload);
    const replyId = parsed.success ? parsed.data.reply_id : event.aggregateId;
    const fail = (code: string, message: string) =>
      emitReplyFailed(tx, {
        orgId: event.orgId as string,
        replyId,
        conversationId: parsed.success ? (parsed.data.conversation_id ?? null) : null,
        code,
        message,
      });
    if (!parsed.success) {
      await fail('invalid_input', 'The reply could not be read.');
      return;
    }
    const reply = parsed.data;
    if (reply.channel !== 'email') return;
    const s = jobServices(job);
    const orgTx = tx as OrgTransaction;
    const threadId = reply.source_module === 'email' ? (reply.source_thread_id ?? null) : null;
    const input = {
      to: reply.to ?? '',
      subject: reply.subject ?? '',
      bodyText: reply.body_text,
      replyId: reply.reply_id,
      contactId: reply.contact_id ?? null,
      sentBy: { kind: 'staff' as const, id: reply.author_id ?? null },
      source: { module: 'inbox', id: reply.conversation_id ?? reply.reply_id },
    };
    try {
      await queueMail(s, orgTx, { ...input, threadId });
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      // The thread it answers is gone (retention, an organization's deletion): a new thread to the
      // same address keeps the reply.
      if (error.code === 'not_found' && threadId !== null) {
        try {
          await queueMail(s, orgTx, { ...input, threadId: null });
          return;
        } catch (again) {
          if (!(again instanceof DomainError)) throw again;
          await fail(again.code, again.message);
          return;
        }
      }
      await fail(error.code, error.message);
    }
  },
});

export const consumers = [emailContactsConsumer, emailInboxRepliesConsumer];

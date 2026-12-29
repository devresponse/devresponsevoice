// Replies the team writes in the unified inbox (inbox.reply.requested.v1, channel `sms`): each goes out
// as a text from the thread's business number to the thread's other number, through the SmsService
// (kind `reply`, with the reply's ID), and its message events carry `reply_id`, which the inbox
// projects back as the outgoing item. A reply asked for twice makes one text (the service keeps one
// text per reply ID).

import type { OrgTransaction } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { z } from 'zod';
import type { SmsTrx } from './scope.ts';
import type { PostgresSmsService } from './service.ts';

/** inbox.reply.requested.v1, as the channel modules agree on it (the step 8 brief). */
export const InboxReplyPayload = z.object({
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
  author_name: z.string().nullish(),
  requested_at: z.string().nullish(),
});
export type InboxReply = z.infer<typeof InboxReplyPayload>;

/** Sends one inbox reply. Inside the sms module, in the reply's organization's transaction. */
export async function sendInboxReply(
  tx: OrgTransaction,
  trx: SmsTrx,
  sms: PostgresSmsService,
  logger: Logger,
  reply: InboxReply,
): Promise<'queued' | 'sent' | 'failed' | 'skipped'> {
  if (reply.channel !== 'sms') return 'skipped';
  if (reply.body_text.trim().length === 0) {
    logger.warn('sms.inbox_reply_empty', { orgId: tx.orgId, reply_id: reply.reply_id });
    return 'skipped';
  }
  const threadId = reply.source_module === 'sms' || reply.source_module == null ? reply.source_thread_id : null;
  const thread =
    threadId == null
      ? undefined
      : await trx
          .selectFrom('sms.threads as t')
          .leftJoin('core.phone_numbers as n', (join) =>
            join.onRef('n.org_id', '=', 't.org_id').onRef('n.id', '=', 't.phone_number_id'),
          )
          .select(['t.id', 't.other_e164', 't.contact_id', 'n.e164 as number'])
          .where('t.id', '=', threadId)
          .executeTakeFirst();
  if (thread === undefined || thread.number === null) {
    // No thread to answer in: the inbox asked for a number the sms module never texted with.
    logger.warn('sms.inbox_reply_no_thread', { orgId: tx.orgId, reply_id: reply.reply_id });
    return 'skipped';
  }
  const result = await sms.send(tx, {
    to: thread.other_e164 as never,
    from: thread.number as never,
    body: reply.body_text,
    kind: 'reply',
    replyId: reply.reply_id,
    contactId: reply.contact_id ?? thread.contact_id,
    sentBy: { kind: 'staff', id: reply.author_id ?? null },
  });
  if (result.status === 'failed') {
    logger.warn('sms.inbox_reply_failed', { orgId: tx.orgId, reply_id: reply.reply_id, reason: result.reason });
  }
  return result.status;
}

// The events the sms module applies (packages/jobs relay.ts; db/README.md "Events"):
// - `sms_contacts`: core's contact events keep each thread's contact right (contacts.ts). They take the
//   place of a trigger on core, which can't reach into another module.
// - `sms_inbox_replies`: a reply the team wrote in the inbox to a text thread goes out as a text
//   (replies.ts).

import { jobServices } from '@devresponse/voice-api-kit';
import type { OrgTransaction } from '@devresponse/voice-contracts';
import { defineConsumer } from '@devresponse/voice-jobs';
import { contactPayload, relinkThreads } from './contacts.ts';
import { depsFromServices } from './deps.ts';
import { InboxReplyPayload, sendInboxReply } from './replies.ts';
import { PostgresSmsService } from './service.ts';

export const CONTACT_EVENTS = [
  'core.contact.created.v1',
  'core.contact.updated.v1',
  'core.contact.merged.v1',
  'core.contact.deleted.v1',
] as const;

export const smsContactsConsumer = defineConsumer({
  consumer: 'sms_contacts',
  module: 'sms',
  patterns: CONTACT_EVENTS,
  async handle(trx, event, { tx }) {
    await relinkThreads(tx, trx, contactPayload(event.payload), { deleted: event.type === 'core.contact.deleted.v1' });
  },
});

export const smsInboxRepliesConsumer = defineConsumer({
  consumer: 'sms_inbox_replies',
  module: 'sms',
  patterns: ['inbox.reply.requested.v1'],
  async handle(trx, event, { tx, job }) {
    const reply = InboxReplyPayload.parse(event.payload);
    if (reply.channel !== 'sms') return;
    const services = jobServices(job);
    const sms = new PostgresSmsService(depsFromServices(services));
    await sendInboxReply(tx as OrgTransaction, trx, sms, services.logger, reply);
  },
});

export const consumers = [smsContactsConsumer, smsInboxRepliesConsumer];

// The events this package applies (packages/jobs relay.ts; db/README.md, "Events").
// - inbox.conversation.closed.v1: the team marked a unified-inbox conversation done. Its `requests`
//   list the messages in it still waiting (a message taken on a call, a safety-net voicemail, a chat
//   visitor's request for the team); each is marked handled here, as PATCH /v1/messages/{id} would
//   (message-api.ts `setMessageStatus`, which emits the handled event). One that is gone or already
//   handled is left as it is.
// - sms.message.updated.v1 and sms.message.received.v1: a code text's status, and NO or STOP in answer
//   to one (code-messages.ts).

import { domain, jobServices } from '@devresponse/voice-api-kit';
import { DomainError } from '@devresponse/voice-contracts';
import { isPlatformTransaction } from '@devresponse/voice-db';
import { defineConsumer } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { setMessageStatus } from './message-api.ts';

/** What this package reads of the sms module's message events. */
const SmsEventPayload = z.object({
  message_id: z.string(),
  status: z.string(),
  from: z.string().nullable(),
  preview: z.string(),
  occurred_at: z.string(),
});

/** The message IDs of a closed conversation's requests this package keeps. */
export function closedRequestIds(payload: Record<string, unknown>): string[] {
  const requests = payload.requests;
  if (!Array.isArray(requests)) return [];
  const ids = new Set<string>();
  for (const one of requests) {
    if (typeof one !== 'object' || one === null) continue;
    const { source_module, source_id } = one as Record<string, unknown>;
    if ((source_module === 'calls' || source_module === 'chat') && typeof source_id === 'string' && source_id !== '') {
      ids.add(source_id);
    }
  }
  return [...ids];
}

export const callsInboxClosedConsumer = defineConsumer({
  consumer: 'calls_inbox_closed',
  module: 'calls',
  patterns: ['inbox.conversation.closed.v1'],
  async handle(_trx, event, { tx, job }) {
    if (isPlatformTransaction(tx)) return;
    const now = jobServices(job).now();
    for (const id of closedRequestIds(event.payload)) {
      try {
        await setMessageStatus(tx, id, 'handled', now);
      } catch (error) {
        if (error instanceof DomainError && error.code === 'not_found') continue;
        throw error;
      }
    }
  },
});

/** What became of the codes texted for a system outside Voice, and what people answered (code-messages.ts). */
export const callsCodeTextsConsumer = defineConsumer({
  consumer: 'calls_code_texts',
  module: 'calls',
  patterns: ['sms.message.updated.v1', 'sms.message.received.v1'],
  async handle(_trx, event, { tx, job }) {
    if (isPlatformTransaction(tx)) return;
    const codes = domain(jobServices(job), 'codeMessages');
    const text = SmsEventPayload.parse(event.payload);
    if (event.type === 'sms.message.updated.v1') return codes.textStatus(tx, text.message_id, text.status);
    if (text.from !== null) await codes.textReceived(tx, text.from, text.preview, new Date(text.occurred_at));
  },
});

export const consumers = [callsInboxClosedConsumer, callsCodeTextsConsumer];

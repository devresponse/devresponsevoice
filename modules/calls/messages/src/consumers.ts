// The events this package applies (packages/jobs relay.ts; db/README.md, "Events").
// - inbox.conversation.closed.v1: the team marked a unified-inbox conversation done. Its `requests`
//   list the messages in it still waiting (a message taken on a call, a safety-net voicemail, a chat
//   visitor's request for the team); each is marked handled here, as PATCH /v1/messages/{id} would
//   (message-api.ts `setMessageStatus`, which emits the handled event). One that is gone or already
//   handled is left as it is.

import { jobServices } from '@devresponse/voice-api-kit';
import { DomainError } from '@devresponse/voice-contracts';
import { isPlatformTransaction } from '@devresponse/voice-db';
import { defineConsumer } from '@devresponse/voice-jobs';
import { setMessageStatus } from './message-api.ts';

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

export const consumers = [callsInboxClosedConsumer];

// The events the chat module applies (packages/jobs relay.ts; db/README.md, "Events").
// - core's contact events take the place of the old trigger on `contacts`, which can't reach into
//   another module: a contact created, given another number or address, merged or deleted sets, moves
//   or clears chat.conversations.contact_id (contacts.ts).
// - inbox.reply.requested.v1 with channel `chat`: the team answered a chat from the unified inbox. It
//   goes out as the same staff reply as POST /v1/chats/{id}/reply (team.ts `reply`), and the chat's own
//   chat_message event brings it back into the inbox. A reply the chat can't take any more (the
//   visitor's session ended, the app was disconnected, the chat was deleted) emits
//   chat.reply.failed.v1 { reply_id, conversation_id, code, message }, which the inbox shows on the
//   conversation.

import { jobServices } from '@devresponse/voice-api-kit';
import { DomainError } from '@devresponse/voice-contracts';
import { emit, isPlatformTransaction } from '@devresponse/voice-db';
import { defineConsumer } from '@devresponse/voice-jobs';
import { queueAppChat } from './app-chats.ts';
import { contactPayload, relinkConversations } from './contacts.ts';
import type { ChatTrx } from './scope.ts';
import { reply } from './team.ts';

export const CONTACT_EVENTS = [
  'core.contact.created.v1',
  'core.contact.updated.v1',
  'core.contact.merged.v1',
  'core.contact.deleted.v1',
] as const;

export const chatContactsConsumer = defineConsumer({
  consumer: 'chat_contacts',
  module: 'chat',
  patterns: CONTACT_EVENTS,
  async handle(trx, event, { tx }) {
    await relinkConversations(tx, trx as unknown as ChatTrx, contactPayload(event.payload), {
      deleted: event.type === 'core.contact.deleted.v1',
    });
  },
});

/** The part of inbox.reply.requested.v1 (channels brief) the chat module reads. */
interface InboxReply {
  reply_id: string;
  conversation_id: string;
  source_thread_id: string;
  body_text: string;
  author_id: string;
}

function inboxReply(payload: Record<string, unknown>): InboxReply | null {
  const { reply_id, conversation_id, channel, source_module, source_thread_id, body_text, author_id } = payload;
  if (channel !== 'chat' || (source_module !== undefined && source_module !== 'chat')) return null;
  if (
    typeof reply_id !== 'string' ||
    typeof conversation_id !== 'string' ||
    typeof source_thread_id !== 'string' ||
    typeof body_text !== 'string' ||
    body_text.trim() === '' ||
    typeof author_id !== 'string'
  ) {
    return null;
  }
  return { reply_id, conversation_id, source_thread_id, body_text, author_id };
}

export const chatInboxRepliesConsumer = defineConsumer({
  consumer: 'chat_inbox_replies',
  module: 'chat',
  patterns: ['inbox.reply.requested.v1'],
  async handle(_trx, event, { tx, job }) {
    const wanted = inboxReply(event.payload);
    if (wanted === null || isPlatformTransaction(tx)) return;
    const s = jobServices(job);
    try {
      const stored = await reply(
        tx,
        wanted.source_thread_id,
        { text: wanted.body_text, author: wanted.author_id },
        s.now(),
      );
      if (stored.delivery === 'waiting') await queueAppChat(s, tx, wanted.source_thread_id);
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      job.logger.warn('chat: an inbox reply could not go out', {
        reply_id: wanted.reply_id,
        conversation_id: wanted.source_thread_id,
        code: error.code,
      });
      await emit(tx, {
        type: 'chat.reply.failed.v1',
        aggregateType: 'inbox_reply',
        aggregateId: wanted.reply_id,
        aggregateVersion: 1,
        payload: {
          reply_id: wanted.reply_id,
          conversation_id: wanted.conversation_id,
          chat_conversation_id: wanted.source_thread_id,
          code: error.code,
          message: error.message,
        },
      });
    }
  },
});

export const consumers = [chatContactsConsumer, chatInboxRepliesConsumer];

// The inbox's projection (db/README.md, "The inbox"): the events of calls, chat, sms, email and core it
// applies, one consumer per source module (packages/jobs relay.ts). The relay applies each event once
// per consumer (inbox.consumed_events), as the inbox module in the event's organization, in the order
// its module wrote them; every handler is also safe applied twice or out of order (projection.ts).
// Each event is counted in inbox.projection_state, which the lag alert reads.

import { type AnyTransaction, orgOf, type VoiceEvent } from '@devresponse/voice-db';
import { defineConsumer } from '@devresponse/voice-jobs';
import { applyContactEvent, CONTACT_EVENTS, contactPayload } from './contacts.ts';
import {
  type ApplyOutcome,
  addOwnItem,
  applyItem,
  type InboxChannel,
  recordProjection,
  relinkThread,
  removeItem,
  removeThread,
} from './projection.ts';
import type { InboxTrx } from './scope.ts';
import { CALLS_PATTERNS, callsItem, callsTarget, readCallsRecord } from './sources/calls.ts';
import { CHAT_PATTERNS, chatHandoffItem, chatMessageItem, chatThread } from './sources/chat.ts';
import {
  failedReply,
  MESSAGING_PATTERNS,
  type MessagingModule,
  messagingItem,
  messagingThread,
} from './sources/messaging.ts';

type Handler = (tx: AnyTransaction, trx: InboxTrx, event: VoiceEvent) => Promise<ApplyOutcome | 'ignored'>;

function counted(handler: Handler) {
  return async (trx: unknown, event: VoiceEvent, context: { tx: AnyTransaction }) => {
    // Every inbox row is an organization's: an event outside any organization has nothing to show.
    const outcome = orgOf(context.tx) === null ? 'ignored' : await handler(context.tx, trx as InboxTrx, event);
    await recordProjection(context.tx, event, outcome);
  };
}

const at = (event: VoiceEvent): Date => new Date(event.occurredAt);

/** calls: a call, a voicemail and a message taken on a call are items; a deleted call goes. */
export async function applyCallsEvent(
  tx: AnyTransaction,
  trx: InboxTrx,
  event: VoiceEvent,
): Promise<ApplyOutcome | 'ignored'> {
  const target = callsTarget(event.type, event.payload);
  if (target === null) return 'ignored';
  if ('deleted' in target) {
    await removeItem(tx, trx, 'calls', target.deleted);
    return 'applied';
  }
  const record = await readCallsRecord(tx, target.kind, target.id);
  // Gone since: its deletion event, if any, follows.
  if (record === null) return 'ignored';
  return applyItem(tx, trx, callsItem(record), at(event));
}

/** The channel the inbox already shows a thread's items in. */
async function threadChannel(trx: InboxTrx, module: string, threadId: string): Promise<InboxChannel | null> {
  const row = await trx
    .selectFrom('inbox.items')
    .select('channel')
    .where('source_module', '=', module)
    .where('source_thread_id', '=', threadId)
    .orderBy('occurred_at')
    .executeTakeFirst();
  return (row?.channel as InboxChannel | undefined) ?? null;
}

/** chat: messages and hand-offs are items; a conversation's contact moves its items; a deleted one, or a deleted hand-off, goes. */
export async function applyChatEvent(
  tx: AnyTransaction,
  trx: InboxTrx,
  event: VoiceEvent,
): Promise<ApplyOutcome | 'ignored'> {
  const payload = event.payload;
  switch (event.type) {
    case 'chat.conversation.started.v1':
    case 'chat.conversation.updated.v1': {
      const thread = chatThread(payload);
      if (thread === null) return 'ignored';
      await relinkThread(tx, trx, 'chat', thread.conversationId, thread.contactId, thread.identities);
      return 'applied';
    }
    case 'chat.conversation.deleted.v1': {
      const thread = chatThread(payload);
      if (thread === null) return 'ignored';
      await removeThread(tx, trx, 'chat', thread.conversationId);
      return 'applied';
    }
    case 'chat.chat_message.created.v1':
    case 'chat.chat_message.updated.v1': {
      const item = chatMessageItem(payload, event.aggregateVersion);
      return item === null ? 'ignored' : applyItem(tx, trx, item, at(event));
    }
    case 'chat.handoff.requested.v1':
    case 'chat.handoff.handled.v1': {
      const conversation = typeof payload.conversation_id === 'string' ? payload.conversation_id : null;
      const known = conversation === null ? null : await threadChannel(trx, 'chat', conversation);
      const item = chatHandoffItem(payload, event.aggregateVersion, known);
      return item === null ? 'ignored' : applyItem(tx, trx, item, at(event));
    }
    case 'chat.handoff.deleted.v1': {
      // Deleted with its conversation (the conversation's own event takes the thread too) or by the
      // retention purge of hand-offs, which leaves the conversation.
      const handoffId = typeof payload.handoff_id === 'string' ? payload.handoff_id : null;
      if (handoffId === null) return 'ignored';
      await removeItem(tx, trx, 'chat', handoffId);
      return 'applied';
    }
    case 'chat.reply.failed.v1':
      return applyFailedReply(tx, trx, 'chat', event);
    default:
      return 'ignored';
  }
}

async function applyFailedReply(
  tx: AnyTransaction,
  trx: InboxTrx,
  module: 'sms' | 'email' | 'chat',
  event: VoiceEvent,
): Promise<ApplyOutcome | 'ignored'> {
  const failed = failedReply(event.payload);
  if (failed === null || failed.conversationId === null) return 'ignored';
  const id = await addOwnItem(tx, trx, {
    conversationId: failed.conversationId,
    sourceModule: module,
    sourceId: `reply:${failed.replyId}`,
    channel: 'system',
    kind: 'activity',
    authorKind: 'system',
    authorId: null,
    preview: `A reply could not be sent: ${failed.message}`,
    delivery: 'failed',
    at: at(event),
  });
  return id === null ? 'ignored' : 'applied';
}

/** sms and email: messages are items; a thread's contact moves its items; deletions take them away. */
export function messagingHandler(module: MessagingModule): Handler {
  return async (tx, trx, event) => {
    const payload = event.payload;
    const verb = event.type.slice(module.length + 1, -'.v1'.length);
    switch (verb) {
      case 'message.received':
      case 'message.queued':
      case 'message.updated': {
        const item = messagingItem(module, payload, event.aggregateVersion);
        return item === null ? 'ignored' : applyItem(tx, trx, item, at(event));
      }
      case 'message.deleted': {
        const id = typeof payload.message_id === 'string' ? payload.message_id : null;
        if (id === null) return 'ignored';
        await removeItem(tx, trx, module, id);
        return 'applied';
      }
      case 'thread.updated': {
        const thread = messagingThread(module, payload);
        if (thread === null) return 'ignored';
        await relinkThread(tx, trx, module, thread.threadId, thread.contactId, thread.identities);
        return 'applied';
      }
      case 'thread.deleted': {
        const thread = messagingThread(module, payload);
        if (thread === null) return 'ignored';
        await removeThread(tx, trx, module, thread.threadId);
        return 'applied';
      }
      case 'reply.failed':
        return applyFailedReply(tx, trx, module, event);
      default:
        return 'ignored';
    }
  };
}

export const inboxCallsConsumer = defineConsumer({
  consumer: 'inbox_calls',
  module: 'inbox',
  patterns: CALLS_PATTERNS,
  handle: counted(applyCallsEvent),
});

export const inboxChatConsumer = defineConsumer({
  consumer: 'inbox_chat',
  module: 'inbox',
  patterns: [...CHAT_PATTERNS, 'chat.reply.failed.v1'],
  handle: counted(applyChatEvent),
});

export const inboxSmsConsumer = defineConsumer({
  consumer: 'inbox_sms',
  module: 'inbox',
  patterns: MESSAGING_PATTERNS.sms,
  handle: counted(messagingHandler('sms')),
});

export const inboxEmailConsumer = defineConsumer({
  consumer: 'inbox_email',
  module: 'inbox',
  patterns: MESSAGING_PATTERNS.email,
  handle: counted(messagingHandler('email')),
});

export const inboxContactsConsumer = defineConsumer({
  consumer: 'inbox_contacts',
  module: 'inbox',
  patterns: CONTACT_EVENTS,
  handle: counted(async (tx, trx, event) => {
    await applyContactEvent(tx, trx, contactPayload(event.payload));
    return 'applied';
  }),
});

export const consumers = [
  inboxCallsConsumer,
  inboxChatConsumer,
  inboxSmsConsumer,
  inboxEmailConsumer,
  inboxContactsConsumer,
];

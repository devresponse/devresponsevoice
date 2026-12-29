// Chat in the inbox (modules/chat/service/src/events.ts): every message of a chat conversation is an
// item of the conversation's channel (`chat` for a website chat, `telegram`, `whatsapp`), and what a
// visitor left for the team (a hand-off) an item that waits until somebody handles it. Chat's events
// carry what an item needs, so nothing of chat's is read. The thread is the chat conversation.
//
// Hand-offs reach chat.outbox two ways: chat's own team.ts emits the full payload (identities, text
// preview, `occurred_at`, `version`); calls/messages, which writes the hand-offs a visitor leaves
// through MessageService and marks any of them handled from /v1/messages, emits only IDs and flags.
// The second kind keeps the item where it is, at its first time, and never says the thread's contact.

import { emailNorm, type Identity, identitiesFrom } from '../identity.ts';
import type { Delivery, InboxChannel, ItemInput } from '../projection.ts';

export const CHAT_PATTERNS = [
  'chat.conversation.started.v1',
  'chat.conversation.updated.v1',
  'chat.conversation.deleted.v1',
  'chat.chat_message.created.v1',
  'chat.chat_message.updated.v1',
  'chat.handoff.requested.v1',
  'chat.handoff.handled.v1',
  'chat.handoff.deleted.v1',
] as const;

type Payload = Record<string, unknown>;

const str = (payload: Payload, key: string): string | null => {
  const value = payload[key];
  return typeof value === 'string' && value !== '' ? value : null;
};

const num = (payload: Payload, key: string): number | null => {
  const value = payload[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return null;
};

const date = (payload: Payload, key: string): Date | null => {
  const value = str(payload, key);
  if (value === null) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
};

/** The inbox channel of a chat conversation's channel. */
export function chatChannel(channel: string | null): InboxChannel {
  if (channel === 'telegram' || channel === 'whatsapp') return channel;
  return 'chat';
}

function deliveryOf(delivery: string | null): Delivery | null {
  if (delivery === 'waiting') return 'pending';
  if (delivery === 'sent') return 'sent';
  if (delivery === 'failed') return 'failed';
  return null;
}

/** The visitor's identities in a chat payload, with the website visitor's own key as a last resort. */
export function chatIdentities(payload: Payload): Identity[] {
  const listed = identitiesFrom(payload.identities);
  if (listed.length > 0) return listed;
  const conversation = str(payload, 'conversation_id');
  return conversation === null ? [] : [{ kind: 'chat_visitor', value: conversation }];
}

export interface ChatThread {
  conversationId: string;
  contactId: string | null;
  identities: Identity[];
}

/** A conversation event's thread and contact. */
export function chatThread(payload: Payload): ChatThread | null {
  const conversationId = str(payload, 'conversation_id');
  if (conversationId === null) return null;
  return { conversationId, contactId: str(payload, 'contact_id'), identities: chatIdentities(payload) };
}

/** The item of a chat.chat_message.*.v1 event. */
export function chatMessageItem(payload: Payload, aggregateVersion: number): ItemInput | null {
  const messageId = str(payload, 'message_id');
  const conversationId = str(payload, 'conversation_id');
  if (messageId === null || conversationId === null) return null;
  const sender = str(payload, 'sender');
  const visitor = sender === 'visitor';
  return {
    sourceModule: 'chat',
    sourceId: messageId,
    sourceThreadId: conversationId,
    sourceVersion: num(payload, 'version') ?? aggregateVersion,
    occurredAt: date(payload, 'occurred_at'),
    channel: chatChannel(str(payload, 'channel')),
    kind: visitor ? 'incoming' : 'outgoing',
    authorKind: visitor ? 'contact' : sender === 'staff' ? 'staff' : 'agent',
    authorId: str(payload, 'author_id'),
    preview: str(payload, 'text_preview'),
    delivery: visitor ? null : deliveryOf(str(payload, 'delivery')),
    contactId: str(payload, 'contact_id'),
    contactKnown: 'contact_id' in payload,
    identities: chatIdentities(payload),
  };
}

/**
 * The item of a chat.handoff.*.v1 event. `channel` is the thread's, when the inbox knows it already
 * (the short payload doesn't say).
 */
export function chatHandoffItem(
  payload: Payload,
  aggregateVersion: number,
  knownChannel: InboxChannel | null,
): ItemInput | null {
  const handoffId = str(payload, 'handoff_id');
  const conversationId = str(payload, 'conversation_id');
  if (handoffId === null || conversationId === null) return null;
  const full = 'identities' in payload;
  const handled = payload.handled === true || str(payload, 'handled_at') !== null;
  const phone = str(payload, 'phone');
  const email = emailNorm(str(payload, 'email'));
  const reach = [phone, email].filter((one) => one !== null).join(', ');
  const text = str(payload, 'text_preview');
  return {
    sourceModule: 'chat',
    sourceId: handoffId,
    sourceThreadId: conversationId,
    sourceVersion: num(payload, 'version') ?? aggregateVersion,
    occurredAt: date(payload, 'occurred_at'),
    channel: str(payload, 'channel') === null ? (knownChannel ?? 'chat') : chatChannel(str(payload, 'channel')),
    kind: 'incoming',
    authorKind: 'contact',
    authorName: str(payload, 'name'),
    subject: payload.urgent === true ? 'Urgent request for the team' : 'Request for the team',
    preview: text ?? (reach === '' ? 'The visitor asked the team to get back to them.' : `Reach them at ${reach}.`),
    searchText: [text, reach].filter((one) => one !== null && one !== '').join(' ') || null,
    needsAction: !handled,
    contactId: str(payload, 'contact_id'),
    contactKnown: full,
    identities: full ? chatIdentities(payload) : [{ kind: 'chat_visitor', value: conversationId }],
  };
}

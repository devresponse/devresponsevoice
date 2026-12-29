// SMS and email in the inbox. Their events share one shape (the channels brief): every message event
// carries `{message_id, thread_id, contact_id, direction: incoming|outgoing, from, to, preview,
// occurred_at, version, status?, reply_id?}`, email adds `subject` and the counterpart's
// `identities`. Each message is an item of its channel, in its thread (`thread_id`); a thread event
// says the thread's contact; a deleted message or thread takes its items away; a reply the channel
// could not write (`<module>.reply.failed.v1`) shows in the conversation as a failed activity.

import { emailNorm, type Identity, identitiesFrom, phoneNorm } from '../identity.ts';
import type { AuthorKind, Delivery, ItemInput } from '../projection.ts';

export type MessagingModule = 'sms' | 'email';

export const MESSAGING_PATTERNS = {
  sms: [
    'sms.message.received.v1',
    'sms.message.queued.v1',
    'sms.message.updated.v1',
    'sms.message.deleted.v1',
    'sms.thread.updated.v1',
    'sms.thread.deleted.v1',
    'sms.reply.failed.v1',
  ],
  email: [
    'email.message.received.v1',
    'email.message.queued.v1',
    'email.message.updated.v1',
    'email.message.deleted.v1',
    'email.thread.updated.v1',
    'email.thread.deleted.v1',
    'email.reply.failed.v1',
  ],
} as const;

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

/** A channel's status as the inbox shows delivery; null for a received message. */
export function deliveryOf(status: string | null, incoming: boolean): Delivery | null {
  if (incoming || status === null) return null;
  switch (status) {
    case 'delivered':
    case 'read':
    case 'opened':
      return 'delivered';
    case 'sent':
      return 'sent';
    case 'failed':
    case 'undelivered':
    case 'bounced':
    case 'rejected':
    case 'complained':
    case 'canceled':
    case 'cancelled':
      return 'failed';
    default:
      return 'pending';
  }
}

/** Who sent an outgoing message: the team (a reply from the inbox or a person), the agent, or Voice. */
function senderOf(payload: Payload): AuthorKind {
  if (str(payload, 'reply_id') !== null) return 'staff';
  const sentBy = payload.sent_by;
  const kind =
    typeof sentBy === 'object' && sentBy !== null
      ? (sentBy as Record<string, unknown>).kind
      : (payload.sent_by_kind ?? null);
  if (kind === 'agent' || kind === 'ai') return 'agent';
  if (kind === 'user' || kind === 'staff' || kind === 'session' || kind === 'api_key') return 'staff';
  return 'system';
}

function authorIdOf(payload: Payload): string | null {
  const sentBy = payload.sent_by;
  if (typeof sentBy === 'object' && sentBy !== null) {
    const id = (sentBy as Record<string, unknown>).id;
    return typeof id === 'string' ? id : null;
  }
  return str(payload, 'sent_by_id');
}

/** The other party's identities: the listed ones, else the counterpart's number or address. */
export function messagingIdentities(module: MessagingModule, payload: Payload): Identity[] {
  const listed = identitiesFrom(payload.identities);
  if (listed.length > 0) return listed;
  const incoming = str(payload, 'direction') !== 'outgoing';
  const candidates = [
    str(payload, 'counterpart'),
    str(payload, 'other_number'),
    incoming ? str(payload, 'from') : str(payload, 'to'),
  ];
  for (const raw of candidates) {
    if (module === 'sms') {
      const phone = phoneNorm(raw);
      if (phone !== null) return [{ kind: 'phone', value: phone }];
    } else {
      const email = emailNorm(raw);
      if (email !== null) return [{ kind: 'email', value: email }];
    }
  }
  return [];
}

/** The item of a `<module>.message.received|queued|updated.v1` event. */
export function messagingItem(module: MessagingModule, payload: Payload, aggregateVersion: number): ItemInput | null {
  const messageId = str(payload, 'message_id');
  const threadId = str(payload, 'thread_id');
  if (messageId === null || threadId === null) return null;
  const incoming = str(payload, 'direction') !== 'outgoing';
  const subject = module === 'email' ? str(payload, 'subject') : null;
  const preview = str(payload, 'preview');
  return {
    sourceModule: module,
    sourceId: messageId,
    sourceThreadId: threadId,
    sourceVersion: num(payload, 'version') ?? aggregateVersion,
    occurredAt: date(payload, 'occurred_at'),
    channel: module,
    kind: incoming ? 'incoming' : 'outgoing',
    authorKind: incoming ? 'contact' : senderOf(payload),
    authorId: incoming ? null : authorIdOf(payload),
    authorName: incoming ? str(payload, 'from_name') : null,
    subject,
    preview,
    searchText: [subject, preview].filter((one) => one !== null).join(' ') || null,
    delivery: deliveryOf(str(payload, 'status'), incoming),
    attachments: payload.has_attachments === true ? [{ kind: 'attachments', in: `${module}:${messageId}` }] : [],
    contactId: str(payload, 'contact_id'),
    contactKnown: 'contact_id' in payload,
    identities: messagingIdentities(module, payload),
  };
}

/** A thread event's thread, contact and identities. */
export function messagingThread(
  module: MessagingModule,
  payload: Payload,
): { threadId: string; contactId: string | null; identities: Identity[] } | null {
  const threadId = str(payload, 'thread_id');
  if (threadId === null) return null;
  return { threadId, contactId: str(payload, 'contact_id'), identities: messagingIdentities(module, payload) };
}

/** A failed reply's conversation, reply and reason. */
export function failedReply(
  payload: Payload,
): { replyId: string; conversationId: string | null; message: string } | null {
  const replyId = str(payload, 'reply_id');
  if (replyId === null) return null;
  return {
    replyId,
    conversationId: str(payload, 'conversation_id'),
    message: str(payload, 'message') ?? str(payload, 'code') ?? 'The reply could not be sent.',
  };
}

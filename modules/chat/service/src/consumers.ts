// The core events the chat module applies (packages/jobs relay.ts; db/README.md, "Events"). They take
// the place of the old trigger on `contacts`, which can't reach into another module: a contact created,
// given another number or address, merged or deleted sets, moves or clears chat.conversations.contact_id
// (contacts.ts).

import { defineConsumer } from '@devresponse/voice-jobs';
import { contactPayload, relinkConversations } from './contacts.ts';
import type { ChatTrx } from './scope.ts';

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

export const consumers = [chatContactsConsumer];

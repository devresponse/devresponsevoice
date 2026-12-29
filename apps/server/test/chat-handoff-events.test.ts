// A chat visitor's message is a hand-off in the chat module's tables, written by calls/messages (it
// is the message the agent takes) and by the chat module (its own API marks it handled). Each writes
// the chat module's hand-off events, and a module may not import another (AGENTS.md rule 3), so
// calls/messages repeats the chat module's builder. This holds the two to the same event for the same
// row, so the inbox shows a hand-off the same way whichever module changed it.

import { CHAT_HANDOFF_EVENTS, type ChatHandoffEventRow, chatHandoffEvent } from '@devresponse/voice-calls-messages';
import { CHAT_EVENTS, type HandoffEventRow, handoffEvent } from '@devresponse/voice-chat';
import { describe, expect, it } from '@devresponse/voice-testing';

const BASE = {
  id: 'chc_cross_1',
  org_id: 'org_cross',
  contact_id: 'con_cross_1',
  handoff_id: 'msg_cross_1',
  name: 'Visitor',
  phone: '+15145550111',
  email: 'Visitor@Example.test',
  urgent: true,
  handled_by: null,
  created_at: new Date('2026-12-29T10:00:00Z'),
  version: '3',
};

const ROWS: Record<string, ChatHandoffEventRow> = {
  'a web visitor who left a number and an address': {
    ...BASE,
    channel: 'web',
    channel_conversation: null,
    visitor_phone: '+15145550111',
    visitor_email: ' Visitor@Example.test ',
    body: 'Please call me back.',
    handled_at: null,
  },
  'a Telegram visitor, handled, with a long message': {
    ...BASE,
    channel: 'telegram',
    channel_conversation: '777001',
    visitor_phone: null,
    visitor_email: null,
    body: '😀'.repeat(300),
    handled_at: new Date('2026-12-29T11:00:00Z'),
    handled_by: 'usr_cross',
  },
  'a WhatsApp visitor with only an empty address': {
    ...BASE,
    channel: 'whatsapp',
    channel_conversation: '15145550122',
    contact_id: null,
    visitor_phone: null,
    visitor_email: '   ',
    body: 'Hello',
    handled_at: null,
  },
};

describe('the chat hand-off events calls/messages writes', () => {
  it('names the same events as the chat module', () => {
    expect(CHAT_HANDOFF_EVENTS).toEqual({
      requested: CHAT_EVENTS.handoffRequested,
      handled: CHAT_EVENTS.handoffHandled,
      deleted: CHAT_EVENTS.handoffDeleted,
    });
  });

  for (const [name, row] of Object.entries(ROWS)) {
    it(`builds the chat module's event for ${name}`, () => {
      for (const type of Object.values(CHAT_HANDOFF_EVENTS)) {
        expect(chatHandoffEvent(type, row, 4)).toEqual(handoffEvent(type, row as unknown as HandoffEventRow, 4));
      }
    });
  }
});

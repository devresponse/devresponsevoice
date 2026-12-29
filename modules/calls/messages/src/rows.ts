// A message, whichever table holds it (contracts MessageSource): `call`, a message taken on a call
// (`calls.callback_requests`); `voicemail`, a voicemail the safety net recorded (`calls.voicemails`
// with source `safety_net`); `chat`, what a visitor left in a text chat (`chat.handoff_requests`, the
// chat module's, read through chat-handoffs.ts). Each source's row is read into this one shape, so
// the service, the list and the API answer them alike.

import {
  type MessageCallback,
  type MessageId,
  type MessageRecord,
  type MessageSource,
  voicemailMessageBody,
} from '@devresponse/voice-contracts';
import type { Selectable } from 'kysely';
import type { AllTables } from '@devresponse/voice-db';

export interface MessageRow {
  id: string;
  source: MessageSource;
  call_id: string | null;
  chat_conversation_id: string | null;
  from_number: string | null;
  name: string | null;
  callback_number: string | null;
  email: string | null;
  body: string;
  urgent: boolean;
  callback: MessageCallback;
  callback_task_id: string | null;
  handled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export type CallbackRequestRow = Selectable<AllTables['calls.callback_requests']>;
export type VoicemailRow = Selectable<AllTables['calls.voicemails']>;
export type HandoffRow = Selectable<AllTables['chat.handoff_requests']>;

export function callbackRow(row: CallbackRequestRow): MessageRow {
  return {
    id: row.id,
    source: 'call',
    call_id: row.call_id,
    chat_conversation_id: null,
    from_number: row.from_number,
    name: row.name,
    callback_number: row.callback_number,
    email: row.email,
    body: row.body,
    urgent: row.urgent,
    callback: row.callback as MessageCallback,
    callback_task_id: row.callback_task_id,
    handled_at: row.handled_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** A safety-net voicemail: its number is the number to call back, its body says how long it is. */
export function voicemailRow(row: VoicemailRow): MessageRow {
  return {
    id: row.id,
    source: 'voicemail',
    call_id: null,
    chat_conversation_id: null,
    from_number: row.from_number,
    name: null,
    callback_number: row.from_number,
    email: null,
    body: voicemailMessageBody(row.duration_seconds),
    urgent: false,
    callback: 'not_requested',
    callback_task_id: null,
    handled_at: row.handled_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** A chat's hand-off: its phone is the number to call back; the visitor's number is not verified. */
export function handoffRow(row: HandoffRow): MessageRow {
  return {
    id: row.id,
    source: 'chat',
    call_id: null,
    chat_conversation_id: row.conversation_id,
    from_number: null,
    name: row.name,
    callback_number: row.phone,
    email: row.email,
    body: row.body,
    urgent: row.urgent,
    callback: 'not_requested',
    callback_task_id: null,
    handled_at: row.handled_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function messageRecord(row: MessageRow): MessageRecord {
  return {
    id: row.id as MessageId,
    source: row.source,
    callId: row.call_id,
    conversationId: row.chat_conversation_id,
    from: row.from_number,
    name: row.name,
    callbackNumber: row.callback_number,
    email: row.email,
    body: row.body,
    urgent: row.urgent,
    callback: row.callback,
    callbackTaskId: row.callback_task_id,
    createdAt: row.created_at,
  };
}

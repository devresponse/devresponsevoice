// Calls in the inbox: each call, each voicemail and each message taken on a call (a callback request)
// is an item. The events calls emits say what changed but not who called: the public call events
// (calls.call.started/updated/ended/transfer_failed.v1) carry the call's ID and outcome, the
// internal ones (calls.voicemail.received/handled.v1, calls.callback.requested/handled.v1) IDs and
// flags. So the consumer reads the record the event names, as the calls module, in its transaction:
// `readCallsRecord` below is the one cross-module read of this package (brief rule 3, kind (b)). It
// reads one row by ID and writes nothing. Reading the row as it is now gives the item its current
// version, so a late event never overwrites a newer item.
//
// A call is its own thread (`source_thread_id` = the call's ID); its voicemail and its message share
// the call's thread when they have a call, else their own ID. Items group by the contact, else the
// other party's number (`phone:+1…`), else the call alone.

import { voicemailMessageBody } from '@devresponse/voice-contracts';
import { type AnyTransaction, inModule } from '@devresponse/voice-db';
import type { Identity } from '../identity.ts';
import { phoneNorm } from '../identity.ts';
import type { ItemInput } from '../projection.ts';

export type CallsRecordKind = 'call' | 'voicemail' | 'callback';

export interface CallRecord {
  kind: 'call';
  id: string;
  contact_id: string | null;
  direction: string;
  from_number: string | null;
  to_number: string;
  status: string;
  outcome: string | null;
  started_at: Date;
  answered_at: Date | null;
  ended_at: Date | null;
  billed_seconds: number;
  recording_key: string | null;
  summary: string | null;
  version: string;
  created_at: Date;
}

export interface VoicemailRecord {
  kind: 'voicemail';
  id: string;
  call_id: string | null;
  contact_id: string | null;
  source: string;
  from_number: string | null;
  recording_key: string | null;
  duration_seconds: number | null;
  transcript: string | null;
  received_at: Date;
  handled_at: Date | null;
  version: string;
  created_at: Date;
}

export interface CallbackRecord {
  kind: 'callback';
  id: string;
  call_id: string | null;
  contact_id: string | null;
  from_number: string | null;
  name: string | null;
  callback_number: string | null;
  body: string;
  urgent: boolean;
  callback: string;
  handled_at: Date | null;
  version: string;
  created_at: Date;
}

export type CallsRecord = CallRecord | VoicemailRecord | CallbackRecord;

/**
 * Kind (b): reads one record of the calls module by ID, as the calls module, nested in the inbox
 * consumer's transaction (row-level security keeps it to the event's organization). Null when it is
 * gone (deleted since the event).
 */
export async function readCallsRecord(
  tx: AnyTransaction,
  kind: CallsRecordKind,
  id: string,
): Promise<CallsRecord | null> {
  return inModule(tx, 'calls', async (db) => {
    if (kind === 'call') {
      const row = await db
        .selectFrom('calls.calls')
        .select([
          'id',
          'contact_id',
          'direction',
          'from_number',
          'to_number',
          'status',
          'outcome',
          'started_at',
          'answered_at',
          'ended_at',
          'billed_seconds',
          'recording_key',
          'summary',
          'version',
          'created_at',
        ])
        .where('id', '=', id)
        .executeTakeFirst();
      return row === undefined ? null : { kind, ...row };
    }
    if (kind === 'voicemail') {
      const row = await db
        .selectFrom('calls.voicemails')
        .select([
          'id',
          'call_id',
          'contact_id',
          'source',
          'from_number',
          'recording_key',
          'duration_seconds',
          'transcript',
          'received_at',
          'handled_at',
          'version',
          'created_at',
        ])
        .where('id', '=', id)
        .executeTakeFirst();
      return row === undefined ? null : { kind, ...row };
    }
    const row = await db
      .selectFrom('calls.callback_requests')
      .select([
        'id',
        'call_id',
        'contact_id',
        'from_number',
        'name',
        'callback_number',
        'body',
        'urgent',
        'callback',
        'handled_at',
        'version',
        'created_at',
      ])
      .where('id', '=', id)
      .executeTakeFirst();
    return row === undefined ? null : { kind, ...row };
  });
}

function phoneIdentities(...numbers: Array<string | null>): Identity[] {
  const out: Identity[] = [];
  for (const number of numbers) {
    const norm = phoneNorm(number);
    if (norm !== null && !out.some((one) => one.value === norm)) out.push({ kind: 'phone', value: norm });
  }
  return out;
}

const OUTCOME_WORDS: Record<string, string> = {
  completed: 'completed',
  transferred: 'transferred',
  no_answer: 'no answer',
  busy: 'busy',
  failed: 'failed',
  voicemail: 'voicemail',
  rejected: 'rejected',
  canceled: 'canceled',
  cancelled: 'cancelled',
};

/** 42 s, 3 min, 2 min 5 s. */
export function shortLength(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes === 0) return `${rest} s`;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

/** What the list shows for a call: its summary when the call left one, else what happened. */
export function callPreview(call: CallRecord): string {
  if (call.summary !== null && call.summary.trim() !== '') return call.summary;
  const lead = call.direction === 'outbound' ? 'Outbound call' : 'Inbound call';
  if (call.ended_at === null) return `${lead}, in progress`;
  const parts = [lead];
  const outcome = call.outcome ?? call.status;
  parts.push(OUTCOME_WORDS[outcome] ?? outcome.replaceAll('_', ' '));
  if (call.billed_seconds > 0) parts.push(shortLength(call.billed_seconds));
  return parts.join(', ');
}

/** The item for a call, voicemail or callback request as it is now. */
export function callsItem(record: CallsRecord): ItemInput {
  switch (record.kind) {
    case 'call': {
      const inbound = record.direction !== 'outbound';
      return {
        sourceModule: 'calls',
        sourceId: record.id,
        sourceThreadId: record.id,
        sourceVersion: Number(record.version),
        occurredAt: record.created_at,
        channel: 'call',
        kind: inbound ? 'incoming' : 'outgoing',
        authorKind: inbound ? 'contact' : 'agent',
        preview: callPreview(record),
        searchText: record.summary,
        bodyRef: `/v1/calls/${record.id}`,
        needsAction: false,
        contactId: record.contact_id,
        contactKnown: true,
        identities: phoneIdentities(inbound ? record.from_number : record.to_number),
      };
    }
    case 'voicemail':
      return {
        sourceModule: 'calls',
        sourceId: record.id,
        sourceThreadId: record.call_id ?? record.id,
        sourceVersion: Number(record.version),
        occurredAt: record.created_at,
        channel: 'voicemail',
        kind: 'incoming',
        authorKind: 'contact',
        preview: record.transcript ?? voicemailMessageBody(record.duration_seconds),
        searchText: record.transcript,
        bodyRef: record.recording_key === null ? null : `/v1/messages/${record.id}/recording`,
        // A safety-net voicemail is a message in /v1/messages, waiting until somebody handles it.
        needsAction: record.source === 'safety_net' && record.handled_at === null,
        contactId: record.contact_id,
        contactKnown: true,
        identities: phoneIdentities(record.from_number),
      };
    case 'callback':
      return {
        sourceModule: 'calls',
        sourceId: record.id,
        sourceThreadId: record.call_id ?? record.id,
        sourceVersion: Number(record.version),
        occurredAt: record.created_at,
        channel: 'call',
        kind: 'incoming',
        authorKind: 'contact',
        authorName: record.name,
        subject: record.urgent ? 'Urgent message' : 'Message',
        preview: record.body,
        searchText: record.body,
        needsAction: record.handled_at === null,
        contactId: record.contact_id,
        contactKnown: true,
        identities: phoneIdentities(record.callback_number, record.from_number),
      };
  }
}

/** Which record a calls event is about; null for an event the inbox doesn't project. */
export function callsTarget(
  type: string,
  payload: Record<string, unknown>,
): { kind: CallsRecordKind; id: string } | { deleted: string } | null {
  const id = (key: string): string | null => {
    const value = payload[key];
    return typeof value === 'string' && value !== '' ? value : null;
  };
  switch (type) {
    case 'calls.call.started.v1':
    case 'calls.call.updated.v1':
    case 'calls.call.ended.v1':
    case 'calls.call.transfer_failed.v1': {
      const callId = id('call_id');
      return callId === null ? null : { kind: 'call', id: callId };
    }
    case 'calls.call.deleted.v1': {
      const callId = id('call_id');
      return callId === null ? null : { deleted: callId };
    }
    case 'calls.voicemail.received.v1':
    case 'calls.voicemail.handled.v1': {
      const voicemailId = id('voicemail_id') ?? id('message_id');
      return voicemailId === null ? null : { kind: 'voicemail', id: voicemailId };
    }
    case 'calls.callback.requested.v1':
    case 'calls.callback.handled.v1': {
      const messageId = id('message_id');
      return messageId === null ? null : { kind: 'callback', id: messageId };
    }
    default:
      return null;
  }
}

export const CALLS_PATTERNS = [
  'calls.call.started.v1',
  'calls.call.updated.v1',
  'calls.call.ended.v1',
  'calls.call.transfer_failed.v1',
  'calls.call.deleted.v1',
  'calls.voicemail.received.v1',
  'calls.voicemail.handled.v1',
  'calls.callback.requested.v1',
  'calls.callback.handled.v1',
] as const;

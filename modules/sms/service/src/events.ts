// The sms module's own events (sms.outbox; db/README.md "Events"), which the inbox and billing follow.
// Every message event carries what the inbox projects: the message and thread IDs, the contact, the
// direction as the inbox says it (`incoming` / `outgoing`), both numbers, a preview of at most 280
// characters, when the text was made (never changes) and the row's version, its status and the inbox
// reply it answers. A verification code's body is stored masked, so no event carries a code.

import { type AnyTransaction, emit } from '@devresponse/voice-db';
import type { SmsTrx } from './scope.ts';

export const SMS_EVENTS = {
  threadUpdated: 'sms.thread.updated.v1',
  messageReceived: 'sms.message.received.v1',
  messageQueued: 'sms.message.queued.v1',
  messageUpdated: 'sms.message.updated.v1',
  messageDeleted: 'sms.message.deleted.v1',
} as const;

export type SmsMessageEvent =
  | typeof SMS_EVENTS.messageReceived
  | typeof SMS_EVENTS.messageQueued
  | typeof SMS_EVENTS.messageUpdated;

/** How many characters of a text an event carries. */
export const PREVIEW_CHARS = 280;

export function preview(body: string): string {
  const chars = [...body];
  return chars.length <= PREVIEW_CHARS ? body : chars.slice(0, PREVIEW_CHARS).join('');
}

/** A verification code text as stored: every digit shown as `•` (the code is its only digits). */
export function maskCode(body: string): string {
  return body.replace(/\p{Nd}/gu, '•');
}

/** `inbound`/`outbound` as stored, `incoming`/`outgoing` as the inbox and the API say it. */
export function directionOf(stored: string): 'incoming' | 'outgoing' {
  return stored === 'inbound' ? 'incoming' : 'outgoing';
}

/** Emits a message event with the message and its thread as they are now. Inside the sms module. */
export async function emitMessage(tx: AnyTransaction, trx: SmsTrx, type: SmsMessageEvent, id: string): Promise<void> {
  const row = await trx
    .selectFrom('sms.messages as m')
    .innerJoin('sms.threads as t', (join) => join.onRef('t.org_id', '=', 'm.org_id').onRef('t.id', '=', 'm.thread_id'))
    .leftJoin('core.phone_numbers as n', (join) =>
      join.onRef('n.org_id', '=', 't.org_id').onRef('n.id', '=', 't.phone_number_id'),
    )
    .select([
      'm.id',
      'm.org_id',
      'm.thread_id',
      'm.direction',
      'm.body',
      'm.status',
      'm.error_code',
      'm.segments',
      'm.purpose',
      'm.source_module',
      'm.source_id',
      'm.sent_by_kind',
      'm.sent_by_id',
      'm.occurred_at',
      'm.status_at',
      'm.version',
      't.contact_id',
      't.other_e164',
      't.phone_number_id',
      'n.e164 as number',
    ])
    .where('m.id', '=', id)
    .executeTakeFirst();
  if (row === undefined) return;
  const incoming = row.direction === 'inbound';
  await emit(tx, {
    type,
    aggregateType: 'sms_message',
    aggregateId: row.id,
    aggregateVersion: row.version,
    orgId: row.org_id,
    payload: {
      message_id: row.id,
      thread_id: row.thread_id,
      contact_id: row.contact_id,
      phone_number_id: row.phone_number_id,
      direction: directionOf(row.direction),
      from: incoming ? row.other_e164 : row.number,
      to: incoming ? row.number : row.other_e164,
      preview: preview(row.body),
      status: row.status,
      error_code: row.error_code,
      segments: row.segments,
      purpose: row.purpose,
      sent_by: row.sent_by_kind === null ? null : { kind: row.sent_by_kind, id: row.sent_by_id },
      reply_id: row.source_module === 'inbox' ? row.source_id : null,
      occurred_at: row.occurred_at.toISOString(),
      status_at: row.status_at.toISOString(),
      version: Number(row.version),
    },
  });
}

/** Emits `sms.thread.updated.v1` with the thread as it is now. Inside the sms module. */
export async function emitThread(tx: AnyTransaction, trx: SmsTrx, id: string): Promise<void> {
  const row = await trx
    .selectFrom('sms.threads as t')
    .leftJoin('core.phone_numbers as n', (join) =>
      join.onRef('n.org_id', '=', 't.org_id').onRef('n.id', '=', 't.phone_number_id'),
    )
    .select([
      't.id',
      't.org_id',
      't.phone_number_id',
      't.other_e164',
      't.contact_id',
      't.last_message_at',
      't.opted_out_at',
      't.created_at',
      't.version',
      'n.e164 as number',
    ])
    .where('t.id', '=', id)
    .executeTakeFirst();
  if (row === undefined) return;
  await emit(tx, {
    type: SMS_EVENTS.threadUpdated,
    aggregateType: 'sms_thread',
    aggregateId: row.id,
    aggregateVersion: row.version,
    orgId: row.org_id,
    payload: {
      thread_id: row.id,
      contact_id: row.contact_id,
      phone_number_id: row.phone_number_id,
      number: row.number,
      other_number: row.other_e164,
      last_message_at: row.last_message_at.toISOString(),
      opted_out_at: row.opted_out_at?.toISOString() ?? null,
      occurred_at: row.created_at.toISOString(),
      version: Number(row.version),
    },
  });
}

/** Emits `sms.message.deleted.v1` for a message the retention purge deleted. Inside the sms module. */
export async function emitDeleted(
  tx: AnyTransaction,
  row: { id: string; org_id: string; thread_id: string; occurred_at: Date; version: string | number },
): Promise<void> {
  await emit(tx, {
    type: SMS_EVENTS.messageDeleted,
    aggregateType: 'sms_message',
    aggregateId: row.id,
    aggregateVersion: row.version,
    orgId: row.org_id,
    payload: {
      message_id: row.id,
      thread_id: row.thread_id,
      occurred_at: row.occurred_at.toISOString(),
      version: Number(row.version),
    },
  });
}

// The message endpoints' reads and writes (design 10.4 "Messages"; api-kit catalog `listMessages`,
// `patchMessage`): staff list messages, newest first, and mark them handled or new again. A message
// is `handled` once `handled_at` is set; marking it handled again keeps the first time.

import {
  DomainError,
  type MessageCallback,
  type MessageId,
  type MessageSource,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { orgDb, type VoiceDatabase } from '@devresponse/voice-db';
import { type Selectable, sql } from 'kysely';
import type { AppointmentTables, MessagesTable } from './tables.ts';

type Db = AppointmentTables & VoiceDatabase;

export type MessageStatus = 'new' | 'handled';

/** A message as the API answers it (MessageSchema). */
export interface MessageJson {
  id: string;
  source: MessageSource;
  call_id: string | null;
  chat_conversation_id: string | null;
  from: string | null;
  name: string | null;
  callback_number: string | null;
  email: string | null;
  body: string;
  urgent: boolean;
  callback: MessageCallback;
  callback_task_id: string | null;
  status: MessageStatus;
  created_at: string;
  updated_at: string;
}

export function messageJson(row: Selectable<MessagesTable>): MessageJson {
  return {
    id: row.id,
    source: row.source as MessageSource,
    call_id: row.call_id,
    chat_conversation_id: row.chat_conversation_id,
    from: row.from_number,
    name: row.name,
    callback_number: row.callback_number,
    email: row.email,
    body: row.body,
    urgent: row.urgent,
    callback: row.callback as MessageCallback,
    callback_task_id: row.callback_task_id,
    status: row.handled_at === null ? 'new' : 'handled',
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/**
 * Where a page of messages ends: the last message's creation time, to the microsecond as Postgres
 * keeps it (a Date would cut it to the millisecond and skip or repeat rows), and its ID.
 */
export interface MessagePosition {
  createdAt: string;
  id: string;
}

/** A page of the organization's messages, newest first (`GET /v1/messages`). */
export async function listMessages(
  tx: OrgTransaction,
  query: { status?: MessageStatus; urgent?: boolean; limit: number; after?: MessagePosition },
): Promise<{ items: MessageJson[]; next: MessagePosition | null }> {
  let select = orgDb<Db>(tx)
    .selectFrom('messages')
    .selectAll()
    .select(sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('position'))
    .where('org_id', '=', tx.orgId);
  if (query.status === 'new') select = select.where('handled_at', 'is', null);
  if (query.status === 'handled') select = select.where('handled_at', 'is not', null);
  if (query.urgent !== undefined) select = select.where('urgent', '=', query.urgent);
  const after = query.after;
  if (after !== undefined) {
    select = select.where((eb) =>
      eb.or([
        eb('created_at', '<', sql<Date>`${after.createdAt}::timestamptz`),
        eb.and([eb('created_at', '=', sql<Date>`${after.createdAt}::timestamptz`), eb('id', '<', after.id)]),
      ]),
    );
  }
  const rows = await select
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(query.limit + 1)
    .execute();
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(messageJson),
    next: rows.length > query.limit && last !== undefined ? { createdAt: last.position, id: last.id } : null,
  };
}

/** The message as the API answers it, or `not_found`; `lock` takes the row for an update. */
export async function requireMessage(tx: OrgTransaction, id: MessageId, lock = false): Promise<MessageJson> {
  let select = orgDb<Db>(tx).selectFrom('messages').selectAll().where('org_id', '=', tx.orgId).where('id', '=', id);
  if (lock) select = select.forUpdate();
  const row = await select.executeTakeFirst();
  if (row === undefined) throw new DomainError('not_found', 'There is no such message.');
  return messageJson(row);
}

/** Marks the message handled (keeping the first time it was) or new again (`PATCH /v1/messages/{id}`). */
export async function setMessageStatus(
  tx: OrgTransaction,
  id: MessageId,
  status: MessageStatus,
  now: Date,
): Promise<MessageJson> {
  const current = await requireMessage(tx, id, true);
  if (current.status === status) return current;
  const row = await orgDb<Db>(tx)
    .updateTable('messages')
    .set({ handled_at: status === 'handled' ? now : null })
    .where('org_id', '=', tx.orgId)
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  return messageJson(row);
}

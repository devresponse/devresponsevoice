// The message endpoints' reads and writes (design 10.4 "Messages"; api-kit catalog `listMessages`,
// `patchMessage`): staff list messages, newest first, and mark them handled or new again. A message
// is `handled` once `handled_at` is set; marking it handled again keeps the first time.
//
// The list is three tables', merged in one order (created_at, then ID, both descending): the calls
// module's messages taken on calls (`calls.callback_requests`) and safety-net voicemails
// (`calls.voicemails`, source `safety_net`, once imported: each row is one message), and the chat module's hand-offs, read through
// chat-handoffs.ts. Each is read up to the page's size past the cursor, so the merge is exact.
// Marking one handled emits its table's event: calls.callback.handled.v1, calls.voicemail.handled.v1,
// or (as the chat module) chat.handoff.handled.v1. Every function runs as the calls module (db.ts).

import {
  DomainError,
  type MessageCallback,
  type MessageId,
  type MessageSource,
  type OrgTransaction,
} from '@devresponse/voice-contracts';
import { emit } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { listChatHandoffs, setChatHandoffHandled } from './chat-handoffs.ts';
import { callsDb } from './db.ts';
import { findMessage } from './messages.ts';
import { callbackRow, handoffRow, type MessageRow, voicemailRow } from './rows.ts';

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

export function messageJson(row: MessageRow): MessageJson {
  return {
    id: row.id,
    source: row.source,
    call_id: row.call_id,
    chat_conversation_id: row.chat_conversation_id,
    from: row.from_number,
    name: row.name,
    callback_number: row.callback_number,
    email: row.email,
    body: row.body,
    urgent: row.urgent,
    callback: row.callback,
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

const POSITION = sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** A page of the organization's messages, newest first (`GET /v1/messages`). */
export async function listMessages(
  tx: OrgTransaction,
  query: { status?: MessageStatus; urgent?: boolean; limit: number; after?: MessagePosition },
): Promise<{ items: MessageJson[]; next: MessagePosition | null }> {
  const db = callsDb(tx);
  const take = query.limit + 1;
  const handled = query.status === undefined ? undefined : query.status === 'handled';
  const after = query.after;
  let callbacks = db
    .selectFrom('calls.callback_requests')
    .selectAll()
    .select(POSITION.as('position'))
    .where('org_id', '=', tx.orgId);
  if (handled === false) callbacks = callbacks.where('handled_at', 'is', null);
  if (handled === true) callbacks = callbacks.where('handled_at', 'is not', null);
  if (query.urgent !== undefined) callbacks = callbacks.where('urgent', '=', query.urgent);
  if (after !== undefined) {
    callbacks = callbacks.where((eb) =>
      eb.or([
        eb('created_at', '<', sql<Date>`${after.createdAt}::timestamptz`),
        eb.and([eb('created_at', '=', sql<Date>`${after.createdAt}::timestamptz`), eb('id', '<', after.id)]),
      ]),
    );
  }
  const taken = await callbacks.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(take).execute();

  // A safety-net voicemail is never urgent.
  let recorded: Awaited<ReturnType<typeof readVoicemails>> = [];
  if (query.urgent !== true) recorded = await readVoicemails(tx, { handled, take, after });

  const handoffs = await listChatHandoffs(tx, {
    ...(handled === undefined ? {} : { handled }),
    ...(query.urgent === undefined ? {} : { urgent: query.urgent }),
    limit: take,
    ...(after === undefined ? {} : { after }),
  });

  const merged: { row: MessageRow; position: string }[] = [
    ...taken.map((row) => ({ row: callbackRow(row), position: row.position })),
    ...recorded.map((row) => ({ row: voicemailRow(row), position: row.position })),
    ...handoffs.map((row) => ({ row: handoffRow(row), position: row.position })),
  ];
  // The positions are fixed-width UTC times, so they sort as text.
  merged.sort((a, b) =>
    a.position === b.position ? compareDesc(a.row.id, b.row.id) : compareDesc(a.position, b.position),
  );
  const page = merged.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((entry) => messageJson(entry.row)),
    next: merged.length > query.limit && last !== undefined ? { createdAt: last.position, id: last.row.id } : null,
  };
}

function compareDesc(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? 1 : -1;
}

async function readVoicemails(
  tx: OrgTransaction,
  query: { handled: boolean | undefined; take: number; after: MessagePosition | undefined },
) {
  let select = callsDb(tx)
    .selectFrom('calls.voicemails')
    .selectAll()
    .select(POSITION.as('position'))
    .where('org_id', '=', tx.orgId)
    .where('source', '=', 'safety_net')
    // A row the safety net is still importing isn't a message yet.
    .where('imported_at', 'is not', null);
  if (query.handled === false) select = select.where('handled_at', 'is', null);
  if (query.handled === true) select = select.where('handled_at', 'is not', null);
  const after = query.after;
  if (after !== undefined) {
    select = select.where((eb) =>
      eb.or([
        eb('created_at', '<', sql<Date>`${after.createdAt}::timestamptz`),
        eb.and([eb('created_at', '=', sql<Date>`${after.createdAt}::timestamptz`), eb('id', '<', after.id)]),
      ]),
    );
  }
  return select.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(query.take).execute();
}

/** The message as the API answers it, or `not_found`; `lock` takes the row for an update. */
export async function requireMessage(tx: OrgTransaction, id: MessageId, lock = false): Promise<MessageJson> {
  const row = await findMessage(tx, id, lock);
  if (row === null) throw new DomainError('not_found', 'There is no such message.');
  return messageJson(row);
}

/** Marks the message handled (keeping the first time it was) or new again (`PATCH /v1/messages/{id}`). */
export async function setMessageStatus(
  tx: OrgTransaction,
  id: MessageId,
  status: MessageStatus,
  now: Date,
): Promise<MessageJson> {
  const current = await findMessage(tx, id, true);
  if (current === null) throw new DomainError('not_found', 'There is no such message.');
  if ((current.handled_at === null ? 'new' : 'handled') === status) return messageJson(current);
  const handledAt = status === 'handled' ? now : null;
  const db = callsDb(tx);
  if (current.source === 'call') {
    const row = await db
      .updateTable('calls.callback_requests')
      .set({ handled_at: handledAt })
      .where('org_id', '=', tx.orgId)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await emit(tx, {
      type: 'calls.callback.handled.v1',
      aggregateType: 'callback_request',
      aggregateId: row.id,
      aggregateVersion: Number(row.version),
      payload: {
        message_id: row.id,
        call_id: row.call_id,
        handled_at: row.handled_at === null ? null : row.handled_at.toISOString(),
      },
    });
    return messageJson(callbackRow(row));
  }
  if (current.source === 'voicemail') {
    const row = await db
      .updateTable('calls.voicemails')
      .set({ handled_at: handledAt })
      .where('org_id', '=', tx.orgId)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await emit(tx, {
      type: 'calls.voicemail.handled.v1',
      aggregateType: 'voicemail',
      aggregateId: row.id,
      aggregateVersion: Number(row.version),
      payload: {
        voicemail_id: row.id,
        source: row.source,
        handled_at: row.handled_at === null ? null : row.handled_at.toISOString(),
      },
    });
    return messageJson(voicemailRow(row));
  }
  return messageJson(handoffRow(await setChatHandoffHandled(tx, id, handledAt)));
}

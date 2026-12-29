// What a visitor of the text chat left for the team is the chat module's (`chat.handoff_requests`):
// MessageService.recordChatMessage writes it and /v1/messages lists it with the calls module's
// messages, as the old `messages` table did. Each function here is one nested `inModule(tx, 'chat')`
// call (brief rule 3 (b)), or `inModule(ptx, 'chat')` as the platform for the retention purge; none
// touches a calls table. The chat module's own events for them (chat.handoff.requested.v1,
// chat.handoff.handled.v1, and chat.handoff.deleted.v1 when the retention purge takes one) are emitted
// here, in the chat module's outbox, as the chat baseline lists. Their payload is the one the chat
// module's own events.ts writes (handoffEvent), read with the conversation, so the inbox shows a hand-off
// the same way whichever module changed it: the chat module may not be imported here (AGENTS.md rule
// 3), so the shape is repeated, and apps/server/test/chat-handoff-events.test.ts holds it to the
// chat module's.

import type { MessageId, OrgTransaction } from '@devresponse/voice-contracts';
import {
  type AnyTransaction,
  emit,
  inModule,
  type ModuleTransaction,
  type PlatformTransaction,
} from '@devresponse/voice-db';
import { sql } from 'kysely';
import type { HandoffRow } from './rows.ts';

type ChatDb = ModuleTransaction<'chat'>;

/** The chat module's hand-off events (modules/chat/service/src/events.ts, CHAT_EVENTS). */
export const HANDOFF_EVENTS = {
  requested: 'chat.handoff.requested.v1',
  handled: 'chat.handoff.handled.v1',
  deleted: 'chat.handoff.deleted.v1',
} as const;

/** How much of the visitor's words an event carries (chat's PREVIEW_CHARS). */
const PREVIEW_CHARS = 280;

function preview(text: string): string {
  const points = Array.from(text);
  return points.length <= PREVIEW_CHARS ? text : points.slice(0, PREVIEW_CHARS).join('');
}

function emailNorm(email: string | null): string | null {
  const norm = email?.trim().toLowerCase() ?? '';
  return norm === '' ? null : norm;
}

/** A hand-off with its conversation: what its events say. */
export interface HandoffEventRow {
  id: string;
  org_id: string;
  channel: string;
  channel_conversation: string | null;
  contact_id: string | null;
  visitor_phone: string | null;
  visitor_email: string | null;
  handoff_id: string;
  name: string;
  phone: string | null;
  email: string | null;
  body: string;
  urgent: boolean;
  handled_at: Date | null;
  handled_by: string | null;
  created_at: Date;
  version: string;
}

/** How the visitor is reached, best first, as chat's identitiesOf says it. */
function identitiesOf(row: HandoffEventRow) {
  const out: { kind: string; value_norm: string }[] = [];
  if (row.visitor_phone !== null) out.push({ kind: 'phone', value_norm: row.visitor_phone });
  const email = emailNorm(row.visitor_email);
  if (email !== null) out.push({ kind: 'email', value_norm: email });
  if ((row.channel === 'telegram' || row.channel === 'whatsapp') && row.channel_conversation !== null) {
    out.push({ kind: row.channel, value_norm: row.channel_conversation });
  }
  if (row.channel === 'web') out.push({ kind: 'chat_visitor', value_norm: row.id });
  return out;
}

/** The hand-offs `where` picks, each with its conversation, as the chat module reads them for events. */
function handoffsWith(db: ChatDb) {
  return db
    .selectFrom('chat.handoff_requests as h')
    .innerJoin('chat.conversations as c', (join) =>
      join.onRef('c.org_id', '=', 'h.org_id').onRef('c.id', '=', 'h.conversation_id'),
    )
    .select([
      'c.id',
      'c.org_id',
      'c.channel',
      'c.channel_conversation',
      'c.contact_id',
      'c.visitor_phone',
      'c.visitor_email',
      'h.id as handoff_id',
      'h.name',
      'h.phone',
      'h.email',
      'h.body',
      'h.urgent',
      'h.handled_at',
      'h.handled_by',
      'h.created_at',
      'h.version',
    ]);
}

/** One hand-off event, with the payload of chat's handoffEvent. */
export function handoffEvent(
  type: (typeof HANDOFF_EVENTS)[keyof typeof HANDOFF_EVENTS],
  row: HandoffEventRow,
  version: number,
) {
  const identities = identitiesOf(row);
  return {
    type,
    aggregateType: 'chat_handoff',
    aggregateId: row.handoff_id,
    aggregateVersion: version,
    orgId: row.org_id,
    payload: {
      org_id: row.org_id,
      conversation_id: row.id,
      channel: row.channel,
      contact_id: row.contact_id,
      visitor: identities[0] ?? null,
      identities,
      handoff_id: row.handoff_id,
      name: row.name,
      phone: row.phone,
      email: row.email,
      text_preview: preview(row.body),
      urgent: row.urgent,
      handled: row.handled_at !== null,
      handled_at: row.handled_at?.toISOString() ?? null,
      handled_by: row.handled_by,
      occurred_at: row.created_at.toISOString(),
      version,
    },
  };
}

/** Emits a requested or handled event for one hand-off as it is now, inside the chat module. */
async function emitHandoff(
  tx: AnyTransaction,
  db: ChatDb,
  type: typeof HANDOFF_EVENTS.requested | typeof HANDOFF_EVENTS.handled,
  id: string,
): Promise<void> {
  const row = (await handoffsWith(db).where('h.id', '=', id).executeTakeFirst()) as HandoffEventRow | undefined;
  if (row === undefined) return;
  await emit(tx, handoffEvent(type, row, Number(row.version)));
}

/** Writes a chat hand-off as the chat module, with chat.handoff.requested.v1. */
export async function insertChatHandoff(
  tx: OrgTransaction,
  values: {
    id: MessageId;
    conversationId: string;
    name: string;
    phone: string | null;
    email: string | null;
    body: string;
    at: Date;
  },
): Promise<HandoffRow> {
  return inModule(tx, 'chat', async (db) => {
    const row = await db
      .insertInto('chat.handoff_requests')
      .values({
        id: values.id,
        org_id: tx.orgId,
        conversation_id: values.conversationId,
        // The number isn't verified, so the hand-off isn't filed under the contact it may belong to.
        contact_id: null,
        name: values.name,
        phone: values.phone,
        email: values.email,
        body: values.body,
        urgent: false,
        created_at: values.at,
        updated_at: values.at,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await emitHandoff(tx, db, HANDOFF_EVENTS.requested, row.id);
    return row;
  });
}

/** One chat hand-off, read as the chat module; `lock` takes it for an update. */
export async function readChatHandoff(tx: OrgTransaction, id: string, lock = false): Promise<HandoffRow | undefined> {
  return inModule(tx, 'chat', (db) => {
    let select = db.selectFrom('chat.handoff_requests').selectAll().where('org_id', '=', tx.orgId).where('id', '=', id);
    if (lock) select = select.forUpdate();
    return select.executeTakeFirst();
  });
}

/** A page of chat hand-offs, newest first, as /v1/messages filters them; read as the chat module. */
export async function listChatHandoffs(
  tx: OrgTransaction,
  query: { handled?: boolean; urgent?: boolean; limit: number; after?: { createdAt: string; id: string } },
): Promise<(HandoffRow & { position: string })[]> {
  return inModule(tx, 'chat', (db) => {
    let select = db
      .selectFrom('chat.handoff_requests')
      .selectAll()
      .select(sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('position'))
      .where('org_id', '=', tx.orgId);
    if (query.handled === false) select = select.where('handled_at', 'is', null);
    if (query.handled === true) select = select.where('handled_at', 'is not', null);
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
    return select.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(query.limit).execute();
  });
}

/** Marks a chat hand-off handled (at `handledAt`) or new again (null), as the chat module. */
export async function setChatHandoffHandled(
  tx: OrgTransaction,
  id: string,
  handledAt: Date | null,
): Promise<HandoffRow> {
  return inModule(tx, 'chat', async (db) => {
    const row = await db
      .updateTable('chat.handoff_requests')
      .set({ handled_at: handledAt })
      .where('org_id', '=', tx.orgId)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await emitHandoff(tx, db, HANDOFF_EVENTS.handled, row.id);
    return row;
  });
}

/**
 * Deletes up to `batch` of the organization's chat hand-offs taken before `before`, as chat's platform
 * role, with chat.handoff.deleted.v1 for each (its version one past the row's), so the inbox drops
 * their items as it does when a conversation is deleted.
 */
export async function purgeChatHandoffs(
  ptx: PlatformTransaction,
  orgId: string,
  before: Date,
  batch: number,
): Promise<number> {
  return inModule(ptx, 'chat', async (db) => {
    const rows = (await handoffsWith(db)
      .where('h.org_id', '=', orgId)
      .where('h.created_at', '<', before)
      .orderBy('h.created_at')
      .orderBy('h.id')
      .limit(batch)
      .forUpdate('h')
      .execute()) as HandoffEventRow[];
    if (rows.length === 0) return 0;
    for (const row of rows) {
      await emit(ptx, handoffEvent(HANDOFF_EVENTS.deleted, row, Number(row.version) + 1));
    }
    const deleted = await db
      .deleteFrom('chat.handoff_requests')
      .where('org_id', '=', orgId)
      .where(
        'id',
        'in',
        rows.map((row) => row.handoff_id),
      )
      .executeTakeFirst();
    return Number(deleted.numDeletedRows);
  });
}

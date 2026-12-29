// What a visitor of the text chat left for the team is the chat module's (`chat.handoff_requests`):
// MessageService.recordChatMessage writes it and /v1/messages lists it with the calls module's
// messages, as the old `messages` table did. Each function here is one nested `inModule(tx, 'chat')`
// call (brief rule 3 (b)), or `inModule(ptx, 'chat')` as the platform for the retention purge; none
// touches a calls table. The chat module's own events for them (chat.handoff.requested.v1,
// chat.handoff.handled.v1) are emitted here, in the chat module's outbox, as the chat baseline lists.

import type { MessageId, OrgTransaction } from '@devresponse/voice-contracts';
import { emit, inModule, type PlatformTransaction } from '@devresponse/voice-db';
import { sql } from 'kysely';
import type { HandoffRow } from './rows.ts';

/** The hand-off's public shape in chat's events: ids and flags, never the visitor's words. */
function handoffPayload(row: HandoffRow) {
  return {
    handoff_id: row.id,
    conversation_id: row.conversation_id,
    contact_id: row.contact_id,
    urgent: row.urgent,
    handled_at: row.handled_at === null ? null : row.handled_at.toISOString(),
  };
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
    await emit(tx, {
      type: 'chat.handoff.requested.v1',
      aggregateType: 'handoff',
      aggregateId: row.id,
      aggregateVersion: Number(row.version),
      payload: handoffPayload(row),
    });
    return row;
  });
}

/** One chat hand-off, read as the chat module; `lock` takes it for an update. */
export async function readChatHandoff(tx: OrgTransaction, id: string, lock = false): Promise<HandoffRow | undefined> {
  return inModule(tx, 'chat', (db) => {
    let select = db
      .selectFrom('chat.handoff_requests')
      .selectAll()
      .where('org_id', '=', tx.orgId)
      .where('id', '=', id);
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
    await emit(tx, {
      type: 'chat.handoff.handled.v1',
      aggregateType: 'handoff',
      aggregateId: row.id,
      aggregateVersion: Number(row.version),
      payload: handoffPayload(row),
    });
    return row;
  });
}

/** Deletes up to `batch` of the organization's chat hand-offs taken before `before`, as chat's platform role. */
export async function purgeChatHandoffs(
  ptx: PlatformTransaction,
  orgId: string,
  before: Date,
  batch: number,
): Promise<number> {
  return inModule(ptx, 'chat', async (db) => {
    const deleted = await db
      .deleteFrom('chat.handoff_requests')
      .where(
        'id',
        'in',
        db
          .selectFrom('chat.handoff_requests')
          .select('id')
          .where('org_id', '=', orgId)
          .where('created_at', '<', before)
          .limit(batch),
      )
      .executeTakeFirst();
    return Number(deleted.numDeletedRows);
  });
}

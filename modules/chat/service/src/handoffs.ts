// What visitors left for the team (chat.handoff_requests; design 21.1 level 3), as the rest of Voice
// reads and settles them: the list of messages (`/v1/messages`) and the inbox. A request is stored by
// takeRequest (team.ts). Marking one handled, or new again, emits `chat.handoff.handled.v1` with
// `handled` true or false.
//
// Other modules reach these only through a nested `inModule(tx, 'chat', …)`, which these functions
// enter themselves: call them in the organization's transaction.

import { DomainError, type MessageRecord, type OrgTransaction } from '@devresponse/voice-contracts';
import type { Selectable } from 'kysely';
import { CHAT_EVENTS, emitHandoff } from './events.ts';
import { scoped } from './scope.ts';
import type { ChatHandoffRequestsTable } from './tables.ts';

export type HandoffRow = Selectable<ChatHandoffRequestsTable>;

/** A hand-off request as the messages service shows a message (contracts MessageRecord, source `chat`). */
export function handoffRecord(row: HandoffRow): MessageRecord {
  return {
    id: row.id as MessageRecord['id'],
    source: 'chat',
    callId: null,
    conversationId: row.conversation_id,
    from: null,
    name: row.name,
    callbackNumber: row.phone as MessageRecord['callbackNumber'],
    email: row.email,
    body: row.body,
    urgent: row.urgent,
    callback: 'not_requested',
    callbackTaskId: null,
    createdAt: row.created_at,
  };
}

/** The request, or null when there is none in this organization. */
export function getHandoff(tx: OrgTransaction, id: string): Promise<HandoffRow | null> {
  return scoped(tx, async (trx) => {
    const row = await trx.selectFrom('chat.handoff_requests').selectAll().where('id', '=', id).executeTakeFirst();
    return row ?? null;
  });
}

/** The organization's requests, newest first; only those still open with `open`. */
export function listHandoffs(
  tx: OrgTransaction,
  options: { open?: boolean; limit: number; before?: { at: Date; id: string } },
): Promise<HandoffRow[]> {
  return scoped(tx, (trx) => {
    let query = trx
      .selectFrom('chat.handoff_requests')
      .selectAll()
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(options.limit);
    if (options.open) query = query.where('handled_at', 'is', null);
    const { before } = options;
    if (before !== undefined) {
      query = query.where((eb) =>
        eb.or([eb('created_at', '<', before.at), eb.and([eb('created_at', '=', before.at), eb('id', '<', before.id)])]),
      );
    }
    return query.execute();
  });
}

/**
 * Marks the request handled by `by`, or new again (`handled` false), and emits
 * `chat.handoff.handled.v1`. Nothing is emitted when it already was so. Throws not_found.
 */
export function setHandoffHandled(
  tx: OrgTransaction,
  id: string,
  change: { handled: boolean; by: string | null; now: Date },
): Promise<HandoffRow> {
  return scoped(tx, async (trx) => {
    const row = await trx
      .selectFrom('chat.handoff_requests')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) throw new DomainError('not_found', 'No message with that ID in this organization.');
    if ((row.handled_at !== null) === change.handled) return row;
    const updated = await trx
      .updateTable('chat.handoff_requests')
      .set(
        change.handled
          ? { handled_at: change.now, handled_by: change.by, updated_at: change.now }
          : { handled_at: null, handled_by: null, updated_at: change.now },
      )
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await emitHandoff(tx, trx, CHAT_EVENTS.handoffHandled, id);
    return updated;
  });
}

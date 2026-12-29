// Saved views (/v1/inbox/views): a named filter and sort. A shared view (user_id null) is the whole
// team's; any other is its author's alone, and doesn't exist for anybody else.

import { DomainError, type OrgTransaction } from '@devresponse/voice-contracts';
import type { InboxSavedViewsTable } from '@devresponse/voice-db';
import { type Selectable, type SqlBool, sql } from 'kysely';
import type { ConversationFilter, Sort } from './conversations.ts';
import type { OrderPosition } from './labels.ts';
import { type InboxTrx, inboxId, scoped } from './scope.ts';

type ViewRow = Selectable<InboxSavedViewsTable>;

export interface ViewJson {
  id: string;
  name: string;
  shared: boolean;
  filter: ConversationFilter;
  sort: Sort;
  position: number;
  created_at: string;
  updated_at: string;
}

export function viewJson(row: ViewRow): ViewJson {
  return {
    id: row.id,
    name: row.name,
    shared: row.user_id === null,
    filter: (row.filter ?? {}) as ConversationFilter,
    sort: row.sort as Sort,
    position: row.position,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

/** The views the caller sees: the team's and their own. */
function visible(trx: InboxTrx, userId: string) {
  return trx
    .selectFrom('inbox.saved_views')
    .selectAll()
    .where((eb) => eb.or([eb('user_id', 'is', null), eb('user_id', '=', userId)]));
}

export async function listViews(
  tx: OrgTransaction,
  userId: string,
  page: { limit: number; after?: OrderPosition },
): Promise<{ items: ViewJson[]; next: OrderPosition | null }> {
  return scoped(tx, async (trx) => {
    let select = visible(trx, userId);
    const after = page.after;
    if (after !== undefined) select = select.where(sql<SqlBool>`(position, id) > (${after.p}, ${after.id})`);
    const rows = await select
      .orderBy('position')
      .orderBy('id')
      .limit(page.limit + 1)
      .execute();
    const shown = rows.slice(0, page.limit);
    const last = shown.at(-1);
    return {
      items: shown.map(viewJson),
      next: rows.length > page.limit && last !== undefined ? { p: last.position, id: last.id } : null,
    };
  });
}

/** One view the caller sees, or 404. */
export async function requireView(tx: OrgTransaction, userId: string, id: string): Promise<ViewJson> {
  return scoped(tx, async (trx) => viewJson(await requireRow(trx, userId, id)));
}

async function requireRow(trx: InboxTrx, userId: string, id: string, lock = false): Promise<ViewRow> {
  let select = visible(trx, userId).where('id', '=', id);
  if (lock) select = select.forUpdate();
  const row = await select.executeTakeFirst();
  if (row === undefined) throw new DomainError('not_found', 'There is no such saved view.');
  return row;
}

export interface ViewInput {
  name: string;
  shared: boolean;
  filter: ConversationFilter;
  sort: Sort;
  position: number;
}

export async function createView(tx: OrgTransaction, userId: string, input: ViewInput, now: Date): Promise<ViewJson> {
  return scoped(tx, async (trx) => {
    const row = await trx
      .insertInto('inbox.saved_views')
      .values({
        id: inboxId('view', now.getTime()),
        org_id: tx.orgId,
        user_id: input.shared ? null : userId,
        name: input.name.trim(),
        filter: JSON.stringify(input.filter),
        sort: input.sort,
        position: input.position,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return viewJson(row);
  });
}

export async function patchView(
  tx: OrgTransaction,
  userId: string,
  id: string,
  patch: Partial<ViewInput>,
  check?: (current: ViewJson) => void,
): Promise<ViewJson> {
  return scoped(tx, async (trx) => {
    const current = await requireRow(trx, userId, id, true);
    check?.(viewJson(current));
    const set: Record<string, unknown> = {};
    if (patch.name !== undefined) set.name = patch.name.trim();
    if (patch.shared !== undefined) set.user_id = patch.shared ? null : userId;
    if (patch.filter !== undefined) set.filter = JSON.stringify(patch.filter);
    if (patch.sort !== undefined) set.sort = patch.sort;
    if (patch.position !== undefined) set.position = patch.position;
    if (Object.keys(set).length === 0) return viewJson(current);
    const row = await trx
      .updateTable('inbox.saved_views')
      .set(set)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    return viewJson(row);
  });
}

export async function deleteView(tx: OrgTransaction, userId: string, id: string): Promise<void> {
  await scoped(tx, async (trx) => {
    await requireRow(trx, userId, id);
    await trx.deleteFrom('inbox.saved_views').where('id', '=', id).execute();
  });
}

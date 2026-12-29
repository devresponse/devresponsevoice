// Labels (/v1/inbox/labels): the team's own, nested by parent_id, in their order. A conversation's
// labels are put on and taken off in conversations.ts. Deleting a label takes it off every
// conversation and deletes its sub-labels (the baseline's cascades).

import { DomainError, type OrgTransaction } from '@devresponse/voice-contracts';
import type { InboxLabelsTable } from '@devresponse/voice-db';
import { type Selectable, type SqlBool, sql } from 'kysely';
import { type InboxTrx, inboxId, scoped } from './scope.ts';

type LabelRow = Selectable<InboxLabelsTable>;

export interface LabelJson {
  id: string;
  name: string;
  color: string | null;
  parent_id: string | null;
  position: number;
  created_at: string;
  updated_at: string;
}

export function labelJson(row: LabelRow): LabelJson {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    parent_id: row.parent_id,
    position: row.position,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

export interface OrderPosition {
  p: number;
  id: string;
}

export async function listLabels(
  tx: OrgTransaction,
  page: { limit: number; after?: OrderPosition },
): Promise<{ items: LabelJson[]; next: OrderPosition | null }> {
  return scoped(tx, async (trx) => {
    let select = trx.selectFrom('inbox.labels').selectAll();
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
      items: shown.map(labelJson),
      next: rows.length > page.limit && last !== undefined ? { p: last.position, id: last.id } : null,
    };
  });
}

async function requireLabel(trx: InboxTrx, id: string, lock = false): Promise<LabelRow> {
  let select = trx.selectFrom('inbox.labels').selectAll().where('id', '=', id);
  if (lock) select = select.forUpdate();
  const row = await select.executeTakeFirst();
  if (row === undefined) throw new DomainError('not_found', 'There is no such label.');
  return row;
}

async function nameTaken(trx: InboxTrx, name: string, except: string | null): Promise<boolean> {
  let select = trx
    .selectFrom('inbox.labels')
    .select('id')
    .where(sql<SqlBool>`lower(btrim(name)) = lower(btrim(${name}))`);
  if (except !== null) select = select.where('id', '<>', except);
  return (await select.executeTakeFirst()) !== undefined;
}

/** Refuses a parent that doesn't exist, or that is the label itself or one of its sub-labels. */
async function checkParent(trx: InboxTrx, parentId: string | null, self: string | null): Promise<void> {
  if (parentId === null) return;
  let current: string | null = parentId;
  for (let hop = 0; current !== null && hop < 50; hop += 1) {
    if (current === self) throw new DomainError('invalid_input', 'A label cannot sit under itself or its sub-labels.');
    const row: { parent_id: string | null } | undefined = await trx
      .selectFrom('inbox.labels')
      .select('parent_id')
      .where('id', '=', current)
      .executeTakeFirst();
    if (row === undefined) {
      if (current === parentId) throw new DomainError('invalid_input', 'There is no such parent label.');
      return;
    }
    current = row.parent_id;
  }
}

export interface LabelInput {
  name: string;
  color: string | null;
  parent_id: string | null;
  position: number;
}

export async function createLabel(tx: OrgTransaction, input: LabelInput, now: Date): Promise<LabelJson> {
  return scoped(tx, async (trx) => {
    const name = input.name.trim();
    if (await nameTaken(trx, name, null)) throw new DomainError('conflict', 'There is a label with that name already.');
    await checkParent(trx, input.parent_id, null);
    const row = await trx
      .insertInto('inbox.labels')
      .values({
        id: inboxId('label', now.getTime()),
        org_id: tx.orgId,
        name,
        color: input.color,
        parent_id: input.parent_id,
        position: input.position,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return labelJson(row);
  });
}

export async function patchLabel(
  tx: OrgTransaction,
  id: string,
  patch: Partial<LabelInput>,
  check?: (current: LabelJson) => void,
): Promise<LabelJson> {
  return scoped(tx, async (trx) => {
    const current = await requireLabel(trx, id, true);
    check?.(labelJson(current));
    const set: Partial<LabelInput> = {};
    if (patch.name !== undefined) {
      const name = patch.name.trim();
      if (await nameTaken(trx, name, id)) throw new DomainError('conflict', 'There is a label with that name already.');
      set.name = name;
    }
    if (patch.color !== undefined) set.color = patch.color;
    if (patch.parent_id !== undefined) {
      await checkParent(trx, patch.parent_id, id);
      set.parent_id = patch.parent_id;
    }
    if (patch.position !== undefined) set.position = patch.position;
    if (Object.keys(set).length === 0) return labelJson(current);
    const row = await trx
      .updateTable('inbox.labels')
      .set(set)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
    return labelJson(row);
  });
}

export async function deleteLabel(tx: OrgTransaction, id: string): Promise<void> {
  await scoped(tx, async (trx) => {
    await requireLabel(trx, id);
    await trx.deleteFrom('inbox.labels').where('id', '=', id).execute();
  });
}

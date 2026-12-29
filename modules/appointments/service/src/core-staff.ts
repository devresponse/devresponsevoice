// Staff live in core (`core.staff`): the appointments module reads them directly (every module role
// may read core) and writes them only through these functions, each one nested `inModule(tx, 'core')`
// call (brief rule 3 (b)). Removing a staff member deletes the row: the foreign keys take their
// availability rules (ON DELETE CASCADE) and leave their appointments with nobody named (SET NULL).

import type { OrgTransaction, StaffId } from '@devresponse/voice-contracts';
import { inModule } from '@devresponse/voice-db';

/** Writes a new `core.staff` row as the core module. */
export async function insertCoreStaff(tx: OrgTransaction, row: { id: StaffId; name: string }): Promise<void> {
  await inModule(tx, 'core', (db) =>
    db.insertInto('core.staff').values({ id: row.id, org_id: tx.orgId, name: row.name }).execute(),
  );
}

/** Renames a `core.staff` row as the core module. False when there is none. */
export async function renameCoreStaff(tx: OrgTransaction, id: StaffId, name: string): Promise<boolean> {
  const updated = await inModule(tx, 'core', (db) =>
    db
      .updateTable('core.staff')
      .set({ name })
      .where('org_id', '=', tx.orgId)
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst(),
  );
  return Number(updated.numUpdatedRows) > 0;
}

/** Deletes a `core.staff` row as the core module. False when there was none. */
export async function deleteCoreStaff(tx: OrgTransaction, id: StaffId): Promise<boolean> {
  const deleted = await inModule(tx, 'core', (db) =>
    db.deleteFrom('core.staff').where('org_id', '=', tx.orgId).where('id', '=', id).executeTakeFirst(),
  );
  return Number(deleted.numDeletedRows) > 0;
}

/** Locks a `core.staff` row for a change, as the core module (an If-Match check reads it first). */
export async function lockCoreStaff(tx: OrgTransaction, id: StaffId): Promise<void> {
  await inModule(tx, 'core', (db) =>
    db.selectFrom('core.staff').select('id').where('org_id', '=', tx.orgId).where('id', '=', id).forUpdate().execute(),
  );
}

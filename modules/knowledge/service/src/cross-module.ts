// The knowledge module's writes and reads outside its own schema that no contracts interface offers
// (port brief rule 3, kind b): each a small function that enters the other module with a nested
// inModule, one after the other, in the caller's transaction. Reading `core` needs none of this: every
// module reads it as itself.
//
// - core.deletions: a knowledge document's deletion record (7.7 step 1 and 5). Only core writes core,
//   so the record is written as the core module. Its `stores` is a jsonb object in the new schema,
//   keyed `<store>:<adapter>`, each value the contracts' DeletionStoreRecord plus its `position` in
//   the record's list (`storesObject`, `storesList`).
// - calls.org_settings: the organization's transcript retention, which the unanswered questions
//   follow (7.7; they were noted on its calls).

import type { DeletionStoreRecord, OrgTransaction } from '@devresponse/voice-contracts';
import { type AnyTransaction, type CoreDeletionsTable, inModule } from '@devresponse/voice-db';
import type { Selectable } from 'kysely';

export type DeletionRow = Selectable<CoreDeletionsTable>;

/** A store's entry in `core.deletions.stores`: the record and its place in the list. */
type StoredStore = DeletionStoreRecord & { position: number };

/** The contracts' list of stores as `core.deletions.stores` keeps it: an object keyed `<store>:<adapter>`. */
export function storesObject(stores: readonly DeletionStoreRecord[]): Record<string, StoredStore> {
  const object: Record<string, StoredStore> = {};
  stores.forEach((store, position) => {
    object[`${store.store}:${store.adapter}`] = { ...store, counts: { ...store.counts }, position };
  });
  return object;
}

/** `core.deletions.stores` as the contracts' list, in the order the stores were added. */
export function storesList(stores: unknown): DeletionStoreRecord[] {
  if (Array.isArray(stores)) return stores as DeletionStoreRecord[];
  if (typeof stores !== 'object' || stores === null) return [];
  return (Object.values(stores) as StoredStore[])
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map(({ position: _position, ...store }) => ({ ...store, counts: { ...store.counts } }));
}

/** Inserts a knowledge document's deletion record, as core. */
export async function insertDocumentDeletion(
  tx: OrgTransaction,
  values: { id: string; documentId: string; actor: string; requestedAt: Date },
): Promise<DeletionRow> {
  return inModule(tx, 'core', (trx) =>
    trx
      .insertInto('core.deletions')
      .values({
        id: values.id,
        org_id: tx.orgId,
        subject: 'knowledge_document',
        subject_id: values.documentId,
        actor: values.actor,
        requested_at: values.requestedAt,
      })
      .returningAll()
      .executeTakeFirstOrThrow(),
  );
}

/** Locks a knowledge document's deletion record for update, as core (only core may lock its rows). */
export async function lockDocumentDeletion(tx: OrgTransaction, deletionId: string): Promise<DeletionRow | undefined> {
  return inModule(tx, 'core', (trx) =>
    trx
      .selectFrom('core.deletions')
      .selectAll()
      .where('id', '=', deletionId)
      .where('subject', '=', 'knowledge_document')
      .forUpdate()
      .executeTakeFirst(),
  );
}

/** Writes a knowledge document's deletion record's stores, and its status once verified, as core. */
export async function updateDocumentDeletion(
  tx: OrgTransaction,
  deletionId: string,
  set: { stores?: readonly DeletionStoreRecord[]; verifiedAt?: Date },
): Promise<DeletionRow> {
  return inModule(tx, 'core', (trx) =>
    trx
      .updateTable('core.deletions')
      .set({
        ...(set.stores === undefined ? {} : { stores: JSON.stringify(storesObject(set.stores)) }),
        ...(set.verifiedAt === undefined ? {} : { status: 'verified', verified_at: set.verifiedAt }),
      })
      .where('id', '=', deletionId)
      .where('subject', '=', 'knowledge_document')
      .returningAll()
      .executeTakeFirstOrThrow(),
  );
}

/**
 * The organization's transcript retention in days (`calls.org_settings.transcript_retention_days`),
 * null when it keeps the default, read as the calls module.
 */
export async function transcriptRetentionDays(tx: AnyTransaction, orgId: string): Promise<number | null> {
  const row = await inModule(tx, 'calls', (trx) =>
    trx
      .selectFrom('calls.org_settings')
      .select('transcript_retention_days')
      .where('org_id', '=', orgId)
      .executeTakeFirst(),
  );
  return row?.transcript_retention_days ?? null;
}

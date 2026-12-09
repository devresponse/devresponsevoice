// A knowledge document's verified deletion (design 7.7 "Deletion"; 16 "Deletion"; contracts QUESTIONS.md
// Q14, Q38, Q245, Q254; uploads Q178, Q182; infra QUESTIONS.md Q2; QUESTIONS.md Q24 to Q29).
//
// `DELETE /v1/knowledge/documents/{id}` accepts it in one transaction (step 1): the document goes to
// `deleting` with its `knowledge_document.updated` event, its upload is released (its row and file
// name go at that commit), its pending index writes give way to one removal per external index
// generation, and the `deletions` row is written as `running`, its deletion log entry before the
// commit, which also queues `knowledge.delete_document`. Search, the agent's tools and the text and
// file routes skip the document from that commit. The job then runs steps 2 to 5, each safe to run
// twice:
// 2. every external search index holding a space of the organization removes the document's
//    entries, checked by a count of zero (Postgres, the index that answers today, is step 3);
// 3. its vectors, then its chunks, in batches, each table counted first and checked empty after;
// 4. its file prefix (the original, the extracted text and the OCR output) in every store that may
//    hold it (contracts `storesThatMayHold`, Q268), in a loop until a pass deletes nothing, then listed
//    to check nothing is left;
// 5. the record `verified`, the document a tombstone with IDs only, and `knowledge_document.deleted`,
//    in one transaction that also queues the recheck.
// Each store's counts are saved on the record as its step finishes, summed over attempts, and every
// change of the record is logged after it commits (Q245). The recheck runs the steps once more after
// the longest processing time, for a write that raced the deletion. The hourly sweep queues every
// `running` document deletion, including those a restore's replay wrote back (infra Q2).

import { domain, type Services } from '@devresponse/voice-api-kit';
import {
  DELETION_AND_BACKUPS,
  type DeletionRecord,
  DeletionRecordSchema,
  type DeletionStoreRecord,
  type IndexSpace,
  type OrgTransaction,
  storesThatMayHold,
  type UploadId,
  uploadFolder,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type DeletionsTable, orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Selectable, sql } from 'kysely';
import { type DocRow, docs, emitDocument, findDocument, requireDocument, updateDocument } from './documents.ts';
import { POSTGRES_INDEX } from './generations.ts';
import type { KnowledgeDatabase } from './tables.ts';

/** Rows deleted per statement, each batch in its own transaction, so none holds many locks for long. */
export const DELETION_BATCH = 1_000;

type DeletionRow = Selectable<DeletionsTable>;

/** What the deletion jobs are given: IDs only. */
export interface DocumentDeletionTask {
  orgId: string;
  deletionId: string;
  documentId: string;
}

/** Queues steps 2 to 5 in the transaction given; passed in so the route, the jobs and tests choose the sender. */
export type QueueDeletion = (tx: OrgTransaction, task: DocumentDeletionTask) => Promise<void>;

/** Queues the recheck in the transaction given, to run no earlier than `at`. */
export type QueueRecheck = (tx: OrgTransaction, task: DocumentDeletionTask, at: Date) => Promise<void>;

/** A step that left something behind: thrown so the job tries again. */
export class DeletionIncompleteError extends Error {
  override readonly name = 'DeletionIncompleteError';
}

function db(tx: OrgTransaction) {
  return orgDb<KnowledgeDatabase>(tx);
}

/** A `deletions` row as the contracts write it (DeletionRecordSchema): what the API answers and the log keeps. */
export function deletionRecord(row: DeletionRow): DeletionRecord {
  return DeletionRecordSchema.parse({
    id: row.id,
    org_id: row.org_id,
    subject: row.subject,
    subject_id: row.subject_id,
    actor: row.actor,
    status: row.status,
    requested_at: new Date(row.requested_at).toISOString(),
    verified_at: row.verified_at === null ? null : new Date(row.verified_at).toISOString(),
    stores: row.stores,
  });
}

/** The organization's deletion by ID, of any subject (`GET /v1/deletions/{id}`), or null. */
export async function findDeletion(tx: OrgTransaction, id: string): Promise<DeletionRecord | null> {
  const row = await db(tx).selectFrom('deletions').selectAll().where('id', '=', id).executeTakeFirst();
  return row === undefined ? null : deletionRecord(row);
}

// Step 1 ------------------------------------------------------------------------------------------

/**
 * The document's pending index writes give way to its removal, one per external generation, so the
 * outbox never sends a stale upsert with or after the delete (7.7 "Where a document lives"; QUESTIONS.md
 * Q27). Postgres needs none: its rows go in step 3.
 */
async function queueIndexRemoval(tx: OrgTransaction, documentId: string): Promise<void> {
  const kb = db(tx);
  await kb.deleteFrom('kb_index_outbox').where('doc_id', '=', documentId).where('applied_at', 'is', null).execute();
  const generations = await kb
    .selectFrom('kb_index_state')
    .select('generation')
    .distinct()
    .where('adapter', '!=', POSTGRES_INDEX)
    .where('status', '!=', 'retired')
    .orderBy('generation')
    .execute();
  if (generations.length === 0) return;
  await kb
    .insertInto('kb_index_outbox')
    .values(
      generations.map(({ generation }) => ({
        org_id: tx.orgId,
        generation,
        operation: 'remove' as const,
        doc_id: documentId,
      })),
    )
    .execute();
}

/**
 * The document to `deleting` with its event, unless it is already; its upload released, and its index
 * writes replaced by its removal. Safe to run twice: the job runs it again for a document a restore
 * brought back (infra Q2).
 */
async function markDeleting(s: Services, tx: OrgTransaction, row: DocRow): Promise<void> {
  if (row.status !== 'deleting') {
    const deleting = await updateDocument(tx, row.id, { status: 'deleting', stage: null, progress: null });
    await emitDocument(domain(s, 'events'), tx, 'knowledge_document.updated', deleting);
  }
  // The upload's row and its file name go at this commit; its files go with step 4 (contracts uploads).
  await domain(s, 'uploads').release(tx, row.upload_id as UploadId, 'knowledge_document');
  await queueIndexRemoval(tx, row.id);
}

export interface DeletionStarted {
  deletionId: string;
  /** False when the document was already being deleted: the answer is that deletion's ID. */
  started: boolean;
}

/**
 * Step 1, in the caller's transaction: refuses a document the organization doesn't have (or only its
 * tombstone) with not_found, answers the running deletion of a document already being deleted, and
 * otherwise marks it, writes the `deletions` row and logs it before the commit (a log that can't take
 * the entry fails the request, and nothing commits; Q245), and queues the job. No legal hold exists to
 * check yet (QUESTIONS.md Q24).
 */
export async function startDeletion(
  s: Services,
  tx: OrgTransaction,
  documentId: string,
  actor: string,
  queue: QueueDeletion,
): Promise<DeletionStarted> {
  const row = await requireDocument(tx, documentId, true);
  if (row.status === 'deleting') {
    const running = await db(tx)
      .selectFrom('deletions')
      .select('id')
      .where('subject', '=', 'knowledge_document')
      .where('subject_id', '=', documentId)
      .where('status', '=', 'running')
      .orderBy('requested_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    if (running !== undefined) {
      // Sent again in case its job was lost; a copy queued or running keeps it from starting twice.
      await queue(tx, { orgId: tx.orgId, deletionId: running.id, documentId });
      return { deletionId: running.id, started: false };
    }
  }
  await markDeleting(s, tx, row);
  const now = s.now();
  const inserted = await db(tx)
    .insertInto('deletions')
    .values({
      id: newId('deletion', now.getTime()),
      org_id: tx.orgId,
      subject: 'knowledge_document',
      subject_id: documentId,
      actor,
      requested_at: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await domain(s, 'deletionLog').append(deletionRecord(inserted));
  await queue(tx, { orgId: tx.orgId, deletionId: inserted.id, documentId });
  return { deletionId: inserted.id, started: true };
}

// Steps 2 to 4 ------------------------------------------------------------------------------------

/** Where a step's evidence goes: summed onto the record by a run, kept only when found by a recheck. */
type Save = (store: DeletionStoreRecord) => Promise<void>;

/**
 * Adds a store's evidence to the record, summing with what an earlier attempt saved and taking its
 * `verified_at`, and logs the change once it commits (Q245).
 */
async function saveStore(s: Services, task: DocumentDeletionTask, store: DeletionStoreRecord): Promise<void> {
  const row = await withOrg(s.db, task.orgId, async (tx) => {
    const current = await db(tx)
      .selectFrom('deletions')
      .selectAll()
      .where('id', '=', task.deletionId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const stores = (current.stores as DeletionStoreRecord[]).map((known) => ({
      ...known,
      counts: { ...known.counts },
    }));
    const known = stores.find((entry) => entry.store === store.store && entry.adapter === store.adapter);
    if (known === undefined) stores.push({ ...store, counts: { ...store.counts } });
    else {
      for (const [item, count] of Object.entries(store.counts)) known.counts[item] = (known.counts[item] ?? 0) + count;
      known.verified_at = store.verified_at;
    }
    return db(tx)
      .updateTable('deletions')
      .set({ stores: JSON.stringify(stores) })
      .where('id', '=', task.deletionId)
      .returningAll()
      .executeTakeFirstOrThrow();
  });
  await domain(s, 'deletionLog').append(deletionRecord(row));
}

/**
 * Step 2: every external index that holds a space of the organization, in any generation, removes the
 * document's entries; a count of zero, read consistently, proves each space clean (contracts Q14).
 * Answers through `save` one store per index, counting the entries found before the removal.
 */
async function removeFromIndexes(s: Services, task: DocumentDeletionTask, save: Save): Promise<void> {
  const rows = await withOrg(s.db, task.orgId, (tx) =>
    db(tx)
      .selectFrom('kb_index_state')
      .select(['adapter', 'generation', 'fingerprint'])
      .where('adapter', '!=', POSTGRES_INDEX)
      .orderBy('adapter')
      .orderBy('generation')
      .execute(),
  );
  const byIndex = new Map<string, IndexSpace[]>();
  for (const row of rows) {
    const spaces = byIndex.get(row.adapter) ?? [];
    spaces.push({ orgId: task.orgId as IndexSpace['orgId'], generation: row.generation, fingerprint: row.fingerprint });
    byIndex.set(row.adapter, spaces);
  }
  const filter = { docId: task.documentId };
  for (const [id, spaces] of byIndex) {
    const index = s.adapters.adapter('search.index', id);
    if (index === null) {
      throw new DeletionIncompleteError(
        `the search index ${id} holds spaces of the organization, but this build has no adapter for it`,
      );
    }
    let entries = 0;
    for (const space of spaces) {
      const counted = await index.count(space, filter);
      await index.remove(space, filter);
      const left = await index.count(space, filter);
      if (left !== 0)
        throw new DeletionIncompleteError(`the search index ${id} still counts ${left} of the document's entries`);
      entries += counted;
    }
    await save({
      store: 'search_index',
      adapter: id,
      counts: { index_entries: entries },
      verified_at: s.now().toISOString(),
    });
  }
}

/** The tables of step 3, children first: a vector belongs to its chunk. */
const DOCUMENT_TABLES = ['kb_vectors', 'kb_chunks'] as const;
type DocumentTable = (typeof DOCUMENT_TABLES)[number];

async function countRows(s: Services, task: DocumentDeletionTask, table: DocumentTable): Promise<number> {
  const { documentId } = task;
  const result = await withOrg(s.db, task.orgId, (tx) =>
    table === 'kb_chunks'
      ? sql<{ n: string }>`select count(*) as n from kb_chunks where doc_id = ${documentId}`.execute(db(tx))
      : sql<{ n: string }>`
          select count(*) as n from kb_vectors v
          join kb_chunks c on c.org_id = v.org_id and c.id = v.chunk_id
          where c.doc_id = ${documentId}`.execute(db(tx)),
  );
  return Number(result.rows[0]?.n ?? 0);
}

async function deleteBatch(s: Services, task: DocumentDeletionTask, table: DocumentTable): Promise<number> {
  const { documentId } = task;
  const result = await withOrg(s.db, task.orgId, (tx) =>
    table === 'kb_chunks'
      ? sql`delete from kb_chunks where id in (
              select id from kb_chunks where doc_id = ${documentId} limit ${DELETION_BATCH})`.execute(db(tx))
      : sql`delete from kb_vectors where (chunk_id, generation) in (
              select v.chunk_id, v.generation from kb_vectors v
              join kb_chunks c on c.org_id = v.org_id and c.id = v.chunk_id
              where c.doc_id = ${documentId} limit ${DELETION_BATCH})`.execute(db(tx)),
  );
  return Number(result.numAffectedRows ?? 0n);
}

/**
 * Step 3: the document's vectors, then its chunks, in batches as the organization. Each table is
 * counted first and checked empty after, because a delete that row-level security filters away
 * reports fewer rows instead of failing (7.7 step 3). Its count is saved once the table is done, and
 * the store verified after the last.
 */
async function deleteRows(s: Services, task: DocumentDeletionTask, save: Save): Promise<void> {
  const database = { store: 'database' as const, adapter: POSTGRES_INDEX };
  for (const table of DOCUMENT_TABLES) {
    const counted = await countRows(s, task, table);
    let deleted = 0;
    for (;;) {
      const n = await deleteBatch(s, task, table);
      deleted += n;
      if (n === 0) break;
    }
    if (deleted > 0) await save({ ...database, counts: { [table]: deleted }, verified_at: null });
    const left = await countRows(s, task, table);
    if (deleted < counted || left > 0) {
      throw new DeletionIncompleteError(`${table}: counted ${counted}, deleted ${deleted}, ${left} left`);
    }
  }
  await save({ ...database, counts: {}, verified_at: s.now().toISOString() });
}

/**
 * Step 4: the document's file prefix in every store that may hold it (`storesThatMayHold`: all but a
 * Coded one, which never held an object), whatever the upload said, because reads try each (7.7 step 4): passes until one deletes nothing, reading each pass's
 * failed keys (R2 answers 200 even then), and a listing that finds nothing left.
 */
async function deleteFiles(s: Services, prefix: string, save: Save): Promise<void> {
  for (const { id, adapter } of storesThatMayHold(s.adapters)) {
    let objects = 0;
    for (;;) {
      const pass = await adapter.deletePrefix(prefix);
      objects += pass.deleted;
      if (pass.failedKeys.length > 0) {
        if (objects > 0) await save({ store: 'object_storage', adapter: id, counts: { objects }, verified_at: null });
        throw new DeletionIncompleteError(
          `${pass.failedKeys.length} of the document's objects in ${id} could not be deleted`,
        );
      }
      if (pass.deleted === 0) break;
    }
    for await (const left of adapter.list(prefix)) {
      void left;
      throw new DeletionIncompleteError(`the document's objects are still listed in ${id}`);
    }
    await save({ store: 'object_storage', adapter: id, counts: { objects }, verified_at: s.now().toISOString() });
  }
}

// Step 5 and the jobs' work ------------------------------------------------------------------------

async function readDeletion(s: Services, task: DocumentDeletionTask): Promise<DeletionRow | undefined> {
  return withOrg(s.db, task.orgId, (tx) =>
    db(tx)
      .selectFrom('deletions')
      .selectAll()
      .where('id', '=', task.deletionId)
      .where('subject', '=', 'knowledge_document')
      .where('subject_id', '=', task.documentId)
      .executeTakeFirst(),
  );
}

/** The upload whose folder is the document's file prefix, read from its row or its tombstone. */
async function uploadOf(tx: OrgTransaction, documentId: string): Promise<string | null> {
  const row = await docs(tx).selectFrom('kb_docs').select('upload_id').where('id', '=', documentId).executeTakeFirst();
  return row?.upload_id ?? null;
}

/**
 * The document's row cleared to IDs only (7.7 step 5; QUESTIONS.md Q29): its ID, organization, upload,
 * type and status stay, with when it was made and purged. Answers false when it was a tombstone already.
 */
async function tombstone(tx: OrgTransaction, documentId: string, at: Date): Promise<boolean> {
  const result = await docs(tx)
    .updateTable('kb_docs')
    .set({
      status: 'deleting',
      title: null,
      file_prefix: null,
      stage: null,
      progress: null,
      error: null,
      warnings: JSON.stringify([]),
      page_count: null,
      ocr_page_count: null,
      chunk_count: null,
      progress_event_at: null,
      purged_at: at,
    })
    .where('id', '=', documentId)
    .where('purged_at', 'is', null)
    .executeTakeFirst();
  return Number(result.numUpdatedRows) > 0;
}

export type DeletionOutcome = 'verified' | 'not_running';

/**
 * Runs a document's deletion to the end (steps 2 to 5). Every step is safe to run twice; a step that
 * leaves something behind throws, and the job tries again. Answers `not_running` for a deletion that
 * isn't a running deletion of that document, which the job then leaves alone.
 */
export async function runDeletion(
  s: Services,
  task: DocumentDeletionTask,
  queueRecheck: QueueRecheck,
  recheckAfterMs: number,
): Promise<DeletionOutcome> {
  const row = await readDeletion(s, task);
  if (row === undefined) return 'not_running';
  if (row.status === 'verified') {
    // A run whose `verified` entry the log didn't take: logging it again is harmless (Q245).
    await domain(s, 'deletionLog').append(deletionRecord(row));
    return 'verified';
  }
  if (row.status !== 'running') return 'not_running';

  // A document a restore brought back is marked again; one with no row has no files to name (Q28).
  const uploadId = await withOrg(s.db, task.orgId, async (tx) => {
    const live = await findDocument(tx, task.documentId, true);
    if (live !== null) await markDeleting(s, tx, live);
    return uploadOf(tx, task.documentId);
  });

  const save: Save = (store) => saveStore(s, task, store);
  await removeFromIndexes(s, task, save);
  await deleteRows(s, task, save);
  if (uploadId === null) {
    s.logger.warn('knowledge.deletion_without_document', {
      org_id: task.orgId,
      deletion_id: task.deletionId,
      document_id: task.documentId,
    });
  } else {
    await deleteFiles(s, uploadFolder(task.orgId, uploadId), save);
  }

  const verified = await withOrg(s.db, task.orgId, async (tx) => {
    const current = await db(tx)
      .selectFrom('deletions')
      .select(['status', 'stores'])
      .where('id', '=', task.deletionId)
      .forUpdate()
      .executeTakeFirst();
    if (current?.status !== 'running') return current?.status ?? null;
    // A store an earlier attempt began and this one no longer lists (its settings gone) is unchecked.
    const unchecked = (current.stores as DeletionStoreRecord[]).filter((store) => store.verified_at === null);
    if (unchecked.length > 0) {
      const names = unchecked.map((store) => `${store.store}:${store.adapter}`).join(', ');
      throw new DeletionIncompleteError(`the record lists stores this run did not check: ${names}`);
    }
    const now = s.now();
    if (await tombstone(tx, task.documentId, now)) {
      await domain(s, 'events').emit(tx, {
        type: 'knowledge_document.deleted',
        data: { document_id: task.documentId, deletion_id: task.deletionId },
      });
    }
    const updated = await db(tx)
      .updateTable('deletions')
      .set({ status: 'verified', verified_at: now })
      .where('id', '=', task.deletionId)
      .returningAll()
      .executeTakeFirstOrThrow();
    await queueRecheck(tx, task, new Date(new Date(updated.requested_at).getTime() + recheckAfterMs));
    return updated;
  });
  if (verified === null || typeof verified === 'string') return verified === 'verified' ? 'verified' : 'not_running';
  await domain(s, 'deletionLog').append(deletionRecord(verified));
  return 'verified';
}

/**
 * A recheck's evidence: a store's counts are held until its step finishes, and saved only when that
 * pass found something, so a recheck that finds nothing changes nothing and logs nothing.
 */
function recheckSaver(s: Services, task: DocumentDeletionTask, found: DeletionStoreRecord[]): Save {
  const pending = new Map<string, Record<string, number>>();
  return async (store) => {
    const key = `${store.store}\n${store.adapter}`;
    const counts = { ...(pending.get(key) ?? {}) };
    for (const [item, count] of Object.entries(store.counts)) counts[item] = (counts[item] ?? 0) + count;
    if (store.verified_at === null) {
      pending.set(key, counts);
      return;
    }
    pending.delete(key);
    if (!Object.values(counts).some((count) => count > 0)) return;
    const total = { ...store, counts };
    found.push(total);
    await saveStore(s, task, total);
  };
}

export type RecheckOutcome = 'clean' | 'cleaned' | 'not_verified';

/**
 * The recheck (7.7: "the job sweeps once more after the longest processing time, so a write racing the
 * delete is caught"; QUESTIONS.md Q28): steps 2 to 4 again for a verified deletion. What it finds is
 * deleted and added to the record's counts, with that store's new `verified_at`, and a warning logged.
 * A deletion that isn't verified (a restore's replay set it running again) is its job's to finish.
 */
export async function recheckDeletion(s: Services, task: DocumentDeletionTask): Promise<RecheckOutcome> {
  const row = await readDeletion(s, task);
  if (row?.status !== 'verified') return 'not_verified';
  const uploadId = await withOrg(s.db, task.orgId, (tx) => uploadOf(tx, task.documentId));
  const found: DeletionStoreRecord[] = [];
  const save = recheckSaver(s, task, found);
  await removeFromIndexes(s, task, save);
  await deleteRows(s, task, save);
  if (uploadId !== null) await deleteFiles(s, uploadFolder(task.orgId, uploadId), save);
  if (found.length === 0) return 'clean';
  s.logger.warn('knowledge.deletion_recheck_found', {
    org_id: task.orgId,
    deletion_id: task.deletionId,
    document_id: task.documentId,
    stores: found.map((store) => `${store.store}:${store.adapter}`).join(','),
  });
  return 'cleaned';
}

export interface RunningDeletion extends DocumentDeletionTask {
  requestedAt: Date;
}

/** Every `running` document deletion, of every organization, oldest first: the sweep queues them all (infra Q2). */
export async function runningDeletions(s: Services): Promise<RunningDeletion[]> {
  const rows = await withPlatform(s.db, (tx) =>
    platformDb(tx)
      .selectFrom('deletions')
      .select(['id', 'org_id', 'subject_id', 'requested_at'])
      .where('subject', '=', 'knowledge_document')
      .where('status', '=', 'running')
      .orderBy('requested_at')
      .orderBy('id')
      .execute(),
  );
  return rows.map((row) => ({
    orgId: row.org_id,
    deletionId: row.id,
    documentId: row.subject_id,
    requestedAt: new Date(row.requested_at),
  }));
}

/**
 * Whether a running deletion has run past what the privacy notice promises for active systems (7.7:
 * "purged within 24 hours"): the sweep logs it as an error for whoever is on call.
 */
export function overdue(deletion: RunningDeletion, now: Date): boolean {
  return now.getTime() - deletion.requestedAt.getTime() > DELETION_AND_BACKUPS.ACTIVE_SYSTEMS_PURGE_WITHIN_MS;
}

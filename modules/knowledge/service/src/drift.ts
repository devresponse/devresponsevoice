// The daily drift job's work for one organization (design 7.6 "Drift"; 7.7 "Orphans"; 12 "Retention";
// QUESTIONS.md Q18, Q21, Q30 to Q32, Q38). Each step is safe to run twice and changes only what it finds:
// 1. documents left `queued` or `processing` with no change for STUCK_DOCUMENT_MS fail as
//    `processing_timeout`, which is retryable, so an admin may reprocess them: a job attempt that the
//    runner killed on its last try settled nothing (Q18, Q30). One whose chunks are saved and wait for
//    the active external index fails as `search_index_sync_failed`, retryable too (Q16);
// 2. FAQs and services without a chunk (saved before search was built) get theirs and their
//    embedding job, as a change through the facts endpoints would (Q21), but not in an organization
//    the kit deleted, for which nothing is embedded (Q42);
// 3. unanswered questions older than the organization's transcript retention are deleted (Q31);
// 4. the organization's file prefix, `orgs/{org}/files/`, is listed in every store, and each object
//    that neither a live upload nor a document owns, and that is older than the longest processing
//    time plus the staging window, is deleted and logged (7.7 "Orphans"; Q32);
// 5. chunks without the active embedder's vector queue the organization's re-embed: a re-embed that
//    gave up, or a switch whose re-embed never reached the organization (src/reembed.ts; Q34), but
//    not in an organization the kit deleted (Q42);
// 6. each external index space of the active generation that has taken all its rows is compared with
//    Postgres by count and a sample of IDs, and rebuilt from Postgres when it differs; an external index
//    Ready or Live without a space of the organization gets one (src/outbox.ts; Q38, Q39). While
//    Postgres is the only index there is nothing to compare (the brief, "Drift and orphans").
// The daily job visits every organization but those whose purge has started; once every step of an
// organization is done, its job records the run, and the run's last organization beats the
// `storage_reconciler` dead man's switch (src/switches.ts; Q41).

import { domain, type Services } from '@devresponse/voice-api-kit';
import {
  type OrgId,
  type OrgTransaction,
  RETENTION_DEFAULTS,
  storesThatMayHold,
  uploadFolder,
} from '@devresponse/voice-contracts';
import { sql } from 'kysely';
import { transcriptRetentionDays } from './cross-module.ts';
import { kdb, withKnowledge, withKnowledgePlatform } from './db.ts';
import { docs, emitDocument, findDocument, updateDocument } from './documents.ts';
import { type FactRef, writeFactChunk } from './fact-chunks.ts';
import { FactStore } from './facts.ts';
import { orgState } from './org-state.ts';
import { compareExternalSpaces } from './outbox.ts';
import { DocFailure } from './processing.ts';
import { chunksWithoutVectors } from './reembed.ts';

/**
 * How long a document may stay `queued` or `processing` without a change before the drift job fails
 * it (QUESTIONS.md Q30): every stage and every OCR page changes its row, so a day without one means no
 * job is working on it, even behind a long OCR queue.
 */
export const STUCK_DOCUMENT_MS = 86_400_000;

/** Rows deleted per statement, each batch in its own transaction. */
export const DRIFT_BATCH = 500;

const KEY_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;

/** The organization's file prefix, `orgs/{org}/files/`, under which every upload has its folder (`uploadFolder`). */
export function orgFilesPrefix(orgId: string): string {
  if (!KEY_SEGMENT.test(orgId)) throw new TypeError(`an organization ID in a key is 1 to 128 letters, digits, _ or -`);
  return `orgs/${orgId}/files/`;
}

/** What the drift jobs need beyond the services, from src/jobs.ts. */
export interface DriftOptions {
  /** Objects younger than this are never orphans: the longest processing time plus the staging window. */
  orphanAfterMs: number;
  /** Queues a fact's embedding in the transaction given (`knowledge.embed_fact`). */
  queueEmbedding: (tx: OrgTransaction, ref: FactRef) => Promise<void>;
  /** Queues the organization's re-embed (`knowledge.reembed_org`). */
  queueReembed: (orgId: string) => Promise<void>;
}

export interface DriftCounts {
  stuck: number;
  factChunks: number;
  questions: number;
  orphans: number;
  /** Chunks found without the active embedder's vector; the re-embed queued fills them. */
  withoutVectors: number;
  /** External index spaces compared with Postgres. */
  spacesCompared: number;
  /** External index spaces rebuilt because they differed from Postgres. */
  spacesResynced: number;
  /** External index spaces started for an index Ready or Live that had none of the organization. */
  spacesStarted: number;
}

function db(tx: OrgTransaction) {
  return kdb(tx);
}

// 1. Stuck documents ------------------------------------------------------------------------------

/** Fails each document no job has changed for STUCK_DOCUMENT_MS, with its `knowledge_document.failed` event. */
async function failStuckDocuments(s: Services, orgId: string): Promise<number> {
  const before = new Date(s.now().getTime() - STUCK_DOCUMENT_MS);
  const stuck = await withKnowledge(s.db, orgId, (tx) =>
    docs(tx)
      .selectFrom('knowledge.docs')
      .select('id')
      .where('status', 'in', ['queued', 'processing'])
      .where('purged_at', 'is', null)
      .where('updated_at', '<', before)
      .orderBy('id')
      .execute(),
  );
  let failed = 0;
  for (const { id } of stuck) {
    const settled = await withKnowledge(s.db, orgId, async (tx) => {
      // Locked and read again: a job that moved it meanwhile keeps it.
      const row = await findDocument(tx, id, true);
      if (row === null || (row.status !== 'queued' && row.status !== 'processing')) return false;
      if (new Date(row.updated_at).getTime() >= before.getTime()) return false;
      const stage = row.stage ?? 'extracting';
      // Saved, and waiting for the active external index to confirm its chunks (src/outbox.ts; Q16).
      const waiting = row.status === 'processing' && stage === 'indexing' && row.progress === 100;
      const timeout = new DocFailure(waiting ? 'search_index_sync_failed' : 'processing_timeout', stage);
      const updated = await updateDocument(tx, id, {
        status: 'failed',
        stage: null,
        progress: null,
        error: { code: timeout.code, message: timeout.message, retryable: timeout.retryable, stage },
        progress_event_at: null,
      });
      await emitDocument(domain(s, 'events'), tx, 'knowledge_document.failed', updated);
      return true;
    });
    if (settled) {
      failed += 1;
      s.logger.warn('knowledge.document_stuck', { org_id: orgId, document_id: id });
    }
  }
  return failed;
}

// 2. Fact chunks ------------------------------------------------------------------------------------

/** Writes the chunk of each FAQ and service that has none, and queues its embedding, one fact per transaction. */
async function backfillFactChunks(s: Services, orgId: string, options: DriftOptions): Promise<number> {
  const store = new FactStore({ now: s.now });
  const missing = await withKnowledge(s.db, orgId, async (tx) => {
    const chunked = await db(tx)
      .selectFrom('knowledge.chunks')
      .select('fact_id')
      .where('fact_id', 'is not', null)
      .execute();
    const have = new Set(chunked.map((row) => row.fact_id));
    const facts = [...(await store.list(tx, 'faq')), ...(await store.list(tx, 'service'))];
    return facts
      .filter((fact) => !have.has(fact.id))
      .map((fact) => ({ id: fact.id, kind: fact.kind as 'faq' | 'service' }));
  });
  let written = 0;
  for (const { id, kind } of missing) {
    const done = await withKnowledge(s.db, orgId, async (tx) => {
      // Read again in this transaction: a change meanwhile has written the chunk, or deleted the fact.
      const fact = kind === 'faq' ? await store.get(tx, 'faq', id) : await store.get(tx, 'service', id);
      if (fact === null) return false;
      const chunk = await db(tx)
        .selectFrom('knowledge.chunks')
        .select('id')
        .where('fact_id', '=', id)
        .executeTakeFirst();
      if (chunk !== undefined) return false;
      await writeFactChunk(tx, fact, s.now(), s.jobs.send);
      await options.queueEmbedding(tx, { orgId, factId: id });
      return true;
    });
    if (done) written += 1;
  }
  return written;
}

// 3. Unanswered questions ---------------------------------------------------------------------------

/**
 * Deletes the organization's unanswered questions older than its transcript retention (its
 * `transcript_retention_days` in the calls module's settings, or 1 calendar year as the database
 * counts it, as the retention purge of calls does), in batches.
 */
async function purgeQuestions(s: Services, orgId: string): Promise<number> {
  const org = await withKnowledgePlatform(s.db, async (tx) => {
    const found = await kdb(tx).selectFrom('core.orgs').select('id').where('id', '=', orgId).executeTakeFirst();
    return found === undefined ? undefined : { days: await transcriptRetentionDays(tx, orgId) };
  });
  if (org === undefined) return 0;
  const now = s.now();
  const days = org.days;
  const cutoff =
    days === null
      ? sql<Date>`${now}::timestamptz - make_interval(years => ${RETENTION_DEFAULTS.TRANSCRIPTS_YEARS})`
      : sql<Date>`${now}::timestamptz - make_interval(days => ${days})`;
  let deleted = 0;
  for (;;) {
    const result = await withKnowledge(s.db, orgId, (tx) =>
      sql`delete from knowledge.unanswered_questions where id in (
            select id from knowledge.unanswered_questions where created_at < ${cutoff} limit ${DRIFT_BATCH})`.execute(
        db(tx),
      ),
    );
    const n = Number(result.numAffectedRows ?? 0n);
    deleted += n;
    if (n < DRIFT_BATCH) break;
  }
  return deleted;
}

// 4. Orphaned objects -------------------------------------------------------------------------------

/**
 * The folders whose objects are owned: each live upload's (`UploadService.liveKeys`) and each
 * document's but the tombstones', whose upload a deletion has released while its files wait for step 4.
 */
async function ownedFolders(s: Services, orgId: string): Promise<string[]> {
  return withKnowledge(s.db, orgId, async (tx) => {
    const live = await domain(s, 'uploads').liveKeys(tx);
    const documents = await docs(tx)
      .selectFrom('knowledge.docs')
      .select('upload_id')
      .where('purged_at', 'is', null)
      .execute();
    return [...live.folders, ...documents.map((row) => uploadFolder(orgId as OrgId, row.upload_id))];
  });
}

/**
 * Lists the organization's file prefix in every store and deletes each object no folder owns that is
 * older than `orphanAfterMs`. The owners are read before the listing, so an object written after the
 * read is young and kept. A store that fails to delete an object keeps it for the next run; the run
 * then fails, so the job tries again.
 */
async function deleteOrphans(s: Services, orgId: string, orphanAfterMs: number): Promise<number> {
  const prefix = orgFilesPrefix(orgId);
  const owned = await ownedFolders(s, orgId);
  const before = s.now().getTime() - orphanAfterMs;
  let deleted = 0;
  let failed = 0;
  for (const { id, adapter } of storesThatMayHold(s.adapters)) {
    const orphans: string[] = [];
    for await (const object of adapter.list(prefix)) {
      if (owned.some((folder) => object.key.startsWith(folder))) continue;
      if (object.at.getTime() >= before) continue;
      orphans.push(object.key);
    }
    for (const key of orphans) {
      try {
        await adapter.delete(key);
        deleted += 1;
        s.logger.info('knowledge.orphan_deleted', { org_id: orgId, adapter: id, key });
      } catch (error) {
        failed += 1;
        s.logger.warn('knowledge.orphan_delete_failed', {
          org_id: orgId,
          adapter: id,
          key,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
  }
  if (failed > 0) throw new Error(`${failed} orphaned objects of the organization could not be deleted`);
  return deleted;
}

/**
 * Queues the organization's re-embed when any chunk lacks the active embedder's vector (QUESTIONS.md
 * Q34). An embeddings dependency with no binding checks nothing: a log line says so.
 */
async function checkVectors(s: Services, orgId: string, options: DriftOptions): Promise<number> {
  let fingerprint: string;
  try {
    fingerprint = s.adapters.adapterFor('embeddings').fingerprint;
  } catch (error) {
    s.logger.warn('knowledge.drift_vectors_unchecked', {
      org_id: orgId,
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
  const missing = await chunksWithoutVectors(s, orgId, fingerprint);
  if (missing > 0) await options.queueReembed(orgId);
  return missing;
}

/**
 * Runs the drift job's steps for one organization. For one the kit deleted, the steps that would embed
 * (2 and 5) are left out: it takes no calls, and its knowledge waits for its purge (Q42). Its
 * retention (3) and its orphans (4) still run.
 */
export async function driftOrg(s: Services, orgId: string, options: DriftOptions): Promise<DriftCounts> {
  const live = (await orgState(s, orgId)) === 'live';
  const stuck = await failStuckDocuments(s, orgId);
  const factChunks = live ? await backfillFactChunks(s, orgId, options) : 0;
  const questions = await purgeQuestions(s, orgId);
  const orphans = await deleteOrphans(s, orgId, options.orphanAfterMs);
  const withoutVectors = live ? await checkVectors(s, orgId, options) : 0;
  const spaces = await compareExternalSpaces(s, orgId);
  return {
    stuck,
    factChunks,
    questions,
    orphans,
    withoutVectors,
    spacesCompared: spaces.compared,
    spacesResynced: spaces.resynced,
    spacesStarted: spaces.started,
  };
}

/**
 * Every organization the drift job visits, in ID order: all but those whose purge has started, whose
 * rows and objects are the purge's to delete and check (7.7 "Organization purge"), so no step races it
 * and no run writes a row of the organization after it.
 */
export async function driftOrgs(s: Services): Promise<string[]> {
  const rows = await withKnowledgePlatform(s.db, (tx) =>
    sql<{ id: string }>`
      SELECT o.id FROM core.orgs o
      WHERE NOT EXISTS (SELECT 1 FROM core.deletions d WHERE d.org_id = o.id AND d.subject = 'org')
      ORDER BY o.id
    `.execute(kdb(tx)),
  );
  return rows.rows.map((row) => row.id);
}

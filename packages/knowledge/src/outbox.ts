// The index outbox for external search indexes (design 7.6 "Writes", "Freshness", "Drift", "Switching
// to an external index"; 7.7 "Rebuilds"; QUESTIONS.md Q16, Q36 to Q40). Postgres searches its own
// tables and needs no writes. An external index (turbopuffer, Kosha: Wave 3) gets every chunk change
// through `kb_index_outbox`, written in the transaction of the change: one row per external space
// (adapter and generation) that isn't retired. The `knowledge.index_sync` job applies an
// organization's rows in order, coalesced per document: an upsert that a later removal supersedes is
// dropped, and an upsert and a removal for one document never share a request. Upserts read the
// chunk and its vector from Postgres when they are applied, so a row never carries stale text.
//
// An external space is searched only once it is verified: its count and a sample of chunk IDs match
// Postgres. A backfill or a resync drops the space and writes every chunk again, as rows for that
// index alone, while Postgres answers the organization's searches. While an external index is the
// active one, a processed document waits in `indexing` until its chunks are confirmed there (Q16).

import { domain, jobServices, type Services } from '@devresponse/voice-api-kit';
import {
  DOC_PROGRESS_EVENT_MIN_INTERVAL_MS,
  DomainError,
  type IndexedChunk,
  type IndexSpace,
  type OrgTransaction,
  type SearchIndex,
  VendorError,
} from '@devresponse/voice-contracts';
import { orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { defineJob, type JobDefinition, type JobSender } from '@devresponse/voice-jobs';
import { sql } from 'kysely';
import { z } from 'zod';
import { emitDocument, findDocument, updateDocument } from './documents.ts';
import { POSTGRES_INDEX } from './generations.ts';
import type { KnowledgeDatabase } from './tables.ts';

/** Outbox rows an applier batch reads, for one index. */
export const OUTBOX_BATCH = 500;

/** Chunks per upsert request. */
export const UPSERT_BATCH = 100;

/** Chunk IDs per `presentIds` request. */
export const PRESENT_IDS_BATCH = 1_000;

/** Chunk IDs a verification or a drift check samples (7.6 "Drift": "a sample of IDs"). */
export const ID_SAMPLE = 20;

type SpaceStatus = 'building' | 'active' | 'retired';

/** An external space as `kb_index_state` keeps it. */
interface SpaceRow {
  adapter: string;
  generation: number;
  fingerprint: string;
  status: SpaceStatus;
  chunk_count: number;
  verified_at: Date | null;
}

/** A chunk as the outbox names it: its ID and its document's, or its FAQ's or service's (Q7). */
export interface ChunkRef {
  chunkId: string;
  docKey: string;
}

type Operation = 'upsert' | 'remove' | 'drop_space';

interface OutboxRow {
  id: string;
  generation: number;
  operation: Operation;
  chunk_id: string | null;
  doc_id: string | null;
}

function db(tx: OrgTransaction) {
  return orgDb<KnowledgeDatabase>(tx);
}

/**
 * The active search adapter's ID, as new searches use it; Postgres when the lookup has no binding for
 * the search index, as in a process that doesn't search.
 */
export function activeSearchAdapter(s: Pick<Services, 'adapters'>): string {
  try {
    return s.adapters.adapterFor('search.index').id;
  } catch {
    return POSTGRES_INDEX;
  }
}

/** The organization's external spaces that take writes (not retired), by adapter then generation. */
async function liveExternalSpaces(tx: OrgTransaction): Promise<SpaceRow[]> {
  const rows = await db(tx)
    .selectFrom('kb_index_state')
    .select(['adapter', 'generation', 'fingerprint', 'status', 'chunk_count', 'verified_at'])
    .where('adapter', '!=', POSTGRES_INDEX)
    .where('status', '!=', 'retired')
    .orderBy('adapter')
    .orderBy('generation')
    .execute();
  return rows.map((row) => ({ ...row, status: row.status as SpaceStatus }));
}

/** Sends the organization's sync in the caller's transaction (it then exists only if that commits). */
export async function queueSync(send: JobSender, tx: OrgTransaction): Promise<void> {
  await send(indexSyncJob, { orgId: tx.orgId }, { tx, singletonKey: tx.orgId });
}

/** `search_index.progress` for an external space, in the transaction that changed it (contracts Q27). */
async function emitSpaceProgress(
  s: Services,
  tx: OrgTransaction,
  space: Pick<SpaceRow, 'adapter' | 'generation' | 'fingerprint' | 'status' | 'verified_at'>,
  counts: { indexed: number; total: number | null },
): Promise<void> {
  await domain(s, 'events').emit(tx, {
    type: 'search_index.progress',
    data: {
      adapter: space.adapter,
      generation: space.generation,
      fingerprint: space.fingerprint,
      status: space.status,
      chunks_indexed: counts.indexed,
      chunks_total: counts.total,
      verified_at: space.verified_at === null ? null : space.verified_at.toISOString(),
    },
  });
}

// Writing -------------------------------------------------------------------------------------------

/**
 * Queues upserts of the chunks in every external space of the generations given (those where the
 * chunks now hold a vector), and the organization's sync. Nothing while it has no external space.
 * Answers whether it queued the sync.
 */
export async function queueUpserts(
  send: JobSender,
  tx: OrgTransaction,
  chunks: readonly ChunkRef[],
  generations: readonly number[],
): Promise<boolean> {
  if (chunks.length === 0 || generations.length === 0) return false;
  const spaces = (await liveExternalSpaces(tx)).filter((space) => generations.includes(space.generation));
  if (spaces.length === 0) return false;
  for (const space of spaces) {
    for (let at = 0; at < chunks.length; at += OUTBOX_BATCH) {
      await db(tx)
        .insertInto('kb_index_outbox')
        .values(
          chunks.slice(at, at + OUTBOX_BATCH).map((chunk) => ({
            org_id: tx.orgId,
            adapter: space.adapter,
            generation: space.generation,
            operation: 'upsert' as const,
            chunk_id: chunk.chunkId,
            doc_id: chunk.docKey,
          })),
        )
        .execute();
    }
  }
  await queueSync(send, tx);
  return true;
}

/**
 * Queues the removal of a document's chunks, or a FAQ's or service's, from every external space, and
 * the organization's sync. Its rows still pending are dropped first: the removal supersedes them, so
 * nothing sent before it can bring the chunks back (7.7 deletion step 1; QUESTIONS.md Q27).
 */
export async function queueRemoval(send: JobSender, tx: OrgTransaction, docKey: string): Promise<void> {
  const spaces = await liveExternalSpaces(tx);
  if (spaces.length === 0) return;
  await db(tx).deleteFrom('kb_index_outbox').where('doc_id', '=', docKey).where('applied_at', 'is', null).execute();
  await db(tx)
    .insertInto('kb_index_outbox')
    .values(
      spaces.map((space) => ({
        org_id: tx.orgId,
        adapter: space.adapter,
        generation: space.generation,
        operation: 'remove' as const,
        chunk_id: null,
        doc_id: docKey,
      })),
    )
    .execute();
  await queueSync(send, tx);
}

/**
 * Builds the adapter's space of the generation again from Postgres (a backfill, a resync, or a new
 * generation of a re-embed): the space is `building`, so Postgres answers the organization's searches
 * meanwhile; its pending rows are dropped; and the outbox gets a `drop_space` row, then an upsert for
 * every chunk holding a vector in the generation. Rows written after these follow them, so a write
 * made during the backfill is never missed (7.6 "It starts from a mark in the outbox").
 */
export async function rebuildSpace(
  s: Services,
  tx: OrgTransaction,
  adapter: string,
  generation: number,
  fingerprint: string,
): Promise<void> {
  if (adapter === POSTGRES_INDEX) throw new TypeError('Postgres searches its own tables: it has no space to build');
  await db(tx)
    .insertInto('kb_index_state')
    .values({ org_id: tx.orgId, adapter, generation, fingerprint, status: 'building', chunk_count: 0 })
    .onConflict((conflict) =>
      conflict
        .columns(['org_id', 'adapter', 'generation'])
        .doUpdateSet({ fingerprint, status: 'building', chunk_count: 0, verified_at: null }),
    )
    .execute();
  await db(tx)
    .deleteFrom('kb_index_outbox')
    .where('adapter', '=', adapter)
    .where('generation', '=', generation)
    .where('applied_at', 'is', null)
    .execute();
  await db(tx)
    .insertInto('kb_index_outbox')
    .values({ org_id: tx.orgId, adapter, generation, operation: 'drop_space' })
    .execute();
  const written = await sql`
    INSERT INTO kb_index_outbox (org_id, adapter, generation, operation, chunk_id, doc_id)
    SELECT v.org_id, ${adapter}, ${generation}, 'upsert', v.chunk_id, coalesce(c.doc_id, c.fact_id)
    FROM kb_vectors v
    JOIN kb_chunks c ON c.org_id = v.org_id AND c.id = v.chunk_id
    LEFT JOIN kb_docs d ON d.org_id = c.org_id AND d.id = c.doc_id
    WHERE v.org_id = ${tx.orgId} AND v.generation = ${generation} AND v.embedding IS NOT NULL
      AND (d.id IS NULL OR d.status <> 'deleting')
    ORDER BY v.chunk_id
  `.execute(db(tx));
  await emitSpaceProgress(
    s,
    tx,
    { adapter, generation, fingerprint, status: 'building', verified_at: null },
    // A new generation of a re-embed has no vector yet: its chunks come as they are embedded.
    { indexed: 0, total: Number(written.numAffectedRows ?? 0) || null },
  );
  await queueSync(s.jobs.send, tx);
}

/**
 * For a new Postgres generation of a re-embed: a building space in each external index that holds one
 * of the organization's live spaces, filled through the outbox as the generation gets its vectors.
 */
export async function startExternalGeneration(
  s: Services,
  tx: OrgTransaction,
  generation: number,
  fingerprint: string,
): Promise<void> {
  const adapters = new Set((await liveExternalSpaces(tx)).map((space) => space.adapter));
  for (const adapter of adapters) await rebuildSpace(s, tx, adapter, generation, fingerprint);
}

/**
 * Retires every external space of the generation, with the Postgres generation it mirrors (7.6: "n
 * is dropped"): searches stop using it at once, its pending rows are dropped, and the outbox drops it
 * from the index.
 */
export async function retireExternalSpaces(s: Services, tx: OrgTransaction, generation: number): Promise<void> {
  const spaces = (await liveExternalSpaces(tx)).filter((space) => space.generation === generation);
  for (const space of spaces) {
    await db(tx)
      .updateTable('kb_index_state')
      .set({ status: 'retired' })
      .where('adapter', '=', space.adapter)
      .where('generation', '=', generation)
      .execute();
    await db(tx)
      .deleteFrom('kb_index_outbox')
      .where('adapter', '=', space.adapter)
      .where('generation', '=', generation)
      .where('applied_at', 'is', null)
      .execute();
    await db(tx)
      .insertInto('kb_index_outbox')
      .values({ org_id: tx.orgId, adapter: space.adapter, generation, operation: 'drop_space' })
      .execute();
    await emitSpaceProgress(s, tx, { ...space, status: 'retired' }, { indexed: space.chunk_count, total: null });
  }
  if (spaces.length > 0) await queueSync(s.jobs.send, tx);
}

/**
 * Whether a document saved now waits for the outbox before it is `ready` (QUESTIONS.md Q16): while
 * an external index is the active one and holds the organization's active space. Otherwise Postgres
 * answers its searches, and the commit that saves the chunks confirms them.
 */
export async function waitsForExternalIndex(s: Services, tx: OrgTransaction): Promise<boolean> {
  const active = activeSearchAdapter(s);
  if (active === POSTGRES_INDEX) return false;
  const space = await db(tx)
    .selectFrom('kb_index_state')
    .select('generation')
    .where('adapter', '=', active)
    .where('status', '=', 'active')
    .executeTakeFirst();
  return space !== undefined;
}

/**
 * Whether the organization exists and the kit hasn't deleted it. A deleted organization's knowledge
 * waits for its purge, which drops its spaces in every external index (7.7 "Organization purge"):
 * nothing is sent to an index for it any more, so no write can bring a space back after the purge
 * dropped it, and nothing is kept current for an organization that takes no calls.
 */
async function orgState(s: Services, orgId: string): Promise<'live' | 'deleted' | 'missing'> {
  const org = await withPlatform(s.db, (tx) =>
    platformDb(tx).selectFrom('orgs').select('kit_status').where('id', '=', orgId).executeTakeFirst(),
  );
  if (org === undefined) return 'missing';
  return org.kit_status === 'deleted' ? 'deleted' : 'live';
}

// Coalescing ----------------------------------------------------------------------------------------

/** What one space's rows come to, applied in this order. */
export interface SpacePlan {
  /** Drop the space first: a `drop_space` row stood among the rows, and every row before it is moot. */
  drop: boolean;
  /** Documents, FAQs and services whose chunks are removed, after the drop. */
  removeDocs: string[];
  /** Single chunks removed. */
  removeChunks: string[];
  /** Chunks upserted, after every removal, each once. */
  upserts: ChunkRef[];
}

/**
 * Coalesces one space's rows, oldest first, into the requests that leave the index as the rows would
 * (7.6 "Writes"): rows before the last `drop_space` are dropped with the space; an upsert that a later
 * removal of its document or of itself supersedes is dropped; removals go before upserts, so a
 * document's upserts after its removal still land, and a document's upsert and removal never share a
 * request.
 */
export function coalesce(rows: readonly Pick<OutboxRow, 'operation' | 'chunk_id' | 'doc_id'>[]): SpacePlan {
  let start = 0;
  rows.forEach((row, i) => {
    if (row.operation === 'drop_space') start = i + 1;
  });
  const live = rows.slice(start);
  const docRemoved = new Map<string, number>();
  const chunkRemoved = new Map<string, number>();
  live.forEach((row, i) => {
    if (row.operation !== 'remove') return;
    if (row.chunk_id !== null) chunkRemoved.set(row.chunk_id, i);
    else if (row.doc_id !== null) docRemoved.set(row.doc_id, i);
  });
  const upserts = new Map<string, ChunkRef>();
  live.forEach((row, i) => {
    if (row.operation !== 'upsert' || row.chunk_id === null || row.doc_id === null) return;
    if ((docRemoved.get(row.doc_id) ?? -1) > i || (chunkRemoved.get(row.chunk_id) ?? -1) > i) return;
    upserts.delete(row.chunk_id);
    upserts.set(row.chunk_id, { chunkId: row.chunk_id, docKey: row.doc_id });
  });
  return {
    drop: start > 0,
    removeDocs: [...docRemoved.keys()],
    removeChunks: [...chunkRemoved.keys()],
    upserts: [...upserts.values()],
  };
}

// Applying ------------------------------------------------------------------------------------------

/**
 * The chunks as the index takes them, read now under row-level security: each with its vector in the
 * generation. A chunk deleted since, one without a vector there yet (its upsert comes with the
 * vector), and one of a document being deleted are left out.
 */
async function indexedChunks(
  s: Services,
  orgId: string,
  generation: number,
  chunkIds: readonly string[],
): Promise<IndexedChunk[]> {
  const rows = await withOrg(s.db, orgId, (tx) =>
    db(tx)
      .selectFrom('kb_chunks as c')
      .innerJoin('kb_vectors as v', (join) =>
        join.onRef('v.org_id', '=', 'c.org_id').onRef('v.chunk_id', '=', 'c.id').on('v.generation', '=', generation),
      )
      .leftJoin('kb_docs as d', (join) => join.onRef('d.org_id', '=', 'c.org_id').onRef('d.id', '=', 'c.doc_id'))
      .select(['c.id', 'c.doc_id', 'c.fact_id', 'c.text', 'c.language', 'c.kind', 'v.embedding'])
      .where('c.id', 'in', [...chunkIds])
      .where('v.embedding', 'is not', null)
      .where((eb) => eb.or([eb('d.id', 'is', null), eb('d.status', '!=', 'deleting')]))
      .orderBy('c.id')
      .execute(),
  );
  return rows.map((row) => ({
    id: row.id,
    docId: (row.doc_id ?? row.fact_id) as string,
    text: row.text,
    vector: JSON.parse(row.embedding as string) as number[],
    lang: row.language,
    kind: row.kind,
  }));
}

/**
 * Sends one space's plan to the index: the drop, the removals, then the upserts, into a space ensured
 * first, since a drop or a change outside Voice may have left none. Answers how many chunks it upserted.
 */
async function applyPlan(s: Services, index: SearchIndex, space: IndexSpace, plan: SpacePlan): Promise<number> {
  if (plan.drop) await index.dropSpace(space);
  for (const docId of plan.removeDocs) await index.remove(space, { docId });
  for (let at = 0; at < plan.removeChunks.length; at += UPSERT_BATCH) {
    await index.remove(space, { chunkIds: plan.removeChunks.slice(at, at + UPSERT_BATCH) });
  }
  if (plan.drop || plan.upserts.length > 0) await index.ensureSpace(space);
  let upserted = 0;
  for (let at = 0; at < plan.upserts.length; at += UPSERT_BATCH) {
    const ids = plan.upserts.slice(at, at + UPSERT_BATCH).map((chunk) => chunk.chunkId);
    const chunks = await indexedChunks(s, space.orgId, space.generation, ids);
    if (chunks.length === 0) continue;
    await index.upsert(space, chunks);
    upserted += chunks.length;
  }
  return upserted;
}

/**
 * Counts what a building space took, and sends its progress at most once every
 * DOC_PROGRESS_EVENT_MIN_INTERVAL_MS per space while it fills (contracts Q27). The first comes that long
 * after the sync started, so never sooner after the `building` event that started the space, which a
 * write committed before the sync ran; a sync that fills a space at once sends none between that one
 * and its `active`.
 */
class SpacePacer {
  readonly #s: Services;
  readonly #startedAt: number;
  readonly #lastAt = new Map<string, number>();

  constructor(s: Services) {
    this.#s = s;
    this.#startedAt = s.now().getTime();
  }

  async filled(orgId: string, space: SpaceRow, upserted: number): Promise<void> {
    if (space.status !== 'building' || upserted === 0) return;
    const key = `${space.adapter}\n${space.generation}`;
    const now = this.#s.now().getTime();
    await withOrg(this.#s.db, orgId, async (tx) => {
      const row = await db(tx)
        .updateTable('kb_index_state')
        .set((eb) => ({ chunk_count: eb('chunk_count', '+', upserted) }))
        .where('adapter', '=', space.adapter)
        .where('generation', '=', space.generation)
        .where('status', '=', 'building')
        .returning(['chunk_count'])
        .executeTakeFirst();
      const last = this.#lastAt.get(key) ?? this.#startedAt;
      if (row === undefined || now - last < DOC_PROGRESS_EVENT_MIN_INTERVAL_MS) return;
      await emitSpaceProgress(this.#s, tx, space, { indexed: row.chunk_count, total: null });
      this.#lastAt.set(key, now);
    });
  }
}

/**
 * Applies the organization's pending rows for one index, a batch at a time, oldest first. A space that
 * is retired takes only its drop; rows for a space that no longer exists are moot. Each batch is
 * marked applied once the index took it, so a failed run sends it again, which leaves the index as
 * once would: upserts are by chunk ID and removals by document.
 */
async function applyIndexRows(
  s: Services,
  orgId: string,
  adapter: string,
  index: SearchIndex,
  pacer: SpacePacer,
): Promise<{ applied: number; upserted: number }> {
  let applied = 0;
  let upserted = 0;
  for (;;) {
    const { rows, spaces } = await withOrg(s.db, orgId, async (tx) => ({
      rows: (await db(tx)
        .selectFrom('kb_index_outbox')
        .select(['id', 'generation', 'operation', 'chunk_id', 'doc_id'])
        .where('adapter', '=', adapter)
        .where('applied_at', 'is', null)
        .orderBy('id')
        .limit(OUTBOX_BATCH)
        .execute()) as OutboxRow[],
      spaces: await db(tx)
        .selectFrom('kb_index_state')
        .select(['adapter', 'generation', 'fingerprint', 'status', 'chunk_count', 'verified_at'])
        .where('adapter', '=', adapter)
        .execute(),
    }));
    if (rows.length === 0) return { applied, upserted };
    const byGeneration = new Map<number, OutboxRow[]>();
    for (const row of rows) byGeneration.set(row.generation, [...(byGeneration.get(row.generation) ?? []), row]);
    for (const [generation, group] of byGeneration) {
      const state = spaces.find((space) => space.generation === generation) as SpaceRow | undefined;
      if (state === undefined) continue;
      const space = { orgId, generation, fingerprint: state.fingerprint };
      if (state.status === 'retired') {
        if (group.some((row) => row.operation === 'drop_space')) await index.dropSpace(space);
        continue;
      }
      const sent = await applyPlan(s, index, space, coalesce(group));
      await pacer.filled(orgId, state, sent);
      upserted += sent;
    }
    await withOrg(s.db, orgId, (tx) =>
      db(tx)
        .updateTable('kb_index_outbox')
        .set({ applied_at: s.now() })
        .where(
          'id',
          'in',
          rows.map((row) => row.id),
        )
        .execute(),
    );
    applied += rows.length;
  }
}

/** Chunks of the generation that an external space of it must hold: those with a vector, of documents not being deleted. */
function expectedChunks(tx: OrgTransaction, generation: number) {
  return db(tx)
    .selectFrom('kb_vectors as v')
    .innerJoin('kb_chunks as c', (join) => join.onRef('c.org_id', '=', 'v.org_id').onRef('c.id', '=', 'v.chunk_id'))
    .leftJoin('kb_docs as d', (join) => join.onRef('d.org_id', '=', 'c.org_id').onRef('d.id', '=', 'c.doc_id'))
    .where('v.generation', '=', generation)
    .where('v.embedding', 'is not', null)
    .where((eb) => eb.or([eb('d.id', 'is', null), eb('d.status', '!=', 'deleting')]));
}

export interface SpaceComparison {
  expected: number;
  counted: number;
  /** Sampled chunk IDs the index didn't hold. */
  missing: number;
}

/**
 * Compares an external space with Postgres (7.6 "Drift"): the chunks it must hold against its count,
 * and a sample of their IDs against `presentIds`, read consistently (contracts Q14).
 */
export async function compareSpace(
  s: Services,
  orgId: string,
  index: SearchIndex,
  space: IndexSpace,
): Promise<SpaceComparison> {
  const { expected, sample } = await withOrg(s.db, orgId, async (tx) => {
    const counted = await expectedChunks(tx, space.generation)
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirst();
    const sampled = await expectedChunks(tx, space.generation)
      .select('v.chunk_id')
      .orderBy(sql`random()`)
      .limit(ID_SAMPLE)
      .execute();
    return { expected: Number(counted?.n ?? 0), sample: sampled.map((row) => row.chunk_id) };
  });
  const counted = await index.count(space);
  const present = sample.length === 0 ? [] : await index.presentIds(space, sample);
  return { expected, counted, missing: sample.length - new Set(present).size };
}

/** Whether the organization has rows not yet applied for the index's space of the generation. */
async function hasPending(tx: OrgTransaction, adapter: string, generation: number): Promise<boolean> {
  const row = await db(tx)
    .selectFrom('kb_index_outbox')
    .select('id')
    .where('adapter', '=', adapter)
    .where('generation', '=', generation)
    .where('applied_at', 'is', null)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Verifies each building external space whose rows are all applied and whose Postgres generation is
 * the active one: it becomes `active` when it holds every chunk it must, and is searched from then on.
 * A space that differs stays `building` (Postgres answers), and the log says by how much.
 */
async function verifySpaces(s: Services, orgId: string, failed: Set<string>): Promise<number> {
  const candidates = await withOrg(s.db, orgId, async (tx) => {
    const building = (await liveExternalSpaces(tx)).filter((space) => space.status === 'building');
    const ready: SpaceRow[] = [];
    for (const space of building) {
      const mirrored = await db(tx)
        .selectFrom('kb_index_state')
        .select('status')
        .where('adapter', '=', POSTGRES_INDEX)
        .where('generation', '=', space.generation)
        .executeTakeFirst();
      if (mirrored?.status === 'active' && !(await hasPending(tx, space.adapter, space.generation))) ready.push(space);
    }
    return ready;
  });
  let verified = 0;
  for (const space of candidates) {
    if (failed.has(space.adapter)) continue;
    const index = s.adapters.adapter('search.index', space.adapter);
    if (index === null) continue;
    const target = { orgId, generation: space.generation, fingerprint: space.fingerprint };
    let comparison: SpaceComparison;
    try {
      comparison = await compareSpace(s, orgId, index, target);
    } catch (error) {
      failed.add(space.adapter);
      s.logger.warn('knowledge.index_verify_failed', {
        org_id: orgId,
        adapter: space.adapter,
        generation: space.generation,
        ...failureOf(error),
      });
      continue;
    }
    if (comparison.counted !== comparison.expected || comparison.missing > 0) {
      s.logger.warn('knowledge.index_unverified', {
        org_id: orgId,
        adapter: space.adapter,
        generation: space.generation,
        ...comparison,
      });
      continue;
    }
    const done = await withOrg(s.db, orgId, async (tx) => {
      const still = await db(tx)
        .selectFrom('kb_index_state')
        .select('status')
        .where('adapter', '=', space.adapter)
        .where('generation', '=', space.generation)
        .forUpdate()
        .executeTakeFirst();
      // A write since the comparison waits in the outbox: the next run verifies with it applied.
      if (still?.status !== 'building' || (await hasPending(tx, space.adapter, space.generation))) return false;
      const verifiedAt = s.now();
      await db(tx)
        .updateTable('kb_index_state')
        .set({ status: 'active', chunk_count: comparison.counted, verified_at: verifiedAt })
        .where('adapter', '=', space.adapter)
        .where('generation', '=', space.generation)
        .execute();
      await emitSpaceProgress(
        s,
        tx,
        { ...space, status: 'active', verified_at: verifiedAt },
        { indexed: comparison.counted, total: comparison.expected },
      );
      return true;
    });
    if (done) verified += 1;
  }
  return verified;
}

/**
 * Makes `ready` each document waiting in `indexing` (saved, progress 100) once its chunks are
 * confirmed in the active index (QUESTIONS.md Q16): at once when Postgres answers the organization's
 * searches (Postgres is active, or the active index holds no active space of it), otherwise when the
 * active space holds every one of its chunks that has a vector in that generation.
 */
async function confirmDocuments(s: Services, orgId: string, failed: Set<string>): Promise<number> {
  const { waiting, space } = await withOrg(s.db, orgId, async (tx) => {
    const active = activeSearchAdapter(s);
    return {
      waiting: await db(tx)
        .selectFrom('kb_docs')
        .select('id')
        .where('status', '=', 'processing')
        .where('stage', '=', 'indexing')
        .where('progress', '=', 100)
        .where('purged_at', 'is', null)
        .orderBy('id')
        .execute(),
      space:
        active === POSTGRES_INDEX
          ? undefined
          : await db(tx)
              .selectFrom('kb_index_state')
              .select(['adapter', 'generation', 'fingerprint'])
              .where('adapter', '=', active)
              .where('status', '=', 'active')
              .orderBy('generation', 'desc')
              .executeTakeFirst(),
    };
  });
  if (waiting.length === 0) return 0;
  const index = space === undefined ? null : s.adapters.adapter('search.index', space.adapter);
  if (space !== undefined && (index === null || failed.has(space.adapter))) return 0;
  let confirmed = 0;
  for (const { id } of waiting) {
    if (space !== undefined && index !== null) {
      const ids = await withOrg(s.db, orgId, async (tx) =>
        (
          await db(tx)
            .selectFrom('kb_chunks as c')
            .innerJoin('kb_vectors as v', (join) =>
              join
                .onRef('v.org_id', '=', 'c.org_id')
                .onRef('v.chunk_id', '=', 'c.id')
                .on('v.generation', '=', space.generation),
            )
            .select('c.id')
            .where('c.doc_id', '=', id)
            .where('v.embedding', 'is not', null)
            .execute()
        ).map((row) => row.id),
      );
      const target = { orgId, generation: space.generation, fingerprint: space.fingerprint };
      let present = 0;
      for (let at = 0; at < ids.length; at += PRESENT_IDS_BATCH) {
        present += new Set(await index.presentIds(target, ids.slice(at, at + PRESENT_IDS_BATCH))).size;
      }
      if (present < ids.length) continue;
    }
    const made = await withOrg(s.db, orgId, async (tx) => {
      const row = await findDocument(tx, id, true);
      if (row === null || row.status !== 'processing' || row.stage !== 'indexing' || row.progress !== 100) return false;
      const ready = await updateDocument(tx, id, {
        status: 'ready',
        stage: null,
        progress: null,
        progress_event_at: null,
      });
      await emitDocument(domain(s, 'events'), tx, 'knowledge_document.ready', ready);
      return true;
    });
    if (made) confirmed += 1;
  }
  return confirmed;
}

export interface SyncResult {
  /** Spaces started for an external index Ready or Live that had none at the active generation. */
  started: number;
  /** Outbox rows applied. */
  applied: number;
  /** Chunks sent to the indexes. */
  upserted: number;
  /** Spaces verified and made active. */
  verified: number;
  /** Documents made ready. */
  confirmed: number;
}

/**
 * The `knowledge.index_sync` job's work for one organization: starts the space of each external index
 * Ready or Live that has none at the active generation (Q39); marks applied the rows written before
 * they named an index (Q36); applies each index's rows; verifies the building spaces that caught up;
 * and confirms the documents waiting for the active index. An index that fails keeps its rows, and
 * the run fails once the others are done, so the job tries again. For an organization the kit deleted
 * it sends nothing, and only marks its rows applied (`orgState`).
 */
export async function syncOrg(s: Services, orgId: string): Promise<SyncResult> {
  if ((await orgState(s, orgId)) !== 'live') {
    // Its rows are moot: they are marked applied, so they never count as the outbox's lag.
    const moot = await withOrg(s.db, orgId, (tx) =>
      db(tx).updateTable('kb_index_outbox').set({ applied_at: s.now() }).where('applied_at', 'is', null).execute(),
    );
    const applied = moot.reduce((sum, result) => sum + Number(result.numUpdatedRows), 0);
    return { started: 0, applied, upserted: 0, verified: 0, confirmed: 0 };
  }
  const started = (await ensureSpaces(s, orgId, currentExternalAdapters(s))).length;
  const adapters = await withOrg(s.db, orgId, async (tx) => {
    // A row without an index is a deletion's removal from before the column: the deletion's own job
    // removes the document from every external index and checks a count of zero (7.7 step 2).
    await db(tx)
      .updateTable('kb_index_outbox')
      .set({ applied_at: s.now() })
      .where('adapter', 'is', null)
      .where('applied_at', 'is', null)
      .execute();
    const rows = await db(tx)
      .selectFrom('kb_index_outbox')
      .select('adapter')
      .distinct()
      .where('applied_at', 'is', null)
      .orderBy('adapter')
      .execute();
    return rows.map((row) => row.adapter as string);
  });
  const failed = new Set<string>();
  const pacer = new SpacePacer(s);
  let applied = 0;
  let upserted = 0;
  for (const adapter of adapters) {
    const index = s.adapters.adapter('search.index', adapter);
    if (index === null) {
      failed.add(adapter);
      s.logger.error('knowledge.index_adapter_missing', { org_id: orgId, adapter });
      continue;
    }
    try {
      const done = await applyIndexRows(s, orgId, adapter, index, pacer);
      applied += done.applied;
      upserted += done.upserted;
    } catch (error) {
      failed.add(adapter);
      s.logger.warn('knowledge.index_sync_failed', { org_id: orgId, adapter, ...failureOf(error) });
    }
  }
  const verified = await verifySpaces(s, orgId, failed);
  let confirmed = 0;
  try {
    confirmed = await confirmDocuments(s, orgId, failed);
  } catch (error) {
    failed.add(activeSearchAdapter(s));
    s.logger.warn('knowledge.index_confirm_failed', { org_id: orgId, ...failureOf(error) });
  }
  if (failed.size > 0) {
    throw new Error(`the index outbox of ${orgId} is behind on ${[...failed].sort().join(', ')}`);
  }
  return { started, applied, upserted, verified, confirmed };
}

const OrgSyncData = z.strictObject({ orgId: z.string().min(1) });

/**
 * One organization's outbox (`syncOrg`), sent in the transaction of every write it holds, keyed by the
 * organization: one waits and one runs, so a write made while it runs gets one more run. A failing
 * index is tried again for about two hours; the sweep queues the organization again after that.
 */
export const indexSyncJob: JobDefinition<typeof OrgSyncData> = defineJob({
  name: 'knowledge.index_sync',
  data: OrgSyncData,
  policy: 'stately',
  timeoutSeconds: 1_800,
  retry: { limit: 10, delaySeconds: 30, backoff: true, maxDelaySeconds: 900 },
  async run(job) {
    const result = await syncOrg(jobServices(job), job.data.orgId);
    job.logger.info('knowledge index sync done', { org: job.data.orgId, ...result });
  },
});

// Upkeep: drift, resync, prepare, the operator's view ----------------------------------------------

/** The organization's active Postgres generation, or undefined while it has no knowledge. */
async function activeGeneration(tx: OrgTransaction): Promise<{ generation: number; fingerprint: string } | undefined> {
  return db(tx)
    .selectFrom('kb_index_state')
    .select(['generation', 'fingerprint'])
    .where('adapter', '=', POSTGRES_INDEX)
    .where('status', '=', 'active')
    .orderBy('generation', 'desc')
    .executeTakeFirst();
}

/** The external indexes that must be current: every one Ready or Live in the binding (7.4). */
function currentExternalAdapters(s: Services): string[] {
  try {
    return s.adapters
      .adapters('search.index')
      .filter((entry) => entry.id !== POSTGRES_INDEX && entry.level !== 'coded')
      .map((entry) => entry.id);
  } catch {
    return [];
  }
}

/**
 * Starts the space of each named external index that lacks one at the organization's active
 * generation (a backfill). Answers the indexes it started.
 */
export async function ensureSpaces(s: Services, orgId: string, adapters: readonly string[]): Promise<string[]> {
  if (adapters.length === 0) return [];
  return withOrg(s.db, orgId, async (tx) => {
    const active = await activeGeneration(tx);
    if (active === undefined) return [];
    const live = await liveExternalSpaces(tx);
    const started: string[] = [];
    for (const adapter of adapters) {
      if (live.some((space) => space.adapter === adapter && space.generation === active.generation)) continue;
      await rebuildSpace(s, tx, adapter, active.generation, active.fingerprint);
      started.push(adapter);
    }
    return started;
  });
}

export interface DriftComparison {
  /** External spaces of the active generation compared. */
  compared: number;
  /** Spaces rebuilt because they differed. */
  resynced: number;
  /** Spaces started for an index Ready or Live that had none of the organization. */
  started: number;
}

/** Records a match of an active space: its count, verified now, unless it changed status meanwhile. */
async function reverify(s: Services, orgId: string, space: SpaceRow, counted: number): Promise<void> {
  await withOrg(s.db, orgId, (tx) =>
    db(tx)
      .updateTable('kb_index_state')
      .set({ chunk_count: counted, verified_at: s.now() })
      .where('adapter', '=', space.adapter)
      .where('generation', '=', space.generation)
      .where('status', '=', 'active')
      .execute(),
  );
}

/**
 * The drift job's comparison (7.6 "Drift"): each external space of the organization's active generation
 * that has taken all its rows, active or waiting for its verification, is compared with Postgres by
 * count and a sample of IDs, and rebuilt when it differs; and each external index Ready or Live without
 * a space of the organization gets one. Nothing to compare while Postgres is the only index. An index
 * that fails to answer is logged, and the run fails once the others are compared.
 */
export async function compareExternalSpaces(s: Services, orgId: string): Promise<DriftComparison> {
  if ((await orgState(s, orgId)) !== 'live') return { compared: 0, resynced: 0, started: 0 };
  const started = (await ensureSpaces(s, orgId, currentExternalAdapters(s))).length;
  const spaces = await withOrg(s.db, orgId, async (tx) => {
    const active = await activeGeneration(tx);
    if (active === undefined) return [];
    const settled: SpaceRow[] = [];
    for (const space of await liveExternalSpaces(tx)) {
      // A space filling with a re-embed's generation is the re-embed's until the flip.
      if (space.generation !== active.generation) continue;
      if (!(await hasPending(tx, space.adapter, space.generation))) settled.push(space);
    }
    return settled;
  });
  let resynced = 0;
  let failed = 0;
  for (const space of spaces) {
    const index = s.adapters.adapter('search.index', space.adapter);
    if (index === null) {
      failed += 1;
      s.logger.error('knowledge.index_adapter_missing', { org_id: orgId, adapter: space.adapter });
      continue;
    }
    let comparison: SpaceComparison;
    try {
      comparison = await compareSpace(s, orgId, index, {
        orgId,
        generation: space.generation,
        fingerprint: space.fingerprint,
      });
    } catch (error) {
      failed += 1;
      s.logger.warn('knowledge.index_drift_unchecked', {
        org_id: orgId,
        adapter: space.adapter,
        generation: space.generation,
        ...failureOf(error),
      });
      continue;
    }
    if (comparison.counted === comparison.expected && comparison.missing === 0) {
      // Verified again: its count and when, as the operator's view shows them (QUESTIONS.md Q40).
      if (space.status === 'active') await reverify(s, orgId, space, comparison.counted);
      continue;
    }
    s.logger.warn('knowledge.index_drift', {
      org_id: orgId,
      adapter: space.adapter,
      generation: space.generation,
      status: space.status,
      ...comparison,
    });
    const rebuilt = await withOrg(s.db, orgId, async (tx) => {
      // A write since the comparison waits in the outbox and may be the difference: the next run compares again.
      if (await hasPending(tx, space.adapter, space.generation)) return false;
      await rebuildSpace(s, tx, space.adapter, space.generation, space.fingerprint);
      return true;
    });
    if (rebuilt) resynced += 1;
  }
  if (failed > 0) throw new Error(`${failed} external index spaces of the organization could not be compared`);
  return { compared: spaces.length, resynced, started };
}

/**
 * `POST /v1/ops/search-index/orgs/{id}/resync` (briefs QUESTIONS.md Q15; QUESTIONS.md Q40): rebuilds the
 * organization's space in every external index that holds one, or must (Ready or Live), from Postgres,
 * and queues `queueMend`, which embeds any chunk without the active embedder's vector in Postgres's own
 * generation. Answers false when no organization has that ID, and refuses one the kit deleted.
 */
export async function resyncOrg(
  s: Services,
  orgId: string,
  queueMend: (tx: OrgTransaction) => Promise<void>,
): Promise<boolean> {
  const state = await orgState(s, orgId);
  if (state === 'missing') return false;
  if (state === 'deleted') {
    throw new DomainError('conflict', 'The kit deleted this organization: its knowledge waits for its purge.');
  }
  await withOrg(s.db, orgId, async (tx) => {
    const active = await activeGeneration(tx);
    if (active === undefined) return;
    const adapters = new Set([
      ...(await liveExternalSpaces(tx)).map((space) => space.adapter),
      ...currentExternalAdapters(s),
    ]);
    for (const adapter of adapters) await rebuildSpace(s, tx, adapter, active.generation, active.fingerprint);
    await queueMend(tx);
  });
  return true;
}

/**
 * Organizations the sweep queues a sync for: rows pending; and, for organizations the kit hasn't
 * deleted, documents waiting in `indexing`, an external space building at the active generation, which
 * the sync verifies, and, for each external index Ready or Live, no space in it at the active
 * generation, which the sync starts (a backfill: QUESTIONS.md Q39).
 */
export async function orgsBehind(s: Services): Promise<string[]> {
  const current = currentExternalAdapters(s);
  return withPlatform(s.db, async (tx) => {
    const result = await sql<{ org_id: string }>`
      SELECT org_id FROM kb_index_outbox WHERE applied_at IS NULL
      UNION
      SELECT behind.org_id FROM (
        SELECT org_id FROM kb_docs WHERE status = 'processing' AND stage = 'indexing' AND progress = 100
        UNION
        SELECT e.org_id FROM kb_index_state e
        JOIN kb_index_state p
          ON p.org_id = e.org_id AND p.adapter = ${POSTGRES_INDEX} AND p.generation = e.generation
          AND p.status = 'active'
        WHERE e.adapter <> ${POSTGRES_INDEX} AND e.status = 'building'
        UNION
        SELECT p.org_id FROM kb_index_state p
        CROSS JOIN unnest(${current}::text[]) AS a(adapter)
        WHERE p.adapter = ${POSTGRES_INDEX} AND p.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM kb_index_state e
            WHERE e.org_id = p.org_id AND e.adapter = a.adapter AND e.generation = p.generation
              AND e.status <> 'retired'
          )
      ) behind
      JOIN orgs o ON o.id = behind.org_id
      WHERE o.kit_status <> 'deleted'
      ORDER BY org_id
    `.execute(platformDb<KnowledgeDatabase>(tx));
    return result.rows.map((row) => row.org_id);
  });
}

/** `GET /v1/ops/search-index`'s answer (10.4; ops catalog SearchIndexSchema). */
export interface SearchIndexView {
  active_adapter: string;
  outbox_lag_seconds: number;
  orgs: Array<{
    org_id: string;
    adapter: string;
    generation: number;
    status: SpaceStatus;
    chunk_count: number;
    verified_at: string | null;
  }>;
}

/**
 * The operator's view (10.4 "Search index"): the active adapter, the age of the oldest unapplied
 * outbox row (13.4's dead man's switch), and every organization's spaces. A Postgres generation's
 * count is read live: the chunks holding a vector in it.
 */
export async function searchIndexView(s: Services): Promise<SearchIndexView> {
  return withPlatform(s.db, async (tx) => {
    const pdb = platformDb<KnowledgeDatabase>(tx);
    const rows = await pdb
      .selectFrom('kb_index_state')
      .select(['org_id', 'adapter', 'generation', 'status', 'chunk_count', 'verified_at'])
      .orderBy('org_id')
      .orderBy('adapter')
      .orderBy('generation')
      .execute();
    const counted = await sql<{ org_id: string; generation: number; n: string }>`
      SELECT org_id, generation, count(embedding) AS n FROM kb_vectors GROUP BY org_id, generation
    `.execute(pdb);
    const live = new Map(counted.rows.map((row) => [`${row.org_id}\n${row.generation}`, Number(row.n)]));
    const oldest = await pdb
      .selectFrom('kb_index_outbox')
      .select((eb) => eb.fn.min('created_at').as('at'))
      .where('applied_at', 'is', null)
      .executeTakeFirst();
    const oldestAt = oldest?.at === null || oldest?.at === undefined ? null : new Date(oldest.at as Date | string);
    return {
      active_adapter: activeSearchAdapter(s),
      outbox_lag_seconds:
        oldestAt === null ? 0 : Math.max(0, Math.floor((s.now().getTime() - oldestAt.getTime()) / 1_000)),
      orgs: rows.map((row) => ({
        org_id: row.org_id,
        adapter: row.adapter,
        generation: row.generation,
        status: row.status as SpaceStatus,
        chunk_count:
          row.adapter === POSTGRES_INDEX && row.status !== 'retired'
            ? (live.get(`${row.org_id}\n${row.generation}`) ?? 0)
            : row.chunk_count,
        verified_at: row.verified_at === null ? null : new Date(row.verified_at).toISOString(),
      })),
    };
  });
}

/** A failure's kind and message for a log line. */
function failureOf(error: unknown): { failure: string; error: string } {
  if (error instanceof VendorError) return { failure: error.kind, error: error.message };
  return { failure: 'error', error: error instanceof Error ? error.message : String(error) };
}

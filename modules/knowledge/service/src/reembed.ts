// The re-embed after an embeddings switch (design 7.1 "Embeddings": "Switch, then re-embed into a new
// index generation in the background (7.6); keyword search answers meanwhile"; 7.3; 7.6 "Generations";
// modules/ops/failover QUESTIONS.md Q14; QUESTIONS.md Q33 to Q35).
//
// An organization's Postgres generations (`knowledge.index_state`, adapter `postgres`): one `active`, which
// searches use, and at most one `building`. A switch to an embedder of another fingerprint starts
// generation n+1, `building`, holding every chunk by keyword only; this file fills it with the new
// embedder's vectors while n keeps answering, by keyword only, since its vectors can't be compared with
// the question's (src/search.ts). Writes made meanwhile go to both (src/processing.ts,
// src/fact-chunks.ts). Once every chunk has its vector in n+1, the organization flips: n+1 becomes
// `active`, n is `retired`, and n's vectors are deleted. Documents stay `ready` and send no events, but one
// that loses its keyword-only warning (Q43);
// `search_index.progress` shows the rebuild on the operator's stream (contracts Q27).
//
// The same run mends a generation of the active embedder that lacks some vectors, such as a document
// embedded by the model the switch replaced, saved after the switch: every write that leaves a chunk
// by keyword only queues it, and so does the daily drift job (Q34). A switch back to the fingerprint of
// the active generation retires the building one.
//
// External indexes follow through the outbox (src/outbox.ts): a new generation starts a building space
// in each external index holding one of the organization's, each vector saved is upserted there, and a
// retired generation's spaces are retired and dropped with it. An external space of n+1 is searched
// once the sync verifies it, after the flip; Postgres answers meanwhile.
//
// An organization the kit deleted is never re-embedded: it takes no calls, and its knowledge waits as
// it is for its purge (src/org-state.ts; Q42).

import { domain, type Services } from '@devresponse/voice-api-kit';
import { DOC_PROGRESS_EVENT_MIN_INTERVAL_MS, type OrgTransaction } from '@devresponse/voice-contracts';
import { sql } from 'kysely';
import { kdb, withKnowledge, withKnowledgePlatform } from './db.ts';
import { emitDocument, updateDocument } from './documents.ts';
import { POSTGRES_INDEX } from './generations.ts';
import { orgState } from './org-state.ts';
import { type ChunkRef, queueUpserts, retireExternalSpaces, startExternalGeneration } from './outbox.ts';
import { KEYWORD_ONLY_WARNING } from './processing.ts';
import { isVector, vectorText } from './vectors.ts';

/** Chunks per embedding request, as document processing sends them. */
export const REEMBED_BATCH = 64;

/** A retired generation's vectors deleted per statement, each batch in its own transaction. */
export const RETIRED_VECTORS_BATCH = 1_000;

/**
 * Fill passes in one run. A pass embeds every chunk that lacked its vector when the pass reached it;
 * chunks written meanwhile by keyword only (a FAQ changed, a document saved with the old model's
 * vectors) need another. After the last, the run fails and its retry carries on.
 */
export const FILL_PASSES = 3;

export type ReembedOutcome =
  /** The organization has no chunk yet: its first starts generation 1 with the active embedder. */
  | 'no_knowledge'
  /** The active generation holds the active embedder's vector for every chunk. */
  | 'complete'
  /** A new generation was filled and is now the active one. */
  | 'flipped'
  /** The embeddings switched again during the run: the re-embed that switch queued carries on. */
  | 'superseded'
  /** The kit deleted the organization: nothing is embedded for it while it waits for its purge (Q42). */
  | 'org_deleted';

export interface ReembedResult {
  outcome: ReembedOutcome;
  /** The generation the run filled; null when there was none to fill. */
  generation: number | null;
  /** Vectors this run saved. */
  embedded: number;
}

type GenerationStatus = 'building' | 'active' | 'retired';

interface GenerationRow {
  generation: number;
  fingerprint: string;
  status: GenerationStatus;
  chunk_count: number;
  verified_at: Date | null;
}

function db(tx: OrgTransaction) {
  return kdb(tx);
}

/** The organization's Postgres generations, oldest first, locked until the transaction ends. */
async function lockGenerations(tx: OrgTransaction): Promise<GenerationRow[]> {
  const rows = await db(tx)
    .selectFrom('knowledge.index_state')
    .select(['generation', 'fingerprint', 'status', 'chunk_count', 'verified_at'])
    .where('adapter', '=', POSTGRES_INDEX)
    .orderBy('generation')
    .forUpdate()
    .execute();
  return rows.map((row) => ({ ...row, status: row.status as GenerationStatus }));
}

/** The organization's chunks. */
async function countChunks(tx: OrgTransaction): Promise<number> {
  const result = await sql<{
    total: string;
  }>`SELECT count(*) AS total FROM knowledge.chunks WHERE org_id = ${tx.orgId}`.execute(db(tx));
  return Number(result.rows[0]?.total ?? 0);
}

/** The organization's chunks, and how many hold a vector in the generation. */
async function countGeneration(tx: OrgTransaction, generation: number): Promise<{ total: number; embedded: number }> {
  const result = await sql<{ total: string; embedded: string }>`
    SELECT count(*) AS total, count(v.embedding) AS embedded
    FROM knowledge.chunks c
    LEFT JOIN knowledge.vectors v ON v.org_id = c.org_id AND v.chunk_id = c.id AND v.generation = ${generation}
    WHERE c.org_id = ${tx.orgId}
  `.execute(db(tx));
  const row = result.rows[0];
  return { total: Number(row?.total ?? 0), embedded: Number(row?.embedded ?? 0) };
}

/**
 * `search_index.progress` for a Postgres generation, in the transaction that changed it (contracts Q27:
 * an organization's event, on the operator's stream only).
 */
async function emitProgress(
  s: Services,
  tx: OrgTransaction,
  row: Pick<GenerationRow, 'generation' | 'fingerprint' | 'status' | 'verified_at'>,
  counts: { indexed: number; total: number | null },
): Promise<void> {
  await domain(s, 'events').emit(tx, {
    type: 'search_index.progress',
    data: {
      adapter: POSTGRES_INDEX,
      generation: row.generation,
      fingerprint: row.fingerprint,
      status: row.status,
      chunks_indexed: counts.indexed,
      chunks_total: counts.total,
      verified_at: row.verified_at === null ? null : row.verified_at.toISOString(),
    },
  });
}

/**
 * Retires a generation: searches stop using it at once, and its vectors go after the transaction. Its
 * row keeps the count of vectors it held. Its external spaces are retired with it and dropped.
 */
async function retire(s: Services, tx: OrgTransaction, row: GenerationRow, total: number): Promise<void> {
  const { embedded } = await countGeneration(tx, row.generation);
  await db(tx)
    .updateTable('knowledge.index_state')
    .set({ status: 'retired', chunk_count: embedded })
    .where('adapter', '=', POSTGRES_INDEX)
    .where('generation', '=', row.generation)
    .execute();
  await emitProgress(s, tx, { ...row, status: 'retired' }, { indexed: embedded, total });
  await retireExternalSpaces(s, tx, row.generation);
}

/**
 * Gives every chunk of the organization a row in the generation, by keyword only where it has none: a
 * new generation starts so, and a chunk saved while it started (whose transaction read the generations
 * before it existed) joins it here.
 */
async function addMissingRows(tx: OrgTransaction, generation: number, fingerprint: string): Promise<number> {
  const result = await sql`
    INSERT INTO knowledge.vectors (org_id, chunk_id, generation, fingerprint, embedding)
    SELECT c.org_id, c.id, ${generation}, ${fingerprint}, NULL
    FROM knowledge.chunks c
    WHERE c.org_id = ${tx.orgId}
    ON CONFLICT (chunk_id, generation) DO NOTHING
  `.execute(db(tx));
  return Number(result.numAffectedRows ?? 0);
}

interface Plan {
  generation: number;
  status: 'building' | 'active';
  /** When this run started the generation and sent its first progress event; null for an existing one. */
  startedAt: Date | null;
}

/**
 * Decides which generation holds the active embedder's vectors (`fingerprint`), starting one when none
 * does, and retires a building generation of any other fingerprint (an earlier switch's, now moot).
 */
async function plan(s: Services, orgId: string, fingerprint: string): Promise<Plan | null> {
  return withKnowledge(s.db, orgId, async (tx) => {
    const rows = await lockGenerations(tx);
    const live = rows.filter((row) => row.status !== 'retired');
    if (live.length === 0) return null;
    const total = await countChunks(tx);
    const active = live.find((row) => row.status === 'active');
    const target =
      active?.fingerprint === fingerprint
        ? active
        : live.find((row) => row.status === 'building' && row.fingerprint === fingerprint);
    for (const row of live) {
      if (row.status === 'building' && row !== target) await retire(s, tx, row, total);
    }
    if (target !== undefined) {
      return { generation: target.generation, status: target.status as Plan['status'], startedAt: null };
    }

    const generation = Math.max(...rows.map((row) => row.generation)) + 1;
    await db(tx)
      .insertInto('knowledge.index_state')
      .values({ org_id: orgId, adapter: POSTGRES_INDEX, generation, fingerprint, status: 'building' })
      .execute();
    await addMissingRows(tx, generation, fingerprint);
    await emitProgress(
      s,
      tx,
      { generation, fingerprint, status: 'building', verified_at: null },
      { indexed: 0, total },
    );
    await startExternalGeneration(s, tx, generation, fingerprint);
    return { generation, status: 'building', startedAt: s.now() };
  });
}

/** Deletes the vectors of the organization's retired Postgres generations, a batch per transaction. */
export async function deleteRetiredVectors(s: Services, orgId: string): Promise<number> {
  let deleted = 0;
  for (;;) {
    const batch = await withKnowledge(s.db, orgId, async (tx) => {
      const result = await sql`
        DELETE FROM knowledge.vectors
        WHERE (chunk_id, generation) IN (
          SELECT v.chunk_id, v.generation
          FROM knowledge.vectors v
          JOIN knowledge.index_state st
            ON st.org_id = v.org_id AND st.adapter = ${POSTGRES_INDEX} AND st.generation = v.generation
          WHERE v.org_id = ${orgId} AND st.status = 'retired'
          LIMIT ${RETIRED_VECTORS_BATCH}
        )
      `.execute(db(tx));
      return Number(result.numAffectedRows ?? 0);
    });
    deleted += batch;
    if (batch < RETIRED_VECTORS_BATCH) return deleted;
  }
}

/** Progress at most once every DOC_PROGRESS_EVENT_MIN_INTERVAL_MS per generation while it fills (contracts Q27). */
class ProgressPacer {
  readonly #s: Services;
  readonly #generation: number;
  readonly #fingerprint: string;
  #lastAt: number | null;

  constructor(s: Services, target: Plan, fingerprint: string) {
    this.#s = s;
    this.#generation = target.generation;
    this.#fingerprint = fingerprint;
    this.#lastAt = target.startedAt?.getTime() ?? null;
  }

  async maybeEmit(tx: OrgTransaction): Promise<void> {
    const now = this.#s.now().getTime();
    if (this.#lastAt !== null && now - this.#lastAt < DOC_PROGRESS_EVENT_MIN_INTERVAL_MS) return;
    const rows = await db(tx)
      .selectFrom('knowledge.index_state')
      .select(['status', 'verified_at'])
      .where('adapter', '=', POSTGRES_INDEX)
      .where('generation', '=', this.#generation)
      .execute();
    const row = rows[0];
    if (row === undefined || row.status !== 'building') return;
    const counts = await countGeneration(tx, this.#generation);
    await db(tx)
      .updateTable('knowledge.index_state')
      .set({ chunk_count: counts.embedded })
      .where('adapter', '=', POSTGRES_INDEX)
      .where('generation', '=', this.#generation)
      .execute();
    await emitProgress(
      this.#s,
      tx,
      { generation: this.#generation, fingerprint: this.#fingerprint, status: 'building', verified_at: null },
      { indexed: counts.embedded, total: counts.total },
    );
    this.#lastAt = now;
  }
}

/**
 * One pass over the generation's chunks without a vector, in chunk ID order: embeds each batch with the
 * active embedder on the organization's own key (contracts Q17) and saves the vectors. Stops when the
 * embedder answering is not of `fingerprint` (the embeddings switched again) or the generation was
 * retired meanwhile. Throws while the embedder fails, so the job retries.
 */
async function fillPass(
  s: Services,
  orgId: string,
  target: Plan,
  fingerprint: string,
  progress: ProgressPacer,
): Promise<{ embedded: number; superseded: boolean }> {
  await withKnowledge(s.db, orgId, (tx) => addMissingRows(tx, target.generation, fingerprint));
  let after = '';
  let embedded = 0;
  for (;;) {
    const batch = await withKnowledge(s.db, orgId, (tx) =>
      db(tx)
        .selectFrom('knowledge.vectors as v')
        .innerJoin('knowledge.chunks as c', (join) =>
          join.onRef('c.org_id', '=', 'v.org_id').onRef('c.id', '=', 'v.chunk_id'),
        )
        .select(['v.chunk_id', 'c.text', 'c.doc_id', 'c.fact_id'])
        .where('v.generation', '=', target.generation)
        .where('v.embedding', 'is', null)
        .where('v.chunk_id', '>', after)
        .orderBy('v.chunk_id')
        .limit(REEMBED_BATCH)
        .execute(),
    );
    const last = batch.at(-1);
    if (last === undefined) return { embedded, superseded: false };
    after = last.chunk_id;

    const vectors = await domain(s, 'failover').withFailover(
      'embeddings',
      async (embedder) =>
        embedder.fingerprint === fingerprint
          ? embedder.embed(
              batch.map((chunk) => chunk.text),
              { inputType: 'document' },
            )
          : null,
      { orgId },
    );
    if (vectors === null) return { embedded, superseded: true };
    if (vectors.length !== batch.length || !vectors.every(isVector)) {
      throw new Error('the embedder answered malformed vectors');
    }

    const saved = await withKnowledge(s.db, orgId, async (tx) => {
      const state = await db(tx)
        .selectFrom('knowledge.index_state')
        .select(['status', 'fingerprint'])
        .where('adapter', '=', POSTGRES_INDEX)
        .where('generation', '=', target.generation)
        .executeTakeFirst();
      if (state === undefined || state.status === 'retired' || state.fingerprint !== fingerprint) return null;
      const filled: ChunkRef[] = [];
      for (const [i, chunk] of batch.entries()) {
        const result = await db(tx)
          .updateTable('knowledge.vectors')
          .set({ embedding: vectorText(vectors[i] as number[]) })
          .where('chunk_id', '=', chunk.chunk_id)
          .where('generation', '=', target.generation)
          .where('embedding', 'is', null)
          .executeTakeFirst();
        if (Number(result.numUpdatedRows) > 0) {
          filled.push({ chunkId: chunk.chunk_id, docKey: (chunk.doc_id ?? chunk.fact_id) as string });
        }
      }
      // The external spaces of the generation take each vector as it is saved.
      await queueUpserts(s.jobs.send, tx, filled, [target.generation]);
      await progress.maybeEmit(tx);
      return filled.length;
    });
    if (saved === null) return { embedded, superseded: true };
    embedded += saved;
  }
}

/**
 * Takes the keyword-only warning (src/processing.ts; QUESTIONS.md Q43) off the organization's documents,
 * once every chunk holds its vector.
 */
async function clearKeywordOnly(s: Services, tx: OrgTransaction): Promise<void> {
  const rows = await db(tx)
    .selectFrom('knowledge.docs')
    .select(['id', 'warnings'])
    .where('status', '=', 'ready')
    .where(sql<boolean>`warnings @> ${JSON.stringify([KEYWORD_ONLY_WARNING])}::jsonb`)
    .orderBy('id')
    .forUpdate()
    .execute();
  for (const row of rows) {
    const warnings = (row.warnings as string[]).filter((warning) => warning !== KEYWORD_ONLY_WARNING);
    const updated = await updateDocument(tx, row.id, { warnings });
    await emitDocument(domain(s, 'events'), tx, 'knowledge_document.updated', updated);
  }
}

/**
 * Ends a pass: when every chunk of the organization holds its vector in the generation, a building one
 * becomes the active one and the one it replaces is retired (7.6 "Each organization flips to n+1 once
 * its counts match, and n is dropped"); an active one only records its counts.
 */
async function finish(
  s: Services,
  orgId: string,
  target: Plan,
  fingerprint: string,
  embedded: number,
): Promise<'flipped' | 'complete' | 'missing' | 'superseded'> {
  return withKnowledge(s.db, orgId, async (tx) => {
    const rows = await lockGenerations(tx);
    const row = rows.find((candidate) => candidate.generation === target.generation);
    if (row === undefined || row.status === 'retired' || row.fingerprint !== fingerprint) return 'superseded';
    const counts = await countGeneration(tx, row.generation);
    if (counts.embedded < counts.total) return 'missing';
    await clearKeywordOnly(s, tx);
    if (row.status === 'active' && embedded === 0 && row.verified_at !== null) return 'complete';

    if (row.status === 'building') {
      for (const other of rows) {
        if (other.status === 'active') await retire(s, tx, other, counts.total);
      }
    }
    const verifiedAt = s.now();
    await db(tx)
      .updateTable('knowledge.index_state')
      .set({ status: 'active', chunk_count: counts.total, verified_at: verifiedAt })
      .where('adapter', '=', POSTGRES_INDEX)
      .where('generation', '=', row.generation)
      .execute();
    await emitProgress(
      s,
      tx,
      { generation: row.generation, fingerprint, status: 'active', verified_at: verifiedAt },
      { indexed: counts.total, total: counts.total },
    );
    return row.status === 'building' ? 'flipped' : 'complete';
  });
}

/**
 * The `knowledge.reembed_org` job's work (QUESTIONS.md Q33): fills the organization's generation of the
 * active embedder with its vectors, starting one when none holds them, flips to it once complete, and
 * deletes the vectors of retired generations. Safe to run twice; a run that fails resumes where the last
 * saved batch left off.
 */
export async function reembedOrg(s: Services, orgId: string): Promise<ReembedResult> {
  if ((await orgState(s, orgId)) === 'deleted') return { outcome: 'org_deleted', generation: null, embedded: 0 };
  const fingerprint = s.adapters.adapterFor('embeddings').fingerprint;
  const target = await plan(s, orgId, fingerprint);
  await deleteRetiredVectors(s, orgId);
  if (target === null) return { outcome: 'no_knowledge', generation: null, embedded: 0 };

  const progress = new ProgressPacer(s, target, fingerprint);
  let embedded = 0;
  for (let pass = 1; pass <= FILL_PASSES; pass += 1) {
    const filled = await fillPass(s, orgId, target, fingerprint, progress);
    embedded += filled.embedded;
    if (filled.superseded) return { outcome: 'superseded', generation: target.generation, embedded };
    const finished = await finish(s, orgId, target, fingerprint, embedded);
    if (finished === 'superseded') return { outcome: 'superseded', generation: target.generation, embedded };
    if (finished !== 'missing') {
      await deleteRetiredVectors(s, orgId);
      return { outcome: finished, generation: target.generation, embedded };
    }
  }
  throw new Error(`generation ${target.generation} still lacks vectors after ${FILL_PASSES} passes`);
}

/**
 * Every organization with a Postgres generation but those the kit deleted: those a switch of the
 * embeddings re-embeds.
 */
export async function reembedOrgs(s: Services): Promise<string[]> {
  return withKnowledgePlatform(s.db, async (tx) => {
    const rows = await kdb(tx)
      .selectFrom('knowledge.index_state as st')
      .innerJoin('core.orgs as o', 'o.id', 'st.org_id')
      .select('st.org_id')
      .distinct()
      .where('st.adapter', '=', POSTGRES_INDEX)
      .where('st.status', '!=', 'retired')
      .where('o.kit_status', '!=', 'deleted')
      .orderBy('st.org_id')
      .execute();
    return rows.map((row) => row.org_id);
  });
}

/**
 * How many of the organization's chunks lack the active embedder's vector: in its live generation of
 * that fingerprint, or all of them when none is (a switch whose re-embed hasn't run). The drift job
 * queues the re-embed when any do (QUESTIONS.md Q34).
 */
export async function chunksWithoutVectors(s: Services, orgId: string, fingerprint: string): Promise<number> {
  return withKnowledge(s.db, orgId, async (tx) => {
    const live = await db(tx)
      .selectFrom('knowledge.index_state')
      .select(['generation', 'fingerprint', 'status'])
      .where('adapter', '=', POSTGRES_INDEX)
      .where('status', '!=', 'retired')
      .execute();
    if (live.length === 0) return 0;
    const target = live.find((row) => row.fingerprint === fingerprint);
    if (target === undefined) return countChunks(tx);
    const counts = await countGeneration(tx, target.generation);
    return counts.total - counts.embedded;
  });
}

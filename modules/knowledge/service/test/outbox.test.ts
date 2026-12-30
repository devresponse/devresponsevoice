// The index outbox for external search indexes on the test database (design 7.6 "Writes",
// "Freshness", "Drift", "Generations", "Switching to an external index"; 10.4 "Search index";
// QUESTIONS.md Q16, Q36 to Q40), with the contracts' FakeSearchIndex standing in for turbopuffer and
// Kosha: rows coalesced per document, a backfill verified before searches use it, documents waiting
// for the active index, FAQs following their changes, one index failing without holding back another,
// the re-embed's new generation, the drift job's resync, and the operator's two routes.

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import {
  BINDING_LOOKUP,
  type IndexedChunk,
  type IndexSpace,
  type KitCaller,
  type OrgId,
  uploadFinalKey,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import {
  encodeFakeDocument,
  FakeAdapterLookup,
  FakeBillingLimits,
  FakeBlobStore,
  FakeDocumentExtractor,
  FakeEmbedder,
  type FakeEventSink,
  FakeFailover,
  FakeSearchIndex,
  FakeUploadService,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import { FakeNotifications } from '@devresponse/voice-db';
import { inModuleSend, ModuleEventSink, useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobDefinition, JobSender } from '@devresponse/voice-jobs';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import type { z } from 'zod';
import { kdb, withKnowledge, withKnowledgePlatform } from '../src/db.ts';
import { driftOrg, STUCK_DOCUMENT_MS } from '../src/drift.ts';
import {
  embedFactJob,
  indexSweepJob,
  ORPHAN_AFTER_MS,
  processDocumentJob,
  REEMBED_AFTER_SWITCH_MS,
  reembedOrgJob,
} from '../src/jobs.ts';
import { coalesce, indexSyncJob, queueUpserts, type SyncResult, syncOrg } from '../src/outbox.ts';
import { routes } from '../src/routes.ts';
import { KnowledgeSearch } from '../src/search.ts';
import { vectorText } from '../src/vectors.ts';
import { asCore, clearUploads, seedUpload } from './support.ts';

const database = useTestDatabase();
const ORG_A = 'org_outbox_a' as OrgId;
const ORG_B = 'org_outbox_b' as OrgId;
const ORG_DELETED = 'org_outbox_deleted' as OrgId;
const OPERATOR_ORG = 'org_devresponse' as OrgId;
const logger = createLogger({ write: () => {} });

beforeAll(async () => {
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
  await database.seedOrg(ORG_DELETED);
  await asCore(database.db, (trx) =>
    trx
      .updateTable('core.orgs')
      .set({ kit_status: 'deleted', kit_status_at: new Date('2025-11-01T00:00:00Z') })
      .where('id', '=', ORG_DELETED)
      .execute(),
  );
});

afterEach(async () => {
  await withKnowledgePlatform(database.db, async (tx) => {
    const db = kdb(tx);
    await db.deleteFrom('knowledge.index_queue').where('org_id', 'like', 'org_outbox_%').execute();
    await db.deleteFrom('knowledge.chunks').where('org_id', 'like', 'org_outbox_%').execute();
    await db.deleteFrom('knowledge.docs').where('org_id', 'like', 'org_outbox_%').execute();
    await db.deleteFrom('knowledge.index_state').where('org_id', 'like', 'org_outbox_%').execute();
    await db.deleteFrom('knowledge.facts').where('org_id', 'like', 'org_outbox_%').execute();
  });
  await clearUploads(database.db, 'org_outbox_%');
});

/**
 * The code compares this clock with times the database wrote (an outbox row's `created_at`, a document's
 * `updated_at`), as production compares the server's clock with the database's. So it starts a minute
 * ahead of the real clock, on a whole second: a fixed date fails every run once the real clock passes it.
 */
class Clock {
  readonly start = new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 60_000);
  at = this.start;
  readonly now = (): Date => new Date(this.at.getTime());
  advance(ms: number): void {
    this.at = new Date(this.at.getTime() + ms);
  }
}

/** The contracts' index, recording each write it is asked, in order, as `method org/g<n> what`. */
class RecordingIndex extends FakeSearchIndex {
  readonly requests: string[] = [];
  /** Runs before each upsert: a test moves the clock from there, as a slow index would. */
  onUpsert: (() => void) | null = null;

  override async ensureSpace(space: IndexSpace): Promise<void> {
    this.requests.push(`ensureSpace ${at(space)}`);
    return super.ensureSpace(space);
  }

  override async upsert(space: IndexSpace, chunks: IndexedChunk[]): Promise<void> {
    this.onUpsert?.();
    this.requests.push(`upsert ${at(space)} ${chunks.map((chunk) => chunk.id).join(',')}`);
    return super.upsert(space, chunks);
  }

  override async remove(space: IndexSpace, by: Parameters<FakeSearchIndex['remove']>[1]): Promise<void> {
    this.requests.push(`remove ${at(space)} ${'docId' in by ? `doc ${by.docId}` : `chunks ${by.chunkIds.join(',')}`}`);
    return super.remove(space, by);
  }

  override async dropSpace(space: IndexSpace): Promise<void> {
    this.requests.push(`dropSpace ${at(space)}`);
    return super.dropSpace(space);
  }
}

function at(space: IndexSpace): string {
  return `${space.orgId}/g${space.generation}`;
}

interface Sent {
  name: string;
  data: Record<string, unknown>;
  key: string | undefined;
  inTx: boolean;
}

let clock: Clock;
let uploads: FakeUploadService;
let events: FakeEventSink;
let extractor: FakeDocumentExtractor;
let openai: FakeEmbedder;
let cohere: FakeEmbedder;
let r2: FakeBlobStore;
let postgres: RecordingIndex;
let turbopuffer: RecordingIndex;
let kosha: RecordingIndex;
let lookup: FakeAdapterLookup;
let sent: Sent[];
let lines: Array<{ level: string; msg: string } & Record<string, unknown>>;
let services: Services;

beforeEach(() => {
  clock = new Clock();
  uploads = new FakeUploadService({ now: clock.now });
  events = new ModuleEventSink({ now: clock.now });
  extractor = new FakeDocumentExtractor();
  openai = new FakeEmbedder({ id: 'openai' });
  cohere = new FakeEmbedder({ id: 'cohere' });
  r2 = new FakeBlobStore({ id: 'r2', now: clock.now });
  postgres = new RecordingIndex({ id: 'postgres' });
  turbopuffer = new RecordingIndex({ id: 'turbopuffer' });
  kosha = new RecordingIndex({ id: 'kosha' });
  sent = [];
  lines = [];
  lookup = new FakeAdapterLookup({
    now: clock.now,
    bindings: [
      fakeBinding('storage', ['r2']),
      fakeBinding('document.extraction', ['local']),
      fakeBinding('embeddings', ['openai', 'cohere']),
      // turbopuffer is Ready, so it is kept current; kosha is only Coded.
      fakeBinding('search.index', ['postgres', 'turbopuffer', 'kosha'], { levels: { kosha: 'coded' } }),
    ],
    adapters: {
      storage: { r2: () => r2 },
      'document.extraction': { local: () => extractor },
      embeddings: { openai: () => openai, cohere: () => cohere },
      'search.index': { postgres: () => postgres, turbopuffer: () => turbopuffer, kosha: () => kosha },
    },
  });
  const send: JobSender = inModuleSend(async (definition, data, options) => {
    sent.push({
      name: definition.name,
      data: data as Record<string, unknown>,
      key: options?.singletonKey,
      inTx: options?.tx !== undefined,
    });
    return `job_${sent.length}`;
  });
  services = {
    db: database.db,
    notifications: new FakeNotifications(),
    adapters: lookup,
    jobs: {
      send,
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: clock.now,
    logger: createLogger({ write: (line) => lines.push(JSON.parse(line)) }),
    domains: {
      uploads,
      events,
      limits: new FakeBillingLimits({ now: clock.now }),
      failover: new FakeFailover({ lookup, now: clock.now }),
    },
  };
});

// The API --------------------------------------------------------------------------------------------

function caller(permissions: VoicePermission[], orgId: OrgId): KitCaller {
  const now = clock.now();
  return {
    userId: 'usr_outbox',
    orgId,
    permissions,
    source: { kind: 'session', id: 'ses_1' },
    tokenId: 'tok_1',
    issuedAt: new Date(now.getTime() - 60_000),
    expiresAt: new Date(now.getTime() + 600_000),
  };
}

const PERMISSIONS: Record<string, [VoicePermission[], OrgId]> = {
  admin: [['voice.knowledge.manage', 'voice.agents.manage'], ORG_A],
  operator: [['voice.ops.read', 'voice.ops.manage'], OPERATOR_ORG],
  reader: [['voice.ops.read'], OPERATOR_ORG],
};

const verifier: KitTokenVerifier = {
  verify: async (token) => {
    const found = PERMISSIONS[token];
    if (found === undefined) throw new Error('unknown test token');
    return caller(...found);
  },
};

let keys = 0;

async function call(method: string, path: string, token: string, body?: unknown) {
  keys += 1;
  const { app } = createApiApp({ verifier, routers: [routes], logger, now: clock.now, services });
  const res = await app.request(
    new Request(`http://voice.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'POST' ? { 'idempotency-key': `outbox-key-${keys}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
  const json: any = text === '' ? null : JSON.parse(text);
  return { status: res.status, body: json };
}

function job<S extends z.ZodType>(definition: JobDefinition<S>, data: z.output<S>) {
  return definition.run({
    id: 'job_1',
    name: definition.name,
    data,
    orgId: (data as { orgId?: string }).orgId ?? null,
    attempt: 1,
    signal: new AbortController().signal,
    logger: services.logger,
    db: database.db,
    send: services.jobs.send,
    services,
  } as Parameters<JobDefinition<S>['run']>[0]);
}

// Helpers --------------------------------------------------------------------------------------------

let seeded = 0;

/** A ready document's chunks, with openai's vectors in the organization's generation 1 (made if missing). */
async function seedDocument(orgId: OrgId, texts: string[]): Promise<{ docId: string; chunkIds: string[] }> {
  seeded += 1;
  const docId = `doc_outbox_${seeded}`;
  const vectors = await openai.embed(texts);
  await seedUpload(database.db, orgId, `upl_${docId}`);
  return withKnowledge(database.db, orgId, async (tx) => {
    const db = kdb(tx);
    await db
      .insertInto('knowledge.index_state')
      .values({ org_id: orgId, adapter: 'postgres', generation: 1, fingerprint: openai.fingerprint, status: 'active' })
      .onConflict((conflict) => conflict.columns(['org_id', 'adapter', 'generation']).doNothing())
      .execute();
    await db
      .insertInto('knowledge.docs')
      .values({ id: docId, org_id: orgId, upload_id: `upl_${docId}`, type: 'txt', status: 'ready' })
      .execute();
    const chunkIds: string[] = [];
    for (const [seq, text] of texts.entries()) {
      const id = `chk_outbox_${String(seeded).padStart(3, '0')}_${String(seq).padStart(3, '0')}`;
      await db
        .insertInto('knowledge.chunks')
        .values({
          id,
          org_id: orgId,
          kind: 'document',
          doc_id: docId,
          seq,
          text,
          language: 'en',
          token_count: 8,
          source: 'text_layer',
        })
        .execute();
      await db
        .insertInto('knowledge.vectors')
        .values({
          org_id: orgId,
          chunk_id: id,
          generation: 1,
          fingerprint: openai.fingerprint,
          embedding: vectorText(vectors[seq] as number[]),
        })
        .execute();
      chunkIds.push(id);
    }
    return { docId, chunkIds };
  });
}

/** `count` chunks of one ready document, written in bulk, all with the same vector. */
async function seedMany(orgId: OrgId, count: number): Promise<string[]> {
  seeded += 1;
  const docId = `doc_outbox_${seeded}`;
  const [vector] = await openai.embed(['Parking for visitors.']);
  const ids = Array.from({ length: count }, (_, i) => `chk_outbox_${seeded}_${String(i).padStart(4, '0')}`);
  await seedUpload(database.db, orgId, `upl_${docId}`);
  await withKnowledge(database.db, orgId, async (tx) => {
    const db = kdb(tx);
    await db
      .insertInto('knowledge.index_state')
      .values({ org_id: orgId, adapter: 'postgres', generation: 1, fingerprint: openai.fingerprint, status: 'active' })
      .onConflict((conflict) => conflict.columns(['org_id', 'adapter', 'generation']).doNothing())
      .execute();
    await db
      .insertInto('knowledge.docs')
      .values({ id: docId, org_id: orgId, upload_id: `upl_${docId}`, type: 'txt', status: 'ready' })
      .execute();
    await db
      .insertInto('knowledge.chunks')
      .values(
        ids.map((id, seq) => ({
          id,
          org_id: orgId,
          kind: 'document' as const,
          doc_id: docId,
          seq,
          text: `Parking note ${seq}.`,
          language: 'en',
          token_count: 4,
          source: 'text_layer',
        })),
      )
      .execute();
    await db
      .insertInto('knowledge.vectors')
      .values(
        ids.map((id) => ({
          org_id: orgId,
          chunk_id: id,
          generation: 1,
          fingerprint: openai.fingerprint,
          embedding: vectorText(vector as number[]),
        })),
      )
      .execute();
  });
  return ids;
}

function space(orgId: OrgId, generation = 1, fingerprint = openai.fingerprint): IndexSpace {
  return { orgId, generation, fingerprint };
}

/** The organization's spaces as `knowledge.index_state` keeps them: `adapter/g<n> status chunk_count verified`. */
async function states(orgId: OrgId): Promise<string[]> {
  const rows = await withKnowledge(database.db, orgId, (tx) =>
    kdb(tx)
      .selectFrom('knowledge.index_state')
      .select(['adapter', 'generation', 'status', 'chunk_count', 'verified_at'])
      .orderBy('adapter')
      .orderBy('generation')
      .execute(),
  );
  return rows.map(
    (row) =>
      `${row.adapter}/g${row.generation} ${row.status} ${row.chunk_count}${row.verified_at === null ? '' : ' verified'}`,
  );
}

/** The organization's outbox rows not yet applied: `adapter/g<n> operation chunk doc`. */
async function pending(orgId: OrgId): Promise<string[]> {
  const rows = await withKnowledge(database.db, orgId, (tx) =>
    kdb(tx)
      .selectFrom('knowledge.index_queue')
      .select(['adapter', 'generation', 'operation', 'chunk_id', 'doc_id'])
      .where('applied_at', 'is', null)
      .orderBy('id')
      .execute(),
  );
  return rows.map(
    (row) => `${row.adapter}/g${row.generation} ${row.operation} ${row.chunk_id ?? '-'} ${row.doc_id ?? '-'}`,
  );
}

function progress(orgId: OrgId, adapter = 'turbopuffer'): string[] {
  return events
    .ofType('search_index.progress')
    .filter((event) => event.org_id === orgId && event.data.adapter === adapter)
    .map(
      ({ data }) =>
        `g${data.generation} ${data.status} ${data.chunks_indexed}/${data.chunks_total ?? '?'}${data.verified_at === null ? '' : ' verified'}`,
    );
}

function syncsSent(): string[] {
  return sent.filter((job) => job.name === 'knowledge.index_sync').map((job) => `${job.key} ${job.inTx ? 'tx' : ''}`);
}

/** Switches the active search index as an operator's failover would, once the lookups read it. */
function activateIndex(id: string): void {
  lookup.switchTo('search.index', id, { by: 'usr_operator', reason: null });
  clock.advance(BINDING_LOOKUP.CACHE_TTL_MS + 1);
}

async function sync(orgId: OrgId): Promise<SyncResult> {
  return syncOrg(services, orgId);
}

/** The vector as Postgres keeps it (pgvector holds single-precision floats) and as the index got it. */
function expectSameVector(got: number[] | undefined, sent: number[] | undefined): void {
  expect(got?.length).toBe(sent?.length);
  expect((got ?? []).every((value, i) => Math.abs(value - ((sent ?? [])[i] as number)) < 1e-6)).toBe(true);
}

function chunkIdsIn(index: FakeSearchIndex, target: IndexSpace): string[] {
  return index.chunksIn(target).map((chunk) => chunk.id);
}

/** The agent's search, and which index answered it. */
async function searchedBy(orgId: OrgId): Promise<string> {
  const search = new KnowledgeSearch({
    now: clock.now,
    logger: services.logger,
    adapters: services.adapters,
    domains: services.domains,
  });
  const before = { postgres: postgres.searches.length, turbopuffer: turbopuffer.searches.length };
  await withKnowledge(database.db, orgId, (tx) => search.search(tx, 'parking for visitors'));
  if (turbopuffer.searches.length > before.turbopuffer) return 'turbopuffer';
  if (postgres.searches.length > before.postgres) return 'postgres';
  return 'none';
}

async function documentRow(orgId: OrgId, id: string) {
  return withKnowledge(database.db, orgId, (tx) =>
    kdb(tx)
      .selectFrom('knowledge.docs')
      .select(['status', 'stage', 'progress', 'chunk_count', 'error'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
}

async function chunkIdsOf(orgId: OrgId, docKey: string): Promise<string[]> {
  const rows = await withKnowledge(database.db, orgId, (tx) =>
    kdb(tx)
      .selectFrom('knowledge.chunks')
      .select('id')
      .where((eb) => eb.or([eb('doc_id', '=', docKey), eb('fact_id', '=', docKey)]))
      .orderBy('id')
      .execute(),
  );
  return rows.map((row) => row.id);
}

/** A document through the API and its first pass, as an admin uploads it. */
async function uploadAndProcess(text: string): Promise<string> {
  const bytes = encodeFakeDocument([text]);
  const record = uploads.seedUpload(ORG_A, {
    kind: 'knowledge_document',
    fileName: 'Parking.pdf',
    status: 'ready',
    checkedType: 'pdf',
    size: bytes.byteLength,
  });
  await seedUpload(database.db, ORG_A, record.id);
  await r2.put(uploadFinalKey(ORG_A, record.id), new Blob([bytes]).stream(), { contentType: 'application/pdf' });
  const created = await call('POST', '/v1/knowledge/documents', 'admin', { upload_id: record.id });
  expect(created.status).toBe(201);
  await job(processDocumentJob, { orgId: ORG_A, documentId: created.body.id });
  return created.body.id as string;
}

const PARKING = ['Visitors park behind the building.', 'Parking for visitors is free after 6 pm.'];

// Tests ----------------------------------------------------------------------------------------------

describe('coalescing one space’s rows', () => {
  const upsert = (chunk: string, doc: string) => ({ operation: 'upsert' as const, chunk_id: chunk, doc_id: doc });
  const removeDoc = (doc: string) => ({ operation: 'delete_doc' as const, chunk_id: null, doc_id: doc });

  it('drops an upsert that a later removal of its document supersedes, and keeps one written after it', () => {
    expect(
      coalesce([upsert('chk_1', 'doc_a'), upsert('chk_9', 'doc_b'), removeDoc('doc_a'), upsert('chk_2', 'doc_a')]),
    ).toEqual({
      drop: false,
      removeDocs: ['doc_a'],
      removeChunks: [],
      upserts: [
        { chunkId: 'chk_9', docKey: 'doc_b' },
        { chunkId: 'chk_2', docKey: 'doc_a' },
      ],
    });
  });

  it('drops every row before the last drop of the space, and upserts each chunk once', () => {
    expect(
      coalesce([
        upsert('chk_1', 'doc_a'),
        removeDoc('doc_b'),
        { operation: 'drop_space', chunk_id: null, doc_id: null },
        upsert('chk_2', 'doc_a'),
        upsert('chk_3', 'doc_a'),
        upsert('chk_2', 'doc_a'),
        { operation: 'delete', chunk_id: 'chk_3', doc_id: 'doc_a' },
      ]),
    ).toEqual({
      drop: true,
      removeDocs: [],
      removeChunks: ['chk_3'],
      upserts: [{ chunkId: 'chk_2', docKey: 'doc_a' }],
    });
  });
});

describe('a backfill of an external index', () => {
  it('starts with the sync, sends every chunk with its vector, and is searched only once verified', async () => {
    const { chunkIds } = await seedDocument(ORG_A, PARKING);
    activateIndex('turbopuffer');
    // turbopuffer is active but holds no space of the organization: Postgres answers.
    expect(await searchedBy(ORG_A)).toBe('postgres');

    const result = await sync(ORG_A);
    expect(result).toEqual({ started: 1, applied: 3, upserted: 2, verified: 1, confirmed: 0 });
    expect(turbopuffer.requests).toEqual([
      `dropSpace ${ORG_A}/g1`,
      `ensureSpace ${ORG_A}/g1`,
      `upsert ${ORG_A}/g1 ${chunkIds.join(',')}`,
    ]);
    // Postgres's own vectors, not embedded again (7.6 "What we send").
    const stored = turbopuffer.chunksIn(space(ORG_A));
    expect(stored.map((chunk) => [chunk.id, chunk.kind, chunk.lang])).toEqual(
      chunkIds.map((id) => [id, 'document', 'en']),
    );
    expectSameVector(stored[0]?.vector, (await openai.embed([PARKING[0] as string]))[0]);
    expect(await states(ORG_A)).toEqual(['postgres/g1 active 0', 'turbopuffer/g1 active 2 verified']);
    expect(progress(ORG_A)).toEqual(['g1 building 0/2', 'g1 active 2/2 verified']);
    expect(await pending(ORG_A)).toEqual([]);
    expect(await searchedBy(ORG_A)).toBe('turbopuffer');
  });

  it('shows a long backfill’s progress at most once every 3 seconds while it fills', async () => {
    const ids = await seedMany(ORG_A, 600);
    // Each request of 100 chunks takes 2 seconds.
    turbopuffer.onUpsert = () => clock.advance(2_000);
    expect(await sync(ORG_A)).toMatchObject({ started: 1, applied: 601, upserted: 600, verified: 1 });
    // The first batch of 500 rows: the drop and 499 upserts, in 5 requests (10 s); then 101 in 2 (4 s).
    expect(progress(ORG_A)).toEqual([
      'g1 building 0/600',
      'g1 building 499/?',
      'g1 building 600/?',
      'g1 active 600/600 verified',
    ]);
    expect(chunkIdsIn(turbopuffer, space(ORG_A))).toEqual(ids);
  });

  it('leaves a Coded index alone, and an organization without knowledge', async () => {
    await seedDocument(ORG_A, PARKING);
    expect((await sync(ORG_B)).started).toBe(0);
    await sync(ORG_A);
    expect(kosha.requests).toEqual([]);
    expect(turbopuffer.spaces()).toEqual([space(ORG_A)]);
  });

  it('keeps a space building while its counts differ, and Postgres answers meanwhile', async () => {
    await seedDocument(ORG_A, PARKING);
    activateIndex('turbopuffer');
    turbopuffer.failNext('unavailable', { method: 'upsert' });
    await expect(job(indexSyncJob, { orgId: ORG_A })).rejects.toThrow(/behind on turbopuffer/);
    expect(await states(ORG_A)).toEqual(['postgres/g1 active 0', 'turbopuffer/g1 building 0']);
    expect(lines.filter((line) => line.msg === 'knowledge.index_sync_failed')).toHaveLength(1);
    expect(await searchedBy(ORG_A)).toBe('postgres');
    // The rows wait: the retry sends them and verifies.
    expect(await sync(ORG_A)).toMatchObject({ upserted: 2, verified: 1 });
    expect(await searchedBy(ORG_A)).toBe('turbopuffer');
  });
});

describe('a document saved', () => {
  it('while an external index is active waits in indexing until the sync confirms its chunks there', async () => {
    await seedDocument(ORG_A, ['Opening hours are posted at the door.']);
    await sync(ORG_A);
    activateIndex('turbopuffer');
    sent = [];

    const documentId = await uploadAndProcess('Visitors park behind the building, free after 6 pm.');
    expect(await documentRow(ORG_A, documentId)).toMatchObject({
      status: 'processing',
      stage: 'indexing',
      progress: 100,
      chunk_count: 1,
    });
    expect(events.ofType('knowledge_document.ready')).toEqual([]);
    expect(syncsSent()).toEqual([`${ORG_A} tx`]);
    const chunks = await chunkIdsOf(ORG_A, documentId);
    expect(await pending(ORG_A)).toEqual(chunks.map((id) => `turbopuffer/g1 upsert ${id} ${documentId}`));

    expect(await sync(ORG_A)).toMatchObject({ upserted: 1, confirmed: 1 });
    expect(await documentRow(ORG_A, documentId)).toMatchObject({ status: 'ready', stage: null, progress: null });
    expect(events.ofType('knowledge_document.ready').map((event) => event.data.document_id)).toEqual([documentId]);
    expect(chunkIdsIn(turbopuffer, space(ORG_A))).toContain(chunks[0]);
  });

  it('waits while the active index is down, and is confirmed once it answers again', async () => {
    await seedDocument(ORG_A, ['Opening hours are posted at the door.']);
    await sync(ORG_A);
    activateIndex('turbopuffer');
    const documentId = await uploadAndProcess('Visitors park behind the building.');
    turbopuffer.failAlways('unavailable');
    await expect(sync(ORG_A)).rejects.toThrow(/behind on turbopuffer/);
    expect((await documentRow(ORG_A, documentId)).status).toBe('processing');
    turbopuffer.recover();
    expect(await sync(ORG_A)).toMatchObject({ confirmed: 1 });
    expect((await documentRow(ORG_A, documentId)).status).toBe('ready');
  });

  it('while Postgres is active is ready at its commit, and the external space still gets its chunks', async () => {
    await seedDocument(ORG_A, ['Opening hours are posted at the door.']);
    await sync(ORG_A);
    const documentId = await uploadAndProcess('Visitors park behind the building.');
    expect((await documentRow(ORG_A, documentId)).status).toBe('ready');
    const chunks = await chunkIdsOf(ORG_A, documentId);
    expect(await pending(ORG_A)).toEqual(chunks.map((id) => `turbopuffer/g1 upsert ${id} ${documentId}`));
    await sync(ORG_A);
    const held = chunkIdsIn(turbopuffer, space(ORG_A));
    expect(chunks.filter((id) => !held.includes(id))).toEqual([]);
  });

  it('again, after a reprocess, leaves the index only its new chunks, removed before the new are sent', async () => {
    await seedDocument(ORG_A, ['Opening hours are posted at the door.']);
    await sync(ORG_A);
    const documentId = await uploadAndProcess('Visitors park behind the building.');
    await sync(ORG_A);
    const first = await chunkIdsOf(ORG_A, documentId);
    // The document processed again (a reprocess after a failure, say): its chunks are replaced.
    await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx).updateTable('knowledge.docs').set({ status: 'queued' }).where('id', '=', documentId).execute(),
    );
    await job(processDocumentJob, { orgId: ORG_A, documentId });
    const second = await chunkIdsOf(ORG_A, documentId);
    expect(second).not.toEqual(first);
    turbopuffer.requests.length = 0;
    await sync(ORG_A);
    expect(turbopuffer.requests).toEqual([
      `remove ${ORG_A}/g1 doc ${documentId}`,
      `ensureSpace ${ORG_A}/g1`,
      `upsert ${ORG_A}/g1 ${second.join(',')}`,
    ]);
    const held = chunkIdsIn(turbopuffer, space(ORG_A));
    expect(second.filter((id) => !held.includes(id))).toEqual([]);
    expect(held.filter((id) => first.includes(id))).toEqual([]);
  });
});

describe('a FAQ', () => {
  it('follows its changes: its chunk upserted once embedded, replaced on a change, removed with it', async () => {
    await seedDocument(ORG_A, ['Opening hours are posted at the door.']);
    await sync(ORG_A);
    const target = space(ORG_A);

    const created = await call('POST', '/v1/faqs', 'admin', { question: 'Is there parking?', answer: 'Yes, behind.' });
    expect(created.status).toBe(201);
    const faqId = created.body.id as string;
    // Keyword only until its vector comes: an external index can take nothing yet.
    expect(await pending(ORG_A)).toEqual([]);
    await job(embedFactJob, { orgId: ORG_A, factId: faqId });
    const [first] = await chunkIdsOf(ORG_A, faqId);
    expect(await pending(ORG_A)).toEqual([`turbopuffer/g1 upsert ${first} ${faqId}`]);
    await sync(ORG_A);
    expect(turbopuffer.chunksIn(target).find((chunk) => chunk.id === first)).toMatchObject({
      docId: faqId,
      kind: 'faq',
    });

    const changed = await call('PATCH', `/v1/faqs/${faqId}`, 'admin', { answer: 'Yes, free after 6 pm.' });
    expect(changed.status).toBe(200);
    await job(embedFactJob, { orgId: ORG_A, factId: faqId });
    const [second] = await chunkIdsOf(ORG_A, faqId);
    turbopuffer.requests.length = 0;
    await sync(ORG_A);
    expect(turbopuffer.requests).toEqual([
      `remove ${ORG_A}/g1 doc ${faqId}`,
      `ensureSpace ${ORG_A}/g1`,
      `upsert ${ORG_A}/g1 ${second}`,
    ]);
    expect(chunkIdsIn(turbopuffer, target).filter((id) => id === first || id === second)).toEqual([second]);

    const deleted = await call('DELETE', `/v1/faqs/${faqId}`, 'admin');
    expect(deleted.status).toBe(204);
    expect(await pending(ORG_A)).toEqual([`turbopuffer/g1 delete_doc - ${faqId}`]);
    await sync(ORG_A);
    expect(turbopuffer.chunksIn(target).filter((chunk) => chunk.docId === faqId)).toEqual([]);
  });
});

describe('applying rows', () => {
  it('never sends an upsert that a later removal of its document supersedes', async () => {
    const { docId, chunkIds } = await seedDocument(ORG_A, PARKING);
    await sync(ORG_A);
    // A write that raced a deletion: its upsert was written before the removal, then committed.
    await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .insertInto('knowledge.index_queue')
        .values([
          {
            org_id: ORG_A,
            adapter: 'turbopuffer',
            generation: 1,
            operation: 'upsert',
            chunk_id: chunkIds[0],
            doc_id: docId,
          },
          { org_id: ORG_A, adapter: 'turbopuffer', generation: 1, operation: 'delete_doc', doc_id: docId },
        ])
        .execute(),
    );
    turbopuffer.requests.length = 0;
    await sync(ORG_A);
    expect(turbopuffer.requests).toEqual([`remove ${ORG_A}/g1 doc ${docId}`]);
    expect(turbopuffer.chunksIn(space(ORG_A))).toEqual([]);
  });

  it('keeps one index’s rows while it fails, and the other index takes its own', async () => {
    lookup.setBinding(fakeBinding('search.index', ['postgres', 'turbopuffer', 'kosha']));
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS + 1);
    await seedDocument(ORG_A, PARKING);
    kosha.failAlways('unavailable');
    await expect(sync(ORG_A)).rejects.toThrow('the index outbox of org_outbox_a is behind on kosha');
    expect(await states(ORG_A)).toEqual([
      'kosha/g1 building 0',
      'postgres/g1 active 0',
      'turbopuffer/g1 active 2 verified',
    ]);
    expect((await pending(ORG_A)).every((row) => row.startsWith('kosha/'))).toBe(true);
    expect(lines.find((line) => line.msg === 'knowledge.index_sync_failed')).toMatchObject({
      org_id: ORG_A,
      adapter: 'kosha',
      failure: 'unavailable',
    });
    kosha.recover();
    expect(await sync(ORG_A)).toMatchObject({ verified: 1 });
    expect(await states(ORG_A)).toContain('kosha/g1 active 2 verified');
  });

  it('gives a retired space only its drop', async () => {
    const { docId } = await seedDocument(ORG_A, PARKING);
    await sync(ORG_A);
    await withKnowledge(database.db, ORG_A, async (tx) => {
      const db = kdb(tx);
      await db
        .insertInto('knowledge.index_state')
        .values({ org_id: ORG_A, adapter: 'turbopuffer', generation: 7, fingerprint: 'openai:old', status: 'retired' })
        .execute();
      await db
        .insertInto('knowledge.index_queue')
        .values([
          {
            org_id: ORG_A,
            adapter: 'turbopuffer',
            generation: 7,
            operation: 'upsert',
            chunk_id: 'chk_x',
            doc_id: docId,
          },
          { org_id: ORG_A, adapter: 'turbopuffer', generation: 7, operation: 'drop_space' },
        ])
        .execute();
    });
    turbopuffer.requests.length = 0;
    await sync(ORG_A);
    expect(turbopuffer.requests).toEqual([`dropSpace ${ORG_A}/g7`]);
    expect(await pending(ORG_A)).toEqual([]);
    // Nothing removed the document from the active space.
    expect(turbopuffer.chunksIn(space(ORG_A))).toHaveLength(2);
  });

  it('sends one organization’s chunks to its own space only', async () => {
    const a = await seedDocument(ORG_A, PARKING);
    const b = await seedDocument(ORG_B, ['Parking for visitors of B.']);
    await sync(ORG_A);
    expect(turbopuffer.spaces()).toEqual([space(ORG_A)]);
    await sync(ORG_B);
    expect(chunkIdsIn(turbopuffer, space(ORG_A))).toEqual(a.chunkIds);
    expect(chunkIdsIn(turbopuffer, space(ORG_B))).toEqual(b.chunkIds);
    // Row-level security: one organization's sync never reads another's rows.
    await withKnowledge(database.db, ORG_B, (tx) =>
      kdb(tx)
        .insertInto('knowledge.index_queue')
        .values({ org_id: ORG_B, adapter: 'turbopuffer', generation: 1, operation: 'delete_doc', doc_id: b.docId })
        .execute(),
    );
    expect(await sync(ORG_A)).toMatchObject({ applied: 0 });
    expect(await pending(ORG_B)).toHaveLength(1);
  });
});

describe('the re-embed with an external index', () => {
  it('fills the external space of the new generation and flips it after Postgres, while Postgres answers', async () => {
    const { chunkIds } = await seedDocument(ORG_A, PARKING);
    await sync(ORG_A);
    activateIndex('turbopuffer');
    lookup.switchTo('embeddings', 'cohere', { by: 'auto', reason: null });
    clock.advance(REEMBED_AFTER_SWITCH_MS);

    await job(reembedOrgJob, { orgId: ORG_A });
    // Postgres flipped to generation 2; its external space waits for the sync's verification.
    expect(await states(ORG_A)).toEqual([
      'postgres/g1 retired 2',
      'postgres/g2 active 2 verified',
      'turbopuffer/g1 retired 2 verified',
      'turbopuffer/g2 building 0',
    ]);
    expect(await searchedBy(ORG_A)).toBe('postgres');

    await sync(ORG_A);
    expect(await states(ORG_A)).toContain('turbopuffer/g2 active 2 verified');
    const next = space(ORG_A, 2, cohere.fingerprint);
    expect(turbopuffer.spaces()).toEqual([next]);
    expect(chunkIdsIn(turbopuffer, next)).toEqual(chunkIds);
    expectSameVector(turbopuffer.chunksIn(next)[0]?.vector, (await cohere.embed([PARKING[0] as string]))[0]);
    expect(progress(ORG_A)).toEqual([
      'g1 building 0/2',
      'g1 active 2/2 verified',
      'g2 building 0/?',
      'g1 retired 2/? verified',
      'g2 active 2/2 verified',
    ]);
    expect(await searchedBy(ORG_A)).toBe('turbopuffer');
  });
});

describe('the drift job', () => {
  const driftOptions = {
    orphanAfterMs: ORPHAN_AFTER_MS,
    queueEmbedding: async () => {},
    queueReembed: async () => {},
  };

  it('rebuilds an active space that differs from Postgres; Postgres answers until it verifies again', async () => {
    const { chunkIds } = await seedDocument(ORG_A, PARKING);
    await sync(ORG_A);
    activateIndex('turbopuffer');
    await turbopuffer.remove(space(ORG_A), { chunkIds: [chunkIds[1] as string] });

    const counts = await driftOrg(services, ORG_A, driftOptions);
    expect(counts).toMatchObject({ spacesCompared: 1, spacesResynced: 1, spacesStarted: 0 });
    expect(lines.find((line) => line.msg === 'knowledge.index_drift')).toMatchObject({
      org_id: ORG_A,
      adapter: 'turbopuffer',
      expected: 2,
      counted: 1,
    });
    expect(await states(ORG_A)).toContain('turbopuffer/g1 building 0');
    expect(await searchedBy(ORG_A)).toBe('postgres');
    await sync(ORG_A);
    expect(chunkIdsIn(turbopuffer, space(ORG_A))).toEqual(chunkIds);
    expect(await searchedBy(ORG_A)).toBe('turbopuffer');
  });

  it('verifies again a space that matches, and compares nothing while Postgres is the only index', async () => {
    await seedDocument(ORG_A, PARKING);
    await sync(ORG_A);
    // Another document's chunk joins the active space: the next verification records its count.
    await seedDocument(ORG_A, ['Gift cards at the front desk.']);
    const [added] = await chunkIdsOf(ORG_A, `doc_outbox_${seeded}`);
    await withKnowledge(database.db, ORG_A, (tx) =>
      queueUpserts(services.jobs.send, tx, [{ chunkId: added as string, docKey: `doc_outbox_${seeded}` }], [1]),
    );
    await sync(ORG_A);
    expect(await states(ORG_A)).toContain('turbopuffer/g1 active 2 verified');
    clock.advance(86_400_000);
    expect(await driftOrg(services, ORG_A, driftOptions)).toMatchObject({ spacesCompared: 1, spacesResynced: 0 });
    expect(await states(ORG_A)).toContain('turbopuffer/g1 active 3 verified');
    const got = await call('GET', '/v1/ops/search-index', 'reader');
    expect(
      got.body.orgs.find(
        (row: { org_id: string; adapter: string }) => row.org_id === ORG_A && row.adapter === 'turbopuffer',
      ),
    ).toMatchObject({ chunk_count: 3, verified_at: new Date(clock.start.getTime() + 86_400_000).toISOString() });
    lookup.setBinding(fakeBinding('search.index', ['postgres']));
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS + 1);
    expect(await driftOrg(services, ORG_B, driftOptions)).toMatchObject({ spacesCompared: 0, spacesStarted: 0 });
  });

  it('fails a document that waited a day for the active index as search_index_sync_failed', async () => {
    await seedDocument(ORG_A, ['Opening hours are posted at the door.']);
    await sync(ORG_A);
    activateIndex('turbopuffer');
    const documentId = await uploadAndProcess('Visitors park behind the building.');
    turbopuffer.failAlways('unavailable');
    clock.advance(STUCK_DOCUMENT_MS + 60_000);
    await driftOrg(services, ORG_A, driftOptions).catch(() => undefined);
    const row = await documentRow(ORG_A, documentId);
    expect(row.status).toBe('failed');
    expect(row.error).toMatchObject({ code: 'search_index_sync_failed', retryable: true, stage: 'indexing' });
  });
});

describe('the sweep', () => {
  it('queues the sync of each organization behind, and none while nothing waits', async () => {
    lookup.setBinding(fakeBinding('search.index', ['postgres', 'turbopuffer'], { levels: { turbopuffer: 'coded' } }));
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS + 1);
    await seedDocument(ORG_A, PARKING);
    await job(indexSweepJob, {});
    expect(syncsSent()).toEqual([]);

    // turbopuffer made Ready (QUESTIONS.md Q39): every organization with knowledge needs its space.
    lookup.setBinding(fakeBinding('search.index', ['postgres', 'turbopuffer']));
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS + 1);
    await job(indexSweepJob, {});
    expect(syncsSent()).toEqual([`${ORG_A} `]);
    expect(indexSweepJob.schedules).toEqual([{ cron: '*/5 * * * *', tz: 'UTC', data: {} }]);
  });
});

describe('the operator’s routes', () => {
  it('GET /v1/ops/search-index answers the active index, every space with live counts, and the outbox lag', async () => {
    await seedDocument(ORG_A, PARKING);
    await seedDocument(ORG_B, ['Parking for visitors of B.']);
    await sync(ORG_A);
    await withKnowledge(database.db, ORG_B, (tx) =>
      kdb(tx)
        .insertInto('knowledge.index_queue')
        .values({ org_id: ORG_B, adapter: 'turbopuffer', generation: 1, operation: 'drop_space' })
        .execute(),
    );
    clock.advance(90_000);
    const got = await call('GET', '/v1/ops/search-index', 'reader');
    expect(got.status).toBe(200);
    expect(got.body.active_adapter).toBe('postgres');
    expect(got.body.outbox_lag_seconds).toBeGreaterThanOrEqual(90);
    expect(got.body.orgs.filter((row: { org_id: string }) => row.org_id.startsWith('org_outbox_'))).toEqual([
      { org_id: ORG_A, adapter: 'postgres', generation: 1, status: 'active', chunk_count: 2, verified_at: null },
      {
        org_id: ORG_A,
        adapter: 'turbopuffer',
        generation: 1,
        status: 'active',
        chunk_count: 2,
        verified_at: clock.start.toISOString(),
      },
      { org_id: ORG_B, adapter: 'postgres', generation: 1, status: 'active', chunk_count: 1, verified_at: null },
    ]);
    expect((await call('GET', '/v1/ops/search-index', 'admin')).status).toBe(403);
  });

  it('POST …/resync answers 202, rebuilds each external space from Postgres and queues the re-embed', async () => {
    const { chunkIds } = await seedDocument(ORG_A, PARKING);
    await sync(ORG_A);
    sent = [];
    const resync = await call('POST', `/v1/ops/search-index/orgs/${ORG_A}/resync`, 'operator');
    expect(resync.status).toBe(202);
    expect(resync.body).toEqual({ status: 'accepted' });
    expect(await states(ORG_A)).toContain('turbopuffer/g1 building 0');
    expect(sent.map((job) => `${job.name} ${job.key} ${job.inTx ? 'tx' : ''}`)).toEqual([
      `knowledge.index_sync ${ORG_A} tx`,
      `knowledge.reembed_org ${ORG_A} tx`,
    ]);
    turbopuffer.requests.length = 0;
    await sync(ORG_A);
    expect(turbopuffer.requests).toEqual([
      `dropSpace ${ORG_A}/g1`,
      `ensureSpace ${ORG_A}/g1`,
      `upsert ${ORG_A}/g1 ${chunkIds.join(',')}`,
    ]);
    expect(await states(ORG_A)).toContain('turbopuffer/g1 active 2 verified');
  });

  it('POST …/resync with Postgres the only index queues the re-embed alone; 404 and 403 otherwise', async () => {
    lookup.setBinding(fakeBinding('search.index', ['postgres']));
    clock.advance(BINDING_LOOKUP.CACHE_TTL_MS + 1);
    await seedDocument(ORG_A, PARKING);
    const resync = await call('POST', `/v1/ops/search-index/orgs/${ORG_A}/resync`, 'operator');
    expect(resync.status).toBe(202);
    expect(sent.map((job) => job.name)).toEqual(['knowledge.reembed_org']);
    expect(await states(ORG_A)).toEqual(['postgres/g1 active 0']);
    expect((await call('POST', '/v1/ops/search-index/orgs/org_outbox_missing/resync', 'operator')).status).toBe(404);
    expect((await call('POST', `/v1/ops/search-index/orgs/${ORG_A}/resync`, 'reader')).status).toBe(403);
  });
});

describe('an organization the kit deleted', () => {
  it('gets nothing sent to an index: its rows are marked applied, and nothing is compared or rebuilt', async () => {
    await seedDocument(ORG_DELETED, PARKING);
    await withKnowledge(database.db, ORG_DELETED, (tx) =>
      kdb(tx)
        .insertInto('knowledge.index_state')
        .values({
          org_id: ORG_DELETED,
          adapter: 'turbopuffer',
          generation: 1,
          fingerprint: openai.fingerprint,
          status: 'building',
        })
        .execute(),
    );
    await withKnowledge(database.db, ORG_DELETED, (tx) =>
      kdb(tx)
        .insertInto('knowledge.index_queue')
        .values({ org_id: ORG_DELETED, adapter: 'turbopuffer', generation: 1, operation: 'drop_space' })
        .execute(),
    );
    // The sweep queues it for its pending row only, never for its building space or a missing one.
    await job(indexSweepJob, {});
    expect(syncsSent()).toEqual([`${ORG_DELETED} `]);
    expect(await sync(ORG_DELETED)).toEqual({ started: 0, applied: 1, upserted: 0, verified: 0, confirmed: 0 });
    expect(turbopuffer.requests).toEqual([]);
    expect(await pending(ORG_DELETED)).toEqual([]);
    sent = [];
    await job(indexSweepJob, {});
    expect(syncsSent()).toEqual([]);
    expect(
      await driftOrg(services, ORG_DELETED, {
        orphanAfterMs: ORPHAN_AFTER_MS,
        queueEmbedding: async () => {},
        queueReembed: async () => {},
      }),
    ).toMatchObject({ spacesCompared: 0, spacesStarted: 0 });
    const resync = await call('POST', `/v1/ops/search-index/orgs/${ORG_DELETED}/resync`, 'operator');
    expect(resync.status).toBe(409);
    expect(turbopuffer.requests).toEqual([]);
  });
});

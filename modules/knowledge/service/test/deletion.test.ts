// Deleting knowledge documents on the test database (design 7.7 "Deletion"; 16 "Deletion" and
// "Document lifecycle"): after a delete no chunk, vector, index entry or file is left in either store
// and the record shows each store; a crash mid-purge resumes; a stale index write can't bring the
// document back; deleting a document mid-processing cancels it; the sweep queues every running
// deletion, a restore's replayed ones included; and one organization never reaches another's.

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import {
  type DeletionRecord,
  type EventEnvelope,
  type IndexSpace,
  type KitCaller,
  type OrgId,
  uploadFinalKey,
  uploadFolder,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import {
  encodeFakeDocument,
  FakeAdapterLookup,
  FakeBillingLimits,
  FakeBlobStore,
  FakeDeletionLog,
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
import {
  DELETION_RECHECK_AFTER_MS,
  deleteDocumentJob,
  processDocumentJob,
  recheckDeletionJob,
  sweepDeletionsJob,
} from '../src/jobs.ts';
import { routes } from '../src/routes.ts';
import { asCore, clearUploads, seedUpload } from './support.ts';

const database = useTestDatabase();
const ORG_A = 'org_del_a';
const ORG_B = 'org_del_b';
const HOUR = 3_600_000;

beforeAll(async () => {
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
});

afterEach(async () => {
  await withKnowledgePlatform(database.db, async (tx) => {
    const db = kdb(tx);
    await db.deleteFrom('knowledge.index_queue').where('org_id', 'like', 'org_del_%').execute();
    await db.deleteFrom('knowledge.chunks').where('org_id', 'like', 'org_del_%').execute();
    await db.deleteFrom('knowledge.docs').where('org_id', 'like', 'org_del_%').execute();
    await db.deleteFrom('knowledge.index_state').where('org_id', 'like', 'org_del_%').execute();
  });
  await clearUploads(database.db, 'org_del_%');
  await asCore(database.db, (trx) => trx.deleteFrom('core.deletions').where('org_id', 'like', 'org_del_%').execute());
});

class Clock {
  at = new Date('2026-12-09T09:00:00Z');
  readonly now = (): Date => new Date(this.at.getTime());
  advance(ms: number): void {
    this.at = new Date(this.at.getTime() + ms);
  }
}

interface Sent {
  name: string;
  data: { orgId: string; documentId: string; deletionId?: string };
  key: string | undefined;
  inTx: boolean;
  startAfter: Date | undefined;
}

let clock: Clock;
let uploads: FakeUploadService;
let events: FakeEventSink;
let extractor: FakeDocumentExtractor;
let embedder: FakeEmbedder;
let r2: FakeBlobStore;
let s3: FakeBlobStore;
let external: FakeSearchIndex;
let deletionLog: FakeDeletionLog;
let lookup: FakeAdapterLookup;
let sent: Sent[];
let lines: Array<{ level: string; msg: string } & Record<string, unknown>>;
let services: Services;

beforeEach(() => {
  clock = new Clock();
  uploads = new FakeUploadService({ now: clock.now });
  events = new ModuleEventSink();
  extractor = new FakeDocumentExtractor();
  embedder = new FakeEmbedder({ id: 'openai' });
  r2 = new FakeBlobStore({ id: 'r2' });
  s3 = new FakeBlobStore({ id: 's3' });
  external = new FakeSearchIndex({ id: 'turbopuffer' });
  deletionLog = new FakeDeletionLog({ now: clock.now });
  sent = [];
  lines = [];
  lookup = new FakeAdapterLookup({
    now: clock.now,
    bindings: [
      fakeBinding('storage', ['r2', 's3']),
      fakeBinding('document.extraction', ['local']),
      fakeBinding('embeddings', ['openai']),
    ],
    adapters: {
      storage: { r2: () => r2, s3: () => s3 },
      'document.extraction': { local: () => extractor },
      embeddings: { openai: () => embedder },
      'search.index': { turbopuffer: () => external },
    },
  });
  const send: JobSender = inModuleSend(async (definition, data, options) => {
    sent.push({
      name: definition.name,
      data: data as Sent['data'],
      key: options?.singletonKey,
      inTx: options?.tx !== undefined,
      startAfter: options?.startAfter,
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
      deletionLog,
      limits: new FakeBillingLimits({ now: clock.now }),
      failover: new FakeFailover({ lookup, now: clock.now }),
    },
  };
});

// The API ------------------------------------------------------------------------------------------

function caller(permissions: VoicePermission[], orgId: OrgId): KitCaller {
  const now = clock.now();
  return {
    userId: 'usr_ana',
    orgId,
    permissions,
    source: { kind: 'session', id: 'ses_1' },
    tokenId: 'tok_1',
    issuedAt: new Date(now.getTime() - 60_000),
    expiresAt: new Date(now.getTime() + 600_000),
  };
}

const PERMISSIONS: Record<string, [VoicePermission[], OrgId]> = {
  admin: [['voice.knowledge.manage'], ORG_A],
  other: [['voice.knowledge.manage'], ORG_B],
  agents: [['voice.agents.manage'], ORG_A],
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
  const { app } = createApiApp({ verifier, routers: [routes], logger: services.logger, now: clock.now, services });
  const res = await app.request(
    new Request(`http://voice.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'POST' ? { 'idempotency-key': `del-key-${keys}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
  return { status: res.status, body: (text === '' ? null : JSON.parse(text)) as any };
}

// Helpers ------------------------------------------------------------------------------------------

const PRICE_LIST = encodeFakeDocument([
  'Haircut: $35\nBeard trim: $20\nWe are open Monday to Friday.',
  'Coupe de cheveux: 35 $\nNous sommes ouverts du lundi au vendredi.',
]);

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

interface Doc {
  id: string;
  uploadId: string;
  orgId: OrgId;
}

/** A document made from an upload whose original is in R2, processed to `ready` unless `process` is false. */
async function document(orgId: OrgId = ORG_A, process = true): Promise<Doc> {
  const record = uploads.seedUpload(orgId, {
    kind: 'knowledge_document',
    fileName: 'Price list.pdf',
    status: 'ready',
    checkedType: 'pdf',
    size: PRICE_LIST.byteLength,
  });
  await seedUpload(database.db, orgId, record.id);
  await r2.put(uploadFinalKey(orgId, record.id), new Blob([PRICE_LIST]).stream(), { contentType: 'application/pdf' });
  const created = await call('POST', '/v1/knowledge/documents', orgId === ORG_A ? 'admin' : 'other', {
    upload_id: record.id,
  });
  expect(created.status).toBe(201);
  const doc = { id: created.body.id as string, uploadId: record.id, orgId };
  if (process) await job(processDocumentJob, { orgId, documentId: doc.id });
  return doc;
}

async function remove(doc: Doc, token = 'admin'): Promise<string> {
  const answer = await call('DELETE', `/v1/knowledge/documents/${doc.id}`, token);
  expect(answer.status).toBe(202);
  return answer.body.deletion_id as string;
}

function runDeletion(doc: Doc, deletionId: string) {
  return job(deleteDocumentJob, { orgId: doc.orgId, deletionId, documentId: doc.id });
}

function recheck(doc: Doc, deletionId: string) {
  return job(recheckDeletionJob, { orgId: doc.orgId, deletionId, documentId: doc.id });
}

async function record(deletionId: string, token = 'admin'): Promise<DeletionRecord> {
  const answer = await call('GET', `/v1/deletions/${deletionId}`, token);
  expect(answer.status).toBe(200);
  return answer.body as DeletionRecord;
}

function storeOf(deletion: DeletionRecord, store: string, adapter: string) {
  return deletion.stores.find((entry) => entry.store === store && entry.adapter === adapter);
}

async function rows(doc: Doc) {
  return withKnowledge(database.db, doc.orgId, async (tx) => {
    const db = kdb(tx);
    const chunks = await db.selectFrom('knowledge.chunks').select('id').where('doc_id', '=', doc.id).execute();
    const vectors = await db
      .selectFrom('knowledge.vectors')
      .innerJoin('knowledge.chunks', 'knowledge.chunks.id', 'knowledge.vectors.chunk_id')
      .select('knowledge.vectors.chunk_id')
      .where('knowledge.chunks.doc_id', '=', doc.id)
      .execute();
    return { chunks: chunks.length, vectors: vectors.length };
  });
}

function filesOf(store: FakeBlobStore, doc: Doc): string[] {
  const prefix = uploadFolder(doc.orgId, doc.uploadId);
  return store.keys().filter((key) => key.startsWith(prefix));
}

async function tombstoneOf(doc: Doc) {
  return withKnowledge(database.db, doc.orgId, (tx) =>
    kdb(tx)
      .selectFrom('knowledge.docs')
      .select(['id', 'upload_id', 'title', 'file_prefix', 'status', 'chunk_count', 'warnings', 'purged_at'])
      .where('id', '=', doc.id)
      .executeTakeFirst(),
  );
}

/**
 * The document's chunks in an external index's generation 1, as the outbox will write them (Wave 3),
 * with another document's chunk beside them that must stay.
 */
async function indexExternally(doc: Doc): Promise<IndexSpace> {
  const { fingerprint, chunks } = await withKnowledge(database.db, doc.orgId, async (tx) => {
    const db = kdb(tx);
    const state = await db
      .selectFrom('knowledge.index_state')
      .select('fingerprint')
      .where('adapter', '=', 'postgres')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('knowledge.index_state')
      .values({
        org_id: doc.orgId,
        adapter: 'turbopuffer',
        generation: 1,
        fingerprint: state.fingerprint,
        status: 'active',
      })
      .execute();
    const chunks = await db
      .selectFrom('knowledge.chunks')
      .select(['id', 'text', 'language'])
      .where('doc_id', '=', doc.id)
      .execute();
    return { fingerprint: state.fingerprint, chunks };
  });
  const space = { orgId: doc.orgId, generation: 1, fingerprint };
  await external.ensureSpace(space);
  const vectors = await embedder.embed(['a passage', ...chunks.map((chunk) => chunk.text)]);
  await external.upsert(space, [
    {
      id: 'chk_other',
      docId: 'doc_other',
      text: 'Other document',
      vector: vectors[0] as number[],
      lang: 'en',
      kind: 'document',
    },
    ...chunks.map((chunk, i) => ({
      id: chunk.id,
      docId: doc.id,
      text: chunk.text,
      vector: vectors[i + 1] as number[],
      lang: chunk.language,
      kind: 'document' as const,
    })),
  ]);
  return space;
}

function docEvents(documentId: string): EventEnvelope[] {
  return events.emitted.filter((event) => (event.data as { document_id?: string }).document_id === documentId);
}

function logged(deletionId: string): string[] {
  return deletionLog
    .entries()
    .filter((entry) => entry.record.id === deletionId)
    .map((entry) => entry.record.status);
}

// Tests ----------------------------------------------------------------------------------------------

describe('deleting a document', () => {
  it('accepts the deletion in one transaction: deleting, the upload released, the record logged, the job queued', async () => {
    const doc = await document();
    const deletionId = await remove(doc);
    expect(deletionId).toMatch(/^del_/);

    const read = await call('GET', `/v1/knowledge/documents/${doc.id}`, 'admin');
    expect(read.body.status).toBe('deleting');
    expect(docEvents(doc.id).at(-1)).toMatchObject({
      type: 'knowledge_document.updated',
      data: { status: 'deleting' },
    });
    // The upload's row and file name go at this commit; its files wait for step 4.
    expect(uploads.uploadsOf(ORG_A).find((u) => u.id === doc.uploadId)).toBeUndefined();
    expect(filesOf(r2, doc)).toHaveLength(2);
    // The text and file routes stop at once, and the agent's search reads ready documents only.
    expect((await call('GET', `/v1/knowledge/documents/${doc.id}/text`, 'admin')).status).toBe(404);
    expect((await call('GET', `/v1/knowledge/documents/${doc.id}/file`, 'admin')).status).toBe(404);

    const running = await record(deletionId);
    expect(running).toEqual({
      id: deletionId,
      org_id: ORG_A,
      subject: 'knowledge_document',
      subject_id: doc.id,
      actor: 'usr_ana',
      status: 'running',
      requested_at: '2026-12-09T09:00:00.000Z',
      verified_at: null,
      stores: [],
    });
    expect(logged(deletionId)).toEqual(['running']);
    expect(sent.filter((s) => s.name === 'knowledge.delete_document')).toEqual([
      {
        name: 'knowledge.delete_document',
        data: { orgId: ORG_A, deletionId, documentId: doc.id },
        key: deletionId,
        inTx: true,
        startAfter: undefined,
      },
    ]);
  });

  it('leaves no chunk, vector, index entry or file, and the record shows each store', async () => {
    const doc = await document();
    const space = await indexExternally(doc);
    // Reads try both stores, so a copy in S3 goes too, whatever the upload said.
    await s3.put(`${uploadFolder(ORG_A, doc.uploadId)}original`, new Blob([PRICE_LIST]).stream(), {
      contentType: 'application/pdf',
    });
    expect(await rows(doc)).toEqual({ chunks: 2, vectors: 2 });

    const deletionId = await remove(doc);
    clock.advance(5_000);
    await runDeletion(doc, deletionId);

    expect(await rows(doc)).toEqual({ chunks: 0, vectors: 0 });
    expect(filesOf(r2, doc)).toEqual([]);
    expect(filesOf(s3, doc)).toEqual([]);
    expect(await external.count(space, { docId: doc.id })).toBe(0);
    expect(external.chunksIn(space).map((chunk) => chunk.id)).toEqual(['chk_other']);

    const verified = await record(deletionId);
    expect(verified.status).toBe('verified');
    expect(verified.verified_at).toBe('2026-12-09T09:00:05.000Z');
    expect(verified.stores).toEqual([
      {
        store: 'search_index',
        adapter: 'turbopuffer',
        counts: { index_entries: 2 },
        verified_at: '2026-12-09T09:00:05.000Z',
      },
      {
        store: 'database',
        adapter: 'postgres',
        counts: { kb_vectors: 2, kb_chunks: 2 },
        verified_at: '2026-12-09T09:00:05.000Z',
      },
      { store: 'object_storage', adapter: 'r2', counts: { objects: 2 }, verified_at: '2026-12-09T09:00:05.000Z' },
      { store: 'object_storage', adapter: 's3', counts: { objects: 1 }, verified_at: '2026-12-09T09:00:05.000Z' },
    ]);
    // Every change of the record is logged, the last one verified, IDs and numbers only.
    expect(logged(deletionId).at(0)).toBe('running');
    expect(logged(deletionId).at(-1)).toBe('verified');
    expect(JSON.stringify(deletionLog.entries())).not.toContain('Price list');

    // The document is gone; its tombstone keeps IDs only.
    expect((await call('GET', `/v1/knowledge/documents/${doc.id}`, 'admin')).status).toBe(404);
    expect((await call('DELETE', `/v1/knowledge/documents/${doc.id}`, 'admin')).status).toBe(404);
    const listed = await call('GET', '/v1/knowledge/documents', 'admin');
    expect(listed.body.items.map((item: { id: string }) => item.id)).not.toContain(doc.id);
    expect(listed.body.counts.deleting).toBe(0);
    const tomb = await tombstoneOf(doc);
    expect(tomb).toMatchObject({
      id: doc.id,
      upload_id: doc.uploadId,
      title: null,
      file_prefix: null,
      status: 'deleting',
      chunk_count: null,
      warnings: [],
    });
    expect(tomb?.purged_at).toEqual(new Date('2026-12-09T09:00:05.000Z'));
    expect(docEvents(doc.id).at(-1)).toMatchObject({
      type: 'knowledge_document.deleted',
      data: { document_id: doc.id, deletion_id: deletionId },
    });

    // The recheck waits for the longest processing time from the request, queued with the verification.
    expect(sent.filter((s) => s.name === 'knowledge.recheck_deletion')).toEqual([
      {
        name: 'knowledge.recheck_deletion',
        data: { orgId: ORG_A, deletionId, documentId: doc.id },
        key: deletionId,
        inTx: true,
        startAfter: new Date(Date.parse('2026-12-09T09:00:00.000Z') + DELETION_RECHECK_AFTER_MS),
      },
    ]);

    // A run again finds it verified: it logs the record again and changes nothing.
    const entries = deletionLog.entries().length;
    await runDeletion(doc, deletionId);
    expect(deletionLog.entries().length).toBe(entries + 1);
    expect(docEvents(doc.id).filter((event) => event.type === 'knowledge_document.deleted')).toHaveLength(1);
  });

  it('leaves a Coded store alone: it never held a file and has no settings to reach it with (contracts Q268)', async () => {
    // As the real bindings start: S3 is Coded, and every call to it fails until it is made Ready.
    lookup.setBinding(fakeBinding('storage', ['r2', 's3'], { levels: { s3: 'coded' } }));
    s3.failAlways('auth');
    const doc = await document();

    const deletionId = await remove(doc);
    clock.advance(5_000);
    await runDeletion(doc, deletionId);

    expect(filesOf(r2, doc)).toEqual([]);
    const verified = await record(deletionId);
    expect(verified.status).toBe('verified');
    expect(verified.stores.map((store) => `${store.store}:${store.adapter}`)).toEqual([
      'database:postgres',
      'object_storage:r2',
    ]);
  });

  it('says the purge in the module outbox: knowledge.doc.updated.v1, deleting and purged', async () => {
    const doc = await document();
    const deletionId = await remove(doc);
    await runDeletion(doc, deletionId);
    const events = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .selectFrom('knowledge.outbox')
        .select(['payload'])
        .where('type', '=', 'knowledge.doc.updated.v1')
        .where('aggregate_id', '=', doc.id)
        .orderBy('aggregate_version')
        .execute(),
    );
    expect(events.at(-1)?.payload).toMatchObject({
      document_id: doc.id,
      upload_id: doc.uploadId,
      status: 'deleting',
      purged: true,
    });
  });

  it('answers the same deletion while it runs, and needs voice.knowledge.manage', async () => {
    const doc = await document();
    const first = await remove(doc);
    const again = await remove(doc);
    expect(again).toBe(first);
    const count = await asCore(database.db, (trx) =>
      trx.selectFrom('core.deletions').select('id').where('subject_id', '=', doc.id).execute(),
    );
    expect(count).toHaveLength(1);
    expect((await call('DELETE', `/v1/knowledge/documents/${doc.id}`, 'agents')).status).toBe(403);
    expect((await call('GET', `/v1/deletions/${first}`, 'agents')).status).toBe(403);
    expect((await call('DELETE', '/v1/knowledge/documents/doc_unknown', 'admin')).status).toBe(404);
    expect((await call('GET', '/v1/deletions/del_unknown', 'admin')).status).toBe(404);
  });

  it("keeps organizations apart: another organization's document and deletion are not found", async () => {
    const mine = await document(ORG_A);
    const theirs = await document(ORG_B);
    expect((await call('DELETE', `/v1/knowledge/documents/${mine.id}`, 'other')).status).toBe(404);
    const deletionId = await remove(theirs, 'other');
    expect((await call('GET', `/v1/deletions/${deletionId}`, 'admin')).status).toBe(404);
    await runDeletion(theirs, deletionId);
    // Their deletion leaves my document, its rows and its files alone.
    expect((await call('GET', `/v1/knowledge/documents/${mine.id}`, 'admin')).body.status).toBe('ready');
    expect(await rows(mine)).toEqual({ chunks: 2, vectors: 2 });
    expect(filesOf(r2, mine)).toHaveLength(2);
    expect(filesOf(r2, theirs)).toEqual([]);
    // A job sent with my organization but their deletion finds nothing to run.
    await job(deleteDocumentJob, { orgId: ORG_A, deletionId, documentId: theirs.id });
    expect((await record(deletionId, 'other')).status).toBe('verified');
  });

  it('cancels a document waiting to be processed: processing stops and saves nothing', async () => {
    const doc = await document(ORG_A, false);
    const deletionId = await remove(doc);
    await job(processDocumentJob, { orgId: ORG_A, documentId: doc.id });
    expect(extractor.calls).toHaveLength(0);
    expect(await rows(doc)).toEqual({ chunks: 0, vectors: 0 });
    await runDeletion(doc, deletionId);
    expect(docEvents(doc.id).map((event) => event.type)).toEqual([
      'knowledge_document.created',
      'knowledge_document.updated',
      'knowledge_document.deleted',
    ]);
    const verified = await record(deletionId);
    expect(storeOf(verified, 'database', 'postgres')?.counts).toEqual({});
    expect(storeOf(verified, 'object_storage', 'r2')?.counts).toEqual({ objects: 1 });
  });

  it('refuses with 503 and changes nothing when the deletion log takes no entry', async () => {
    const doc = await document();
    deletionLog.setUnavailable(true);
    expect((await call('DELETE', `/v1/knowledge/documents/${doc.id}`, 'admin')).status).toBe(503);
    expect((await call('GET', `/v1/knowledge/documents/${doc.id}`, 'admin')).body.status).toBe('ready');
    const none = await asCore(database.db, (trx) =>
      trx.selectFrom('core.deletions').select('id').where('subject_id', '=', doc.id).execute(),
    );
    expect(none).toEqual([]);
  });

  it('serves any deletion of the organization, its own purge included', async () => {
    await asCore(database.db, (trx) =>
      trx
        .insertInto('core.deletions')
        .values({ id: 'del_org_purge', org_id: ORG_A, subject: 'org', subject_id: ORG_A, actor: 'system' })
        .execute(),
    );
    expect(await record('del_org_purge')).toMatchObject({ subject: 'org', subject_id: ORG_A, actor: 'system' });
  });
});

describe('a deletion that fails part way', () => {
  it('resumes after a store fails to delete a key, summing the counts of both attempts', async () => {
    const doc = await document();
    const deletionId = await remove(doc);
    r2.failNextDeleteOf(`${uploadFolder(ORG_A, doc.uploadId)}original`);
    await expect(runDeletion(doc, deletionId)).rejects.toThrow(/could not be deleted/);

    const partial = await record(deletionId);
    expect(partial.status).toBe('running');
    expect(storeOf(partial, 'database', 'postgres')).toMatchObject({ counts: { kb_vectors: 2, kb_chunks: 2 } });
    expect(storeOf(partial, 'database', 'postgres')?.verified_at).not.toBeNull();
    expect(storeOf(partial, 'object_storage', 'r2')).toEqual({
      store: 'object_storage',
      adapter: 'r2',
      counts: { objects: 1 },
      verified_at: null,
    });
    expect((await call('GET', `/v1/knowledge/documents/${doc.id}`, 'admin')).body.status).toBe('deleting');

    await runDeletion(doc, deletionId);
    const verified = await record(deletionId);
    expect(verified.status).toBe('verified');
    expect(storeOf(verified, 'object_storage', 'r2')?.counts).toEqual({ objects: 2 });
    expect(storeOf(verified, 'database', 'postgres')?.counts).toEqual({ kb_vectors: 2, kb_chunks: 2 });
    expect(filesOf(r2, doc)).toEqual([]);
  });

  it('resumes after the index, a listing or the log fails, and never reports a store it could not check', async () => {
    const doc = await document();
    const space = await indexExternally(doc);
    const deletionId = await remove(doc);

    external.failNext('unavailable', { method: 'remove' });
    await expect(runDeletion(doc, deletionId)).rejects.toThrow();
    expect((await record(deletionId)).stores).toEqual([]);

    s3.failNext('unavailable', { method: 'list' });
    await expect(runDeletion(doc, deletionId)).rejects.toThrow();
    const partial = await record(deletionId);
    expect(storeOf(partial, 'object_storage', 's3')).toBeUndefined();
    expect(storeOf(partial, 'search_index', 'turbopuffer')?.counts).toEqual({ index_entries: 2 });

    deletionLog.setUnavailable(true);
    await expect(runDeletion(doc, deletionId)).rejects.toThrow();
    deletionLog.setUnavailable(false);

    await runDeletion(doc, deletionId);
    const verified = await record(deletionId);
    expect(verified.status).toBe('verified');
    // Each attempt counted what it found, so the entries removed before a failure are counted once.
    expect(storeOf(verified, 'search_index', 'turbopuffer')?.counts).toEqual({ index_entries: 2 });
    expect(storeOf(verified, 'database', 'postgres')?.counts).toEqual({ kb_vectors: 2, kb_chunks: 2 });
    expect(await external.count(space, { docId: doc.id })).toBe(0);
  });

  it('stays running while a store an earlier attempt began is no longer listed', async () => {
    const doc = await document();
    const deletionId = await remove(doc);
    r2.failNextDeleteOf(uploadFinalKey(ORG_A, doc.uploadId));
    await expect(runDeletion(doc, deletionId)).rejects.toThrow(/could not be deleted/);
    // R2's settings are gone from this build: its partial evidence can't be verified, so nothing is.
    lookup.setBinding(fakeBinding('storage', ['s3']));
    clock.advance(60_000);
    await expect(runDeletion(doc, deletionId)).rejects.toThrow(/did not check: object_storage:r2/);
    expect((await record(deletionId)).status).toBe('running');
    lookup.setBinding(fakeBinding('storage', ['r2', 's3']));
    clock.advance(60_000);
    await runDeletion(doc, deletionId);
    const verified = await record(deletionId);
    expect(verified.status).toBe('verified');
    expect(storeOf(verified, 'object_storage', 'r2')?.counts).toEqual({ objects: 2 });
  });

  it('stays running while an index that holds spaces has no adapter in this build', async () => {
    const doc = await document();
    await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .insertInto('knowledge.index_state')
        .values({ org_id: ORG_A, adapter: 'kosha', generation: 1, fingerprint: 'openai:x', status: 'retired' })
        .execute(),
    );
    const deletionId = await remove(doc);
    await expect(runDeletion(doc, deletionId)).rejects.toThrow(/no adapter for it/);
    expect((await record(deletionId)).status).toBe('running');
  });
});

describe('a stale index write', () => {
  it('gives way at step 1: pending writes of the document are replaced by one removal per external space', async () => {
    const doc = await document();
    const other = await document();
    await indexExternally(doc);
    await withKnowledge(database.db, ORG_A, async (tx) => {
      const db = kdb(tx);
      await db
        .insertInto('knowledge.index_state')
        .values([
          { org_id: ORG_A, adapter: 'turbopuffer', generation: 2, fingerprint: 'openai:next', status: 'building' },
          { org_id: ORG_A, adapter: 'turbopuffer', generation: 3, fingerprint: 'openai:old', status: 'retired' },
        ])
        .execute();
      const row = { org_id: ORG_A, adapter: 'turbopuffer', operation: 'upsert' as const };
      await db
        .insertInto('knowledge.index_queue')
        .values([
          { ...row, generation: 1, chunk_id: 'chk_1', doc_id: doc.id },
          { ...row, generation: 2, chunk_id: 'chk_1', doc_id: doc.id },
          { ...row, generation: 1, chunk_id: 'chk_0', doc_id: doc.id, applied_at: clock.now() },
          { ...row, generation: 1, chunk_id: 'chk_2', doc_id: other.id },
        ])
        .execute();
    });
    sent.length = 0;
    await remove(doc);
    const outbox = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .selectFrom('knowledge.index_queue')
        .select(['adapter', 'generation', 'operation', 'chunk_id', 'doc_id', 'applied_at'])
        .orderBy('id')
        .execute(),
    );
    expect(
      outbox.map((row) => [
        row.adapter,
        row.generation,
        row.operation,
        row.chunk_id,
        row.doc_id,
        row.applied_at !== null,
      ]),
    ).toEqual([
      ['turbopuffer', 1, 'upsert', 'chk_0', doc.id, true],
      ['turbopuffer', 1, 'upsert', 'chk_2', other.id, false],
      ['turbopuffer', 1, 'delete_doc', null, doc.id, false],
      ['turbopuffer', 2, 'delete_doc', null, doc.id, false],
    ]);
    // The organization's sync is queued with them, in the same transaction.
    expect(sent.filter((job) => job.name === 'knowledge.index_sync')).toEqual([
      { name: 'knowledge.index_sync', data: { orgId: ORG_A }, key: ORG_A, inTx: true, startAfter: undefined },
    ]);
  });

  it('that lands after the deletion is caught by the recheck, which adds what it found to the record', async () => {
    const doc = await document();
    const space = await indexExternally(doc);
    const deletionId = await remove(doc);
    await runDeletion(doc, deletionId);
    const before = await record(deletionId);

    // An index write in flight lands after step 2, and an OCR page's text after step 4.
    const vectors = await embedder.embed(['Haircut: $35']);
    await external.upsert(space, [
      {
        id: 'chk_late',
        docId: doc.id,
        text: 'Haircut: $35',
        vector: vectors[0] as number[],
        lang: 'en',
        kind: 'document',
      },
    ]);
    await r2.put(`${uploadFolder(ORG_A, doc.uploadId)}extracted.json`, new Blob(['{}']).stream(), {
      contentType: 'application/json',
    });
    clock.advance(DELETION_RECHECK_AFTER_MS);
    const entries = deletionLog.entries().length;
    await recheck(doc, deletionId);

    expect(await external.count(space, { docId: doc.id })).toBe(0);
    expect(filesOf(r2, doc)).toEqual([]);
    const after = await record(deletionId);
    expect(after.status).toBe('verified');
    expect(after.verified_at).toBe(before.verified_at);
    const at = clock.now().toISOString();
    expect(storeOf(after, 'search_index', 'turbopuffer')).toMatchObject({
      counts: { index_entries: 3 },
      verified_at: at,
    });
    expect(storeOf(after, 'object_storage', 'r2')).toMatchObject({ counts: { objects: 3 }, verified_at: at });
    // The stores the recheck found clean keep their evidence as it was.
    expect(storeOf(after, 'database', 'postgres')).toEqual(storeOf(before, 'database', 'postgres'));
    expect(storeOf(after, 'object_storage', 's3')).toEqual(storeOf(before, 'object_storage', 's3'));
    expect(deletionLog.entries().length).toBe(entries + 2);
    expect(lines.find((line) => line.msg === 'knowledge.deletion_recheck_found')).toMatchObject({
      level: 'warn',
      deletion_id: deletionId,
      stores: 'search_index:turbopuffer,object_storage:r2',
    });

    // A recheck that finds nothing changes nothing.
    await recheck(doc, deletionId);
    expect(deletionLog.entries().length).toBe(entries + 2);
    expect(await record(deletionId)).toEqual(after);
  });
});

describe('the sweep', () => {
  it('queues every running deletion and logs those running past 24 hours', async () => {
    const first = await document();
    const firstId = await remove(first);
    clock.advance(23 * HOUR);
    const second = await document();
    const secondId = await remove(second);
    const verified = await document();
    await runDeletion(verified, await remove(verified));
    clock.advance(2 * HOUR);
    sent = [];

    await job(sweepDeletionsJob, {});
    const queued = sent.filter((s) => s.data.orgId?.startsWith('org_del_'));
    expect(queued).toEqual([
      {
        name: 'knowledge.delete_document',
        data: { orgId: ORG_A, deletionId: firstId, documentId: first.id },
        key: firstId,
        inTx: false,
        startAfter: undefined,
      },
      {
        name: 'knowledge.delete_document',
        data: { orgId: ORG_A, deletionId: secondId, documentId: second.id },
        key: secondId,
        inTx: false,
        startAfter: undefined,
      },
    ]);
    const late = lines.filter((line) => line.msg === 'knowledge.deletion_overdue');
    expect(late.map((line) => [line.level, line.deletion_id])).toEqual([['error', firstId]]);
  });

  it("finishes a deletion a restore's replay wrote back, with the document restored", async () => {
    const doc = await document();
    const deletionId = await remove(doc);
    await runDeletion(doc, deletionId);

    // The restore brings back the document, a chunk and the original; the replay sets the record
    // running again, with no stores, and the document deleting (infra QUESTIONS.md Q2).
    await withKnowledgePlatform(database.db, async (tx) => {
      const db = kdb(tx);
      await db
        .updateTable('knowledge.docs')
        .set({
          title: 'Price list.pdf',
          file_prefix: uploadFolder(ORG_A, doc.uploadId),
          purged_at: null,
          status: 'deleting',
        })
        .where('id', '=', doc.id)
        .execute();
      await db
        .insertInto('knowledge.chunks')
        .values({
          id: 'chk_restored',
          org_id: ORG_A,
          doc_id: doc.id,
          seq: 0,
          text: 'Haircut: $35',
          language: 'en',
          token_count: 4,
        })
        .execute();
    });
    await asCore(database.db, (trx) =>
      trx
        .updateTable('core.deletions')
        .set({ status: 'running', verified_at: null, stores: JSON.stringify({}) })
        .where('id', '=', deletionId)
        .execute(),
    );
    await r2.put(uploadFinalKey(ORG_A, doc.uploadId), new Blob([PRICE_LIST]).stream(), {
      contentType: 'application/pdf',
    });
    sent = [];

    await job(sweepDeletionsJob, {});
    const queued = sent.filter((s) => s.data.orgId === ORG_A);
    expect(queued.map((s) => s.data.deletionId)).toEqual([deletionId]);
    await runDeletion(doc, deletionId);

    const again = await record(deletionId);
    expect(again.status).toBe('verified');
    expect(storeOf(again, 'database', 'postgres')?.counts).toEqual({ kb_chunks: 1 });
    expect(storeOf(again, 'object_storage', 'r2')?.counts).toEqual({ objects: 1 });
    expect(await rows(doc)).toEqual({ chunks: 0, vectors: 0 });
    expect(filesOf(r2, doc)).toEqual([]);
    expect((await tombstoneOf(doc))?.title).toBeNull();
    expect((await call('GET', `/v1/knowledge/documents/${doc.id}`, 'admin')).status).toBe(404);
  });
});

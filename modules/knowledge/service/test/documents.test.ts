// Knowledge documents on the test database (design 7.7; 16 "Document lifecycle"): created from an
// upload with their job in the same transaction, processed through the fake parser and embedder,
// OCR'd on their own queue, failed with the right codes, retried and reprocessed, cancelled by a
// deletion, and kept apart between organizations.

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import {
  type EventEnvelope,
  type KitCaller,
  type OrgId,
  UPLOAD_LIMITS,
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
  FakeUploadService,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import { FakeNotifications } from '@devresponse/voice-db';
import { inModuleSend, ModuleEventSink, useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobDefinition, JobSender } from '@devresponse/voice-jobs';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import type { z } from 'zod';
import { CHUNK_MAX_TOKENS, chunkLanguage, chunkPages } from '../src/chunking.ts';
import { kdb, withKnowledge, withKnowledgePlatform } from '../src/db.ts';
import { ocrDocumentJob, processDocumentJob } from '../src/jobs.ts';
import { KEYWORD_ONLY_WARNING } from '../src/processing.ts';
import { reembedOrg } from '../src/reembed.ts';
import { routes } from '../src/routes.ts';
import { asCore, clearUploads, seedUpload } from './support.ts';

const database = useTestDatabase();
const ORG_A = 'org_docs_a';
const ORG_B = 'org_docs_b';
const logger = createLogger({ write: () => {} });

beforeAll(async () => {
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
});

afterEach(async () => {
  await withKnowledgePlatform(database.db, async (tx) => {
    const db = kdb(tx);
    await db.deleteFrom('knowledge.chunks').where('org_id', 'like', 'org_docs_%').execute();
    await db.deleteFrom('knowledge.docs').where('org_id', 'like', 'org_docs_%').execute();
    await db.deleteFrom('knowledge.index_state').where('org_id', 'like', 'org_docs_%').execute();
  });
  await clearUploads(database.db, 'org_docs_%');
});

class Clock {
  at = new Date('2026-12-09T09:00:00Z');
  readonly now = (): Date => new Date(this.at.getTime());
}

interface Sent {
  name: string;
  data: { orgId: string; documentId: string };
  key: string | undefined;
  inTx: boolean;
}

let clock: Clock;
let uploads: FakeUploadService;
let events: FakeEventSink;
let extractor: FakeDocumentExtractor;
let embedder: FakeEmbedder;
let r2: FakeBlobStore;
let s3: FakeBlobStore;
let sent: Sent[];
let services: Services;

beforeEach(() => {
  clock = new Clock();
  uploads = new FakeUploadService({ now: clock.now });
  events = new ModuleEventSink();
  extractor = new FakeDocumentExtractor();
  embedder = new FakeEmbedder({ id: 'openai' });
  r2 = new FakeBlobStore({ id: 'r2' });
  s3 = new FakeBlobStore({ id: 's3' });
  sent = [];
  const lookup = new FakeAdapterLookup({
    bindings: [
      fakeBinding('storage', ['r2', 's3']),
      fakeBinding('document.extraction', ['local']),
      fakeBinding('embeddings', ['openai']),
    ],
    adapters: {
      storage: { r2: () => r2, s3: () => s3 },
      'document.extraction': { local: () => extractor },
      embeddings: { openai: () => embedder },
    },
  });
  const send: JobSender = inModuleSend(async (definition, data, options) => {
    sent.push({
      name: definition.name,
      data: data as Sent['data'],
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
    logger,
    domains: {
      uploads,
      events,
      limits: new FakeBillingLimits({ now: clock.now }),
      failover: new FakeFailover({ lookup, now: clock.now }),
    },
  };
});

// The API ------------------------------------------------------------------------------------------

function caller(permissions: VoicePermission[], orgId: OrgId): KitCaller {
  const now = clock.now();
  return {
    userId: 'usr_1',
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

async function call(method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
  keys += 1;
  const { app } = createApiApp({ verifier, routers: [routes], logger, now: clock.now, services });
  const res = await app.request(
    new Request(`http://voice.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'POST' ? { 'idempotency-key': `docs-key-${keys}` } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'manual',
    }),
  );
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text === '' ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
  return { status: res.status, body: json as any, text, headers: res.headers };
}

// Helpers ------------------------------------------------------------------------------------------

/** A knowledge_document upload `/complete` has checked, with its original in `store`. */
async function upload(
  orgId: OrgId,
  bytes: Uint8Array,
  type: 'pdf' | 'docx' | 'txt' | 'md' = 'pdf',
  store = r2,
): Promise<string> {
  const record = uploads.seedUpload(orgId, {
    kind: 'knowledge_document',
    fileName: `Price list.${type}`,
    status: 'ready',
    checkedType: type,
    size: bytes.byteLength,
  });
  await seedUpload(database.db, orgId, record.id);
  await store.put(uploadFinalKey(orgId, record.id), new Blob([bytes]).stream(), { contentType: 'application/pdf' });
  return record.id;
}

async function create(uploadId: string, token = 'admin'): Promise<string> {
  const created = await call('POST', '/v1/knowledge/documents', token, { upload_id: uploadId });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

function job<S extends z.ZodType>(definition: JobDefinition<S>, data: z.output<S>, attempt = 1) {
  return definition.run({
    id: 'job_1',
    name: definition.name,
    data,
    orgId: (data as { orgId: string }).orgId,
    attempt,
    signal: new AbortController().signal,
    logger,
    db: database.db,
    send: services.jobs.send,
    services,
  });
}

async function process(documentId: string, orgId = ORG_A, attempt = 1): Promise<void> {
  await job(processDocumentJob, { orgId, documentId }, attempt);
}

function docEvents(documentId: string): EventEnvelope[] {
  return events.emitted.filter((event) => (event.data as { document_id?: string }).document_id === documentId);
}

function trail(documentId: string): string[] {
  return docEvents(documentId).map((event) => {
    const data = event.data as { status: string; stage: string | null };
    return `${event.type.replace('knowledge_document.', '')}:${data.status}${data.stage === null ? '' : `/${data.stage}`}`;
  });
}

async function chunksOf(orgId: OrgId, documentId: string) {
  return withKnowledge(database.db, orgId, (tx) =>
    kdb(tx)
      .selectFrom('knowledge.chunks')
      .select(['id', 'seq', 'text', 'page', 'source', 'language', 'token_count'])
      .where('doc_id', '=', documentId)
      .orderBy('seq')
      .execute(),
  );
}

const PRICE_LIST = encodeFakeDocument([
  'Haircut: $35\nBeard trim: $20\nWe are open Monday to Friday.',
  'Coupe de cheveux: 35 $\nNous sommes ouverts du lundi au vendredi.',
]);

// Tests ----------------------------------------------------------------------------------------------

describe('creating a document', () => {
  it('attaches the upload, queues its first pass in the same transaction and sends created', async () => {
    const uploadId = await upload(ORG_A, PRICE_LIST);
    const created = await call('POST', '/v1/knowledge/documents', 'admin', { upload_id: uploadId });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      upload_id: uploadId,
      title: 'Price list.pdf',
      type: 'pdf',
      status: 'queued',
      stage: null,
      progress: null,
      error: null,
      warnings: [],
      counts: { pages: null, ocr_pages: null, chunks: null },
    });
    expect(created.body.id).toMatch(/^doc_/);
    expect(sent).toEqual([
      {
        name: 'knowledge.process',
        data: { orgId: ORG_A, documentId: created.body.id },
        key: created.body.id,
        inTx: true,
      },
    ]);
    expect(trail(created.body.id)).toEqual(['created:queued']);
    expect(uploads.uploadsOf(ORG_A).find((u) => u.id === uploadId)?.status).toBe('attached');
    // An upload is attached once: a second document from it is refused.
    const again = await call('POST', '/v1/knowledge/documents', 'admin', { upload_id: uploadId });
    expect(again.status).toBe(409);
  });

  it('refuses a document past what the tier stores, and takes one that fits', async () => {
    const stored = await upload(ORG_A, PRICE_LIST);
    await create(stored);
    const fill = (bytes: number) =>
      asCore(database.db, (trx) =>
        trx
          .updateTable('core.uploads')
          .set({ size_bytes: String(bytes) })
          .where('id', '=', stored)
          .execute(),
      );
    // Free stores 5 MB. The next document is one byte in its row.
    await fill(5_000_000);
    const uploadId = await upload(ORG_A, PRICE_LIST);
    const refused = await call('POST', '/v1/knowledge/documents', 'admin', { upload_id: uploadId });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ code: 'plan_required', limit: 'knowledge_mb', plan: { key: 'starter' } });
    expect((await call('GET', '/v1/knowledge/documents', 'admin')).body.items).toHaveLength(1);
    // The fake upload service keeps the refused one attached, which the transaction undoes in the real one.
    await fill(4_999_998);
    await create(await upload(ORG_A, PRICE_LIST));
  });

  it('takes a title, refuses a greeting upload and an unknown one, and needs voice.knowledge.manage', async () => {
    const uploadId = await upload(ORG_A, PRICE_LIST);
    const titled = await call('POST', '/v1/knowledge/documents', 'admin', { upload_id: uploadId, title: 'Prices' });
    expect(titled.body.title).toBe('Prices');
    const greeting = uploads.seedUpload(ORG_A, {
      kind: 'greeting',
      fileName: 'hello.wav',
      status: 'ready',
      checkedType: 'wav',
      size: 10,
    });
    await seedUpload(database.db, ORG_A, greeting.id);
    expect((await call('POST', '/v1/knowledge/documents', 'admin', { upload_id: greeting.id })).status).toBe(422);
    expect((await call('POST', '/v1/knowledge/documents', 'admin', { upload_id: 'upl_unknown' })).status).toBe(404);
    expect((await call('GET', '/v1/knowledge/documents', 'agents')).status).toBe(403);
  });
});

describe('processing a document', () => {
  it('extracts, chunks, embeds and makes it ready, with an event for every stage', async () => {
    const id = await create(await upload(ORG_A, PRICE_LIST));
    await process(id);
    expect(trail(id)).toEqual([
      'created:queued',
      'progress:processing/extracting',
      'progress:processing/chunking',
      'progress:processing/embedding',
      'progress:processing/indexing',
      'ready:ready',
    ]);
    const doc = await call('GET', `/v1/knowledge/documents/${id}`, 'admin');
    expect(doc.body).toMatchObject({
      status: 'ready',
      stage: null,
      progress: null,
      error: null,
      counts: { pages: 2, ocr_pages: 0, chunks: 2 },
    });
    const chunks = await chunksOf(ORG_A, id);
    expect(chunks.map((chunk) => [chunk.page, chunk.language, chunk.source])).toEqual([
      [1, 'en', 'text_layer'],
      [2, 'fr', 'text_layer'],
    ]);
    expect(chunks[0]?.text).toBe('Haircut: $35\nBeard trim: $20\nWe are open Monday to Friday.');
    // Generation 1 holds every chunk with its vector, by the embedder that made it.
    const vectors = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .selectFrom('knowledge.vectors')
        .select(['generation', 'fingerprint', 'embedding'])
        .where(
          'chunk_id',
          'in',
          chunks.map((chunk) => chunk.id),
        )
        .execute(),
    );
    expect(vectors.map((v) => [v.generation, v.fingerprint, v.embedding !== null])).toEqual([
      [1, embedder.fingerprint, true],
      [1, embedder.fingerprint, true],
    ]);
    expect(embedder.calls.map((c) => c.inputType)).toEqual(['document']);
    // The extracted text is saved with the document's files and served as plain text.
    const text = await call('GET', `/v1/knowledge/documents/${id}/text`, 'admin');
    expect(text.status).toBe(200);
    expect(text.headers.get('content-type')).toContain('text/plain');
    expect(text.text).toContain('Beard trim: $20');
    expect(text.text).toContain('Coupe de cheveux');
    expect(r2.keys().filter((key) => key.endsWith('/extracted.json'))).toHaveLength(1);
    // The original redirects to a short-lived signed URL.
    const file = await call('GET', `/v1/knowledge/documents/${id}/file`, 'admin');
    expect(file.status).toBe(302);
    expect(file.headers.get('location')).toBeTruthy();
  });

  it('says each change of state but progress in the module outbox (knowledge.doc.updated.v1), versions rising', async () => {
    const uploadId = await upload(ORG_A, PRICE_LIST);
    const id = await create(uploadId);
    await process(id);
    const events = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .selectFrom('knowledge.outbox')
        .select(['aggregate_type', 'aggregate_version', 'payload'])
        .where('type', '=', 'knowledge.doc.updated.v1')
        .where('aggregate_id', '=', id)
        .orderBy('aggregate_version')
        .execute(),
    );
    const payloads = events.map((event) => event.payload as Record<string, unknown>);
    expect(payloads.map((payload) => payload.status)).toEqual(['queued', 'ready']);
    expect(payloads[1]).toMatchObject({ document_id: id, upload_id: uploadId, type: 'pdf', purged: false });
    expect(events.every((event) => event.aggregate_type === 'doc')).toBe(true);
    const versions = events.map((event) => Number(event.aggregate_version));
    expect(versions[1]).toBeGreaterThan(versions[0] ?? 0);
  });

  it('serves the original from whichever store holds it', async () => {
    const uploadId = await upload(ORG_A, PRICE_LIST, 'pdf', s3);
    const id = await create(uploadId);
    await process(id);
    expect((await call('GET', `/v1/knowledge/documents/${id}`, 'admin')).body.status).toBe('ready');
    const signed = await s3.signGet(uploadFinalKey(ORG_A, uploadId), UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS);
    const file = await call('GET', `/v1/knowledge/documents/${id}/file`, 'admin');
    expect([file.status, file.headers.get('location'), file.headers.get('cache-control')]).toEqual([
      302,
      signed,
      'no-store',
    ]);
    // Asked for JSON, it answers the URL and its expiry instead (10.4 "Files").
    const json = await call('GET', `/v1/knowledge/documents/${id}/file`, 'admin', undefined, {
      accept: 'application/json',
    });
    const expiresAt = new Date(
      (Math.floor(clock.now().getTime() / 1000) + UPLOAD_LIMITS.SIGNED_GET_TTL_SECONDS) * 1000,
    ).toISOString();
    expect([json.status, json.headers.get('cache-control'), json.body]).toEqual([
      200,
      'no-store',
      { url: signed, expires_at: expiresAt },
    ]);
  });

  it('sends scanned pages to the OCR queue, then reads them and makes the document ready', async () => {
    const bytes = encodeFakeDocument([
      'Our address is 12 Main Street.',
      { ocrText: 'Parking is free after 6 pm.', confidence: 95 },
      { ocrText: 'Gift cards are sold at the desk.', confidence: 40 },
    ]);
    const id = await create(await upload(ORG_A, bytes));
    await process(id);
    const ocr = sent.find((s) => s.name === 'knowledge.ocr');
    expect(ocr).toEqual({ name: 'knowledge.ocr', data: { orgId: ORG_A, documentId: id }, key: id, inTx: true });
    const waiting = await call('GET', `/v1/knowledge/documents/${id}`, 'admin');
    expect(waiting.body).toMatchObject({
      status: 'processing',
      stage: 'extracting',
      progress: 0,
      counts: { pages: 3, ocr_pages: 2, chunks: null },
    });
    await job(ocrDocumentJob, { orgId: ORG_A, documentId: id });
    const ready = await call('GET', `/v1/knowledge/documents/${id}`, 'admin');
    expect(ready.body.status).toBe('ready');
    expect(ready.body.counts).toEqual({ pages: 3, ocr_pages: 2, chunks: 3 });
    expect(ready.body.warnings).toEqual(['page 3: low OCR confidence (40)']);
    expect(extractor.calls.map((c) => [c.method, c.pages])).toEqual([
      ['extract', []],
      ['ocr', [2]],
      ['ocr', [3]],
    ]);
    const chunks = await chunksOf(ORG_A, id);
    expect(chunks.map((chunk) => chunk.source)).toEqual(['text_layer', 'ocr', 'ocr']);
    expect(trail(id).at(-1)).toBe('ready:ready');
  });

  it('fails a file the parser refuses with its final code, and refuses to reprocess it', async () => {
    const id = await create(await upload(ORG_A, encodeFakeDocument(['secret'], { encrypted: true })));
    await process(id);
    const doc = await call('GET', `/v1/knowledge/documents/${id}`, 'admin');
    expect(doc.body).toMatchObject({
      status: 'failed',
      stage: null,
      error: { code: 'encrypted_file', retryable: false, stage: 'extracting' },
    });
    expect(trail(id).at(-1)).toBe('failed:failed');
    expect((await call('POST', `/v1/knowledge/documents/${id}/reprocess`, 'admin')).status).toBe(409);
  });

  it('counts the parser killed on a document, and fails it for good at the second kill', async () => {
    const id = await create(await upload(ORG_A, PRICE_LIST));
    extractor.killNext('timer', { times: 2 });
    await process(id);
    const doc = await call('GET', `/v1/knowledge/documents/${id}`, 'admin');
    expect(doc.body.error).toMatchObject({ code: 'parse_limit_exceeded', retryable: false });
    expect(extractor.calls).toHaveLength(2);
    // Never tried again, even by a job that runs once more.
    await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx).updateTable('knowledge.docs').set({ status: 'queued' }).where('id', '=', id).execute(),
    );
    await process(id);
    expect(extractor.calls).toHaveLength(2);
    expect((await call('GET', `/v1/knowledge/documents/${id}`, 'admin')).body.status).toBe('failed');
  });

  it('tries the parser again after one kill, and the document becomes ready', async () => {
    const id = await create(await upload(ORG_A, PRICE_LIST));
    extractor.killNext('watchdog');
    await process(id);
    expect((await call('GET', `/v1/knowledge/documents/${id}`, 'admin')).body.status).toBe('ready');
    expect(extractor.calls).toHaveLength(2);
  });

  it('keeps a retryable failure inside processing, fails it on the last attempt, and reprocesses it', async () => {
    const id = await create(await upload(ORG_A, PRICE_LIST));
    extractor.failNext('internal_error');
    await expect(process(id, ORG_A, 1)).rejects.toThrow();
    const retrying = await call('GET', `/v1/knowledge/documents/${id}`, 'admin');
    expect(retrying.body).toMatchObject({
      status: 'processing',
      error: { code: 'internal_error', retryable: true, stage: 'extracting' },
    });
    // The last attempt fails the document; reprocess queues it again.
    extractor.failNext('internal_error');
    await process(id, ORG_A, processDocumentJob.retry.limit + 1);
    const failed = await call('GET', `/v1/knowledge/documents/${id}`, 'admin');
    expect(failed.body.status).toBe('failed');
    expect(failed.body.error).toMatchObject({ code: 'internal_error', retryable: true });
    // The message promises another try only while there is one.
    expect(retrying.body.error.message).toContain('It will be tried again');
    expect(failed.body.error.message).not.toContain('It will be tried again');
    const reprocess = await call('POST', `/v1/knowledge/documents/${id}/reprocess`, 'admin');
    expect(reprocess.status).toBe(202);
    expect(reprocess.body).toMatchObject({ status: 'queued', error: null });
    expect(trail(id).at(-1)).toBe('updated:queued');
    expect(sent.filter((s) => s.name === 'knowledge.process' && s.inTx)).toHaveLength(2);
    await process(id);
    expect((await call('GET', `/v1/knowledge/documents/${id}`, 'admin')).body.status).toBe('ready');
    const last = docEvents(id).at(-1)?.data as { attempts: number };
    expect(last.attempts).toBe(3);
  });

  it('makes the document ready by keyword when the embedder fails, warns, and queues the vectors (Q43)', async () => {
    const id = await create(await upload(ORG_A, PRICE_LIST));
    sent = [];
    embedder.failNext('auth');
    await process(id);
    const doc = await call('GET', `/v1/knowledge/documents/${id}`, 'admin');
    expect(doc.body).toMatchObject({
      status: 'ready',
      error: null,
      warnings: [KEYWORD_ONLY_WARNING],
      counts: { pages: 2, ocr_pages: 0, chunks: 2 },
    });
    expect(trail(id).at(-1)).toBe('ready:ready');
    const vectors = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx).selectFrom('knowledge.vectors').select(['generation', 'fingerprint', 'embedding']).execute(),
    );
    expect(vectors).toEqual([
      { generation: 1, fingerprint: embedder.fingerprint, embedding: null },
      { generation: 1, fingerprint: embedder.fingerprint, embedding: null },
    ]);
    expect(sent).toEqual([{ name: 'knowledge.reembed_org', data: { orgId: ORG_A }, key: ORG_A, inTx: true }]);
    // The embedder answers again: the re-embed adds the vectors, and the warning goes.
    expect(await reembedOrg(services, ORG_A)).toMatchObject({ outcome: 'complete', embedded: 2 });
    const mended = await call('GET', `/v1/knowledge/documents/${id}`, 'admin');
    expect(mended.body).toMatchObject({ status: 'ready', warnings: [] });
    expect(trail(id).at(-1)).toBe('updated:ready');
  });

  it('stops when the document is deleted while it waits, and saves no chunk', async () => {
    const id = await create(await upload(ORG_A, PRICE_LIST));
    await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx).updateTable('knowledge.docs').set({ status: 'deleting' }).where('id', '=', id).execute(),
    );
    await process(id);
    expect(await chunksOf(ORG_A, id)).toEqual([]);
    expect(extractor.calls).toHaveLength(0);
    expect(trail(id)).toEqual(['created:queued']);
    expect((await call('GET', `/v1/knowledge/documents/${id}/text`, 'admin')).status).toBe(404);
  });

  it('sends at most one progress event every 3 seconds while embedding, and one for every stage', async () => {
    const lines = Array.from({ length: 500 }, (_, i) => `Service number ${i} costs ${i} dollars and takes an hour.`);
    const id = await create(await upload(ORG_A, new TextEncoder().encode(lines.join('\n\n')), 'txt'));
    await process(id);
    // The clock stands still, so embedding's percentages send nothing past the stage change.
    expect(trail(id)).toEqual([
      'created:queued',
      'progress:processing/extracting',
      'progress:processing/chunking',
      'progress:processing/embedding',
      'progress:processing/indexing',
      'ready:ready',
    ]);
    const chunks = await chunksOf(ORG_A, id);
    expect(chunks.length).toBeGreaterThan(64);
    expect(chunks.every((chunk) => chunk.token_count <= CHUNK_MAX_TOKENS)).toBe(true);
    expect(embedder.calls.length).toBe(Math.ceil(chunks.length / 64));
  });

  it('saves its chunks in both generations during a re-embed, by keyword in the old one, and queues the fill', async () => {
    // A re-embed is under way: generation 1 holds an older model's vectors, generation 2 this embedder's.
    await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .insertInto('knowledge.index_state')
        .values([
          { org_id: ORG_A, adapter: 'postgres', generation: 1, fingerprint: 'older:model:1024', status: 'active' },
          { org_id: ORG_A, adapter: 'postgres', generation: 2, fingerprint: embedder.fingerprint, status: 'building' },
        ])
        .execute(),
    );
    const id = await create(await upload(ORG_A, PRICE_LIST));
    sent = [];
    await process(id);
    expect(trail(id).at(-1)).toBe('ready:ready');
    const chunks = await chunksOf(ORG_A, id);
    const vectors = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .selectFrom('knowledge.vectors')
        .select(['generation', 'fingerprint', 'embedding'])
        .where(
          'chunk_id',
          'in',
          chunks.map((chunk) => chunk.id),
        )
        .orderBy('generation')
        .execute(),
    );
    expect(vectors.map((v) => [v.generation, v.fingerprint, v.embedding !== null])).toEqual([
      [1, 'older:model:1024', false],
      [1, 'older:model:1024', false],
      [2, embedder.fingerprint, true],
      [2, embedder.fingerprint, true],
    ]);
    expect(sent).toEqual([{ name: 'knowledge.reembed_org', data: { orgId: ORG_A }, key: ORG_A, inTx: true }]);
  });
});

describe('listing documents', () => {
  it('pages newest first, filters by status and counts every status', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push(await create(await upload(ORG_A, PRICE_LIST)));
    await process(ids[0] as string);
    const first = await call('GET', '/v1/knowledge/documents?limit=2', 'admin');
    expect(first.body.items.map((d: { id: string }) => d.id)).toEqual([ids[2], ids[1]]);
    expect(first.body.counts).toEqual({ queued: 2, processing: 0, ready: 1, failed: 0, deleting: 0 });
    const second = await call('GET', `/v1/knowledge/documents?limit=2&cursor=${first.body.next_cursor}`, 'admin');
    expect(second.body.items.map((d: { id: string }) => d.id)).toEqual([ids[0]]);
    expect(second.body.next_cursor).toBeNull();
    const ready = await call('GET', '/v1/knowledge/documents?status=ready', 'admin');
    expect(ready.body.items.map((d: { id: string }) => d.id)).toEqual([ids[0]]);
    expect(ready.body.counts.queued).toBe(2);
  });

  it("keeps one organization's documents, text and files from another", async () => {
    const id = await create(await upload(ORG_A, PRICE_LIST));
    await process(id);
    expect((await call('GET', `/v1/knowledge/documents/${id}`, 'other')).status).toBe(404);
    expect((await call('GET', `/v1/knowledge/documents/${id}/text`, 'other')).status).toBe(404);
    expect((await call('GET', `/v1/knowledge/documents/${id}/file`, 'other')).status).toBe(404);
    expect((await call('POST', `/v1/knowledge/documents/${id}/reprocess`, 'other')).status).toBe(404);
    const listed = await call('GET', '/v1/knowledge/documents', 'other');
    expect(listed.body.items).toEqual([]);
    expect(listed.body.counts.ready).toBe(0);
    expect(await chunksOf(ORG_B, id)).toEqual([]);
    // Nor can another organization attach the first one's upload.
    const uploadId = await upload(ORG_A, PRICE_LIST);
    expect((await call('POST', '/v1/knowledge/documents', 'other', { upload_id: uploadId })).status).toBe(404);
  });
});

describe('chunking', () => {
  it('keeps lines whole within the cap, never crosses a page, and tells French from English', () => {
    const long = Array.from({ length: 300 }, (_, i) => `word${i}`).join(' ');
    const chunks = chunkPages([
      { n: 1, text: `Intro line\n\n${long}`, source: 'text' },
      { n: 2, text: '​Bonjour, nous sommes ouverts le samedi.', source: 'ocr', confidence: 80 },
      { n: 3, text: '   ', source: 'text' },
    ]);
    expect(chunks.every((chunk) => chunk.tokens <= CHUNK_MAX_TOKENS)).toBe(true);
    expect(chunks.map((chunk) => chunk.seq)).toEqual(chunks.map((_, i) => i));
    expect(chunks.at(-1)).toMatchObject({
      page: 2,
      text: 'Bonjour, nous sommes ouverts le samedi.',
      source: 'ocr',
      ocrConfidence: 80,
      language: 'fr',
    });
    expect(
      chunks
        .filter((chunk) => chunk.page === 1)
        .map((c) => c.text)
        .join(' '),
    ).toBe(`Intro line ${long}`);
    expect(chunkLanguage('We are open on Saturday.')).toBe('en');
    expect(chunkLanguage('12345')).toBe('en');
    expect(chunkPages([{ n: 1, text: 'x'.repeat(2_000), source: 'text' }]).map((c) => c.tokens)).toEqual([
      100, 100, 100, 100, 100,
    ]);
  });
});

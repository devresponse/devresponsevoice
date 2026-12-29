// The chunks of FAQs and services (design 7.6; QUESTIONS.md Q7, Q21) on the test database: written
// in the transaction that writes the fact, searchable by keyword from that commit, given their vector
// by `knowledge.embed_fact`, replaced on every change and gone with the fact.

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import type { KitCaller, VoicePermission } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeEmbedder, FakeFailover, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import { FakeNotifications } from '@devresponse/voice-db';
import { inModuleSend, useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobDefinition } from '@devresponse/voice-jobs';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import type { z } from 'zod';
import { applyServiceEvent } from '../src/consumers.ts';
import { kdb, withKnowledge, withKnowledgePlatform } from '../src/db.ts';
import { serviceChunkText } from '../src/fact-chunks.ts';
import { embedFactJob } from '../src/jobs.ts';
import { routes } from '../src/routes.ts';
import { eventOf } from './support.ts';

const database = useTestDatabase();
const ORG_A = 'org_chunks_a';
const ORG_B = 'org_chunks_b';
const NOW = new Date('2026-12-09T10:00:00Z');
const logger = createLogger({ write: () => {} });

beforeAll(async () => {
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
});

afterEach(async () => {
  await withKnowledgePlatform(database.db, async (tx) => {
    const db = kdb(tx);
    await db.deleteFrom('knowledge.facts').execute();
    await db.deleteFrom('knowledge.index_state').execute();
  });
});

interface Sent {
  name: string;
  data: { orgId: string; factId: string };
  key: string | undefined;
  inTx: boolean;
}

let sent: Sent[];
let embedder: FakeEmbedder;
let services: Services;

beforeEach(() => {
  sent = [];
  embedder = new FakeEmbedder({ id: 'openai' });
  const lookup = new FakeAdapterLookup({
    bindings: [fakeBinding('embeddings', ['openai'])],
    adapters: { embeddings: { openai: () => embedder } },
  });
  services = {
    db: database.db,
    notifications: new FakeNotifications(),
    adapters: lookup,
    jobs: {
      send: inModuleSend(async (definition, data, options) => {
        sent.push({
          name: definition.name,
          data: data as Sent['data'],
          key: options?.singletonKey,
          inTx: options?.tx !== undefined,
        });
        return `job_${sent.length}`;
      }),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now: () => NOW,
    logger,
    domains: { failover: new FakeFailover({ lookup, now: () => NOW }) },
  };
});

function caller(orgId: string): KitCaller {
  const permissions: VoicePermission[] = ['voice.agents.manage'];
  return {
    userId: 'usr_1',
    orgId,
    permissions,
    source: { kind: 'session', id: 'ses_1' },
    tokenId: 'tok_1',
    issuedAt: new Date(NOW.getTime() - 60_000),
    expiresAt: new Date(NOW.getTime() + 600_000),
  };
}

const verifier: KitTokenVerifier = {
  verify: async (token) => caller(token === 'b' ? ORG_B : ORG_A),
};

let keys = 0;
async function call(method: string, path: string, body?: unknown, token = 'a') {
  keys += 1;
  const { app } = createApiApp({ verifier, routers: [routes], logger, now: () => NOW, services });
  const res = await app.request(
    new Request(`http://voice.test${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(method === 'POST' ? { 'idempotency-key': `chunks-key-${keys}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: tests read the JSON answers field by field
  const json: any = text === '' ? null : JSON.parse(text);
  return { status: res.status, body: json };
}

async function runJob<S extends z.ZodType>(definition: JobDefinition<S>, data: z.infer<S>): Promise<void> {
  await definition.run({
    id: 'job_1',
    name: definition.name,
    data,
    orgId: (data as { orgId: string }).orgId,
    attempt: 1,
    signal: new AbortController().signal,
    logger,
    db: database.db,
    send: services.jobs.send,
    services,
  });
}

interface ChunkRow {
  id: string;
  kind: string;
  text: string;
  language: string;
  source: string;
  vectors: Array<{ generation: number; fingerprint: string; embedded: boolean }>;
}

/** The fact's chunks, with each one's place in every generation. */
async function chunksOf(factId: string, orgId = ORG_A): Promise<ChunkRow[]> {
  return withKnowledge(database.db, orgId, async (tx) => {
    const db = kdb(tx);
    const chunks = await db
      .selectFrom('knowledge.chunks')
      .select(['id', 'kind', 'text', 'language', 'source'])
      .where('fact_id', '=', factId)
      .orderBy('seq')
      .execute();
    const rows: ChunkRow[] = [];
    for (const chunk of chunks) {
      const vectors = await db
        .selectFrom('knowledge.vectors')
        .select(['generation', 'fingerprint', 'embedding'])
        .where('chunk_id', '=', chunk.id)
        .orderBy('generation')
        .execute();
      rows.push({
        ...chunk,
        vectors: vectors.map((v) => ({
          generation: v.generation,
          fingerprint: v.fingerprint,
          embedded: v.embedding !== null,
        })),
      });
    }
    return rows;
  });
}

describe('FAQ and service chunks', () => {
  it('a new FAQ is one chunk, its question then its answer, and its vector is queued in the same transaction', async () => {
    const created = await call('POST', '/v1/faqs', {
      question: 'Is there parking?',
      answer: 'Yes, behind the building.',
    });
    expect(created.status).toBe(201);
    const id: string = created.body.id;
    const chunks = await chunksOf(id);
    expect(chunks[0]?.id.startsWith('chk_')).toBe(true);
    expect(chunks.map(({ id: _id, ...chunk }) => chunk)).toEqual([
      {
        kind: 'faq',
        text: 'Is there parking?\nYes, behind the building.',
        language: 'en',
        source: 'fact',
        vectors: [],
      },
    ]);
    expect(sent).toEqual([{ name: 'knowledge.embed_fact', data: { orgId: ORG_A, factId: id }, key: id, inTx: true }]);

    // The organization's first chunk starts its generation 1, with the embedder's vectors.
    await runJob(embedFactJob, { orgId: ORG_A, factId: id });
    const fingerprint = embedder.fingerprint;
    expect((await chunksOf(id))[0]?.vectors).toEqual([{ generation: 1, fingerprint, embedded: true }]);
    expect(embedder.calls).toEqual([
      { texts: ['Is there parking?\nYes, behind the building.'], inputType: 'document' },
    ]);
    const state = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx).selectFrom('knowledge.index_state').select(['adapter', 'generation', 'status']).execute(),
    );
    expect(state).toEqual([{ adapter: 'postgres', generation: 1, status: 'active' }]);
  });

  it('a change replaces the chunk at once, searchable by keyword until its vector follows; a delete takes it', async () => {
    const created = await call('POST', '/v1/faqs', { question: 'Is there parking?', answer: 'Yes.' });
    const id: string = created.body.id;
    await runJob(embedFactJob, { orgId: ORG_A, factId: id });
    const [before] = await chunksOf(id);

    const patched = await call('PATCH', `/v1/faqs/${id}`, { answer: 'Only on weekdays.' });
    expect(patched.status).toBe(200);
    const [after] = await chunksOf(id);
    expect(after?.id).not.toBe(before?.id);
    expect(after?.text).toBe('Is there parking?\nOnly on weekdays.');
    expect(after?.vectors).toEqual([{ generation: 1, fingerprint: embedder.fingerprint, embedded: false }]);
    expect(sent.map((job) => job.key)).toEqual([id, id]);
    await runJob(embedFactJob, { orgId: ORG_A, factId: id });
    expect((await chunksOf(id))[0]?.vectors).toEqual([
      { generation: 1, fingerprint: embedder.fingerprint, embedded: true },
    ]);

    expect((await call('DELETE', `/v1/faqs/${id}`)).status).toBe(204);
    expect(await chunksOf(id)).toEqual([]);
    // A job still waiting for the deleted FAQ finds nothing to do.
    await runJob(embedFactJob, { orgId: ORG_A, factId: id });
    expect(embedder.calls).toHaveLength(2);
  });

  it('a service copied from appointments.service.created.v1 is one chunk of its name, description, duration and price', async () => {
    const service = {
      id: 'svc_haircut',
      name: 'Haircut',
      description: 'A wash, cut and style',
      duration_minutes: 45,
      price: { amount_minor: 4000, currency: 'CAD' },
      price_note: null,
      booking: 'book',
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
    };
    const applied = await withKnowledge(database.db, ORG_A, (tx) =>
      applyServiceEvent(
        tx,
        eventOf(ORG_A, 'appointments.service.created.v1', service.id, { service_id: service.id, service }),
        { now: () => NOW, send: services.jobs.send },
      ),
    );
    expect(applied).toBe('written');
    expect((await chunksOf(service.id)).map((chunk) => [chunk.kind, chunk.text])).toEqual([
      ['service', 'Haircut. A wash, cut and style. 45 minutes. Price: 40.00 CAD.'],
    ]);
    expect(sent).toEqual([
      { name: 'knowledge.embed_fact', data: { orgId: ORG_A, factId: service.id }, key: service.id, inTx: true },
    ]);
  });

  it('closures have no chunk: getOrgHours gives them', async () => {
    const created = await call('POST', '/v1/closures', { starts_on: '2026-12-24', ends_on: '2026-12-26' });
    expect(created.status).toBe(201);
    expect(await chunksOf(created.body.id)).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("during a re-embed the vector goes to the generation of the embedder's model, and the old one keeps the chunk by keyword", async () => {
    await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .insertInto('knowledge.index_state')
        .values([
          { org_id: ORG_A, adapter: 'postgres', generation: 1, fingerprint: 'old-model:1024', status: 'active' },
          { org_id: ORG_A, adapter: 'postgres', generation: 2, fingerprint: embedder.fingerprint, status: 'building' },
          { org_id: ORG_A, adapter: 'postgres', generation: 3, fingerprint: 'older:1024', status: 'retired' },
        ])
        .execute(),
    );
    const created = await call('POST', '/v1/faqs', { question: 'Gift cards?', answer: 'At the front desk.' });
    const id: string = created.body.id;
    expect((await chunksOf(id))[0]?.vectors).toEqual([
      { generation: 1, fingerprint: 'old-model:1024', embedded: false },
      { generation: 2, fingerprint: embedder.fingerprint, embedded: false },
    ]);
    await runJob(embedFactJob, { orgId: ORG_A, factId: id });
    expect((await chunksOf(id))[0]?.vectors).toEqual([
      { generation: 1, fingerprint: 'old-model:1024', embedded: false },
      { generation: 2, fingerprint: embedder.fingerprint, embedded: true },
    ]);
  });

  it('an embedder that fails fails the job, so it retries, and leaves the chunk searchable by keyword', async () => {
    await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .insertInto('knowledge.index_state')
        .values({
          org_id: ORG_A,
          adapter: 'postgres',
          generation: 1,
          fingerprint: embedder.fingerprint,
          status: 'active',
        })
        .execute(),
    );
    const created = await call('POST', '/v1/faqs', { question: 'Gift cards?', answer: 'At the front desk.' });
    embedder.failNext('unavailable');
    await expect(runJob(embedFactJob, { orgId: ORG_A, factId: created.body.id })).rejects.toThrow();
    expect((await chunksOf(created.body.id))[0]?.vectors).toEqual([
      { generation: 1, fingerprint: embedder.fingerprint, embedded: false },
    ]);
  });

  it("one organization never sees another's chunks", async () => {
    const created = await call('POST', '/v1/faqs', { question: 'Is there parking?', answer: 'Yes.' });
    expect(await chunksOf(created.body.id, ORG_B)).toEqual([]);
    expect((await call('PATCH', `/v1/faqs/${created.body.id}`, { answer: 'No.' }, 'b')).status).toBe(404);
    expect((await chunksOf(created.body.id))[0]?.text).toBe('Is there parking?\nYes.');
  });
});

describe('serviceChunkText', () => {
  const base = { name: 'Colour', description: null, durationMinutes: null, price: null, priceNote: null };

  it('says a price note as the price when there is no single price, and after it otherwise', () => {
    expect(serviceChunkText({ ...base, priceNote: 'free', booking: 'request' })).toBe('Colour. Price: free.');
    expect(
      serviceChunkText({
        ...base,
        price: { amountMinor: 30000, currency: 'CAD' },
        priceNote: 'from $300!',
        booking: 'none',
      }),
    ).toBe('Colour. Price: 300.00 CAD. from $300!');
  });

  it("writes an amount with its currency's own decimals", () => {
    expect(serviceChunkText({ ...base, price: { amountMinor: 5000, currency: 'JPY' }, booking: 'book' })).toBe(
      'Colour. Price: 5000 JPY.',
    );
  });
});

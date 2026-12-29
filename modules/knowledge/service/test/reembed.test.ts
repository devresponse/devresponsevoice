// The re-embed after an embeddings switch on the test database (design 7.1 "Embeddings", 7.3, 7.6
// "Generations"; QUESTIONS.md Q33 to Q35): the switch effect queues it; each organization gets
// generation n+1 holding the new embedder's vectors while n answers by keyword only; it flips once every
// chunk has its vector, n is retired and its vectors deleted; a switch back or a second switch retires
// the generation in progress; and the same run mends chunks that lack the active embedder's vector. An
// organization the kit deleted is never re-embedded (Q42).

import type { Services } from '@devresponse/voice-api-kit';
import { type EmbedOptions, type OrgId, VendorError } from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBlobStore,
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
import { writeFactChunk } from '../src/fact-chunks.ts';
import { FactStore } from '../src/facts.ts';
import {
  driftOrgJob,
  embeddingsSwitchEffect,
  embedFactJob,
  REEMBED_AFTER_SWITCH_MS,
  reembedJob,
  reembedOrgJob,
} from '../src/jobs.ts';
import { REEMBED_BATCH, reembedOrg } from '../src/reembed.ts';
import { KnowledgeSearch } from '../src/search.ts';
import { asCore, seedUpload } from './support.ts';

const database = useTestDatabase();
const ORG_A = 'org_reembed_a';
const ORG_B = 'org_reembed_b';
const ORG_EMPTY = 'org_reembed_empty';

beforeAll(async () => {
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
  await database.seedOrg(ORG_EMPTY);
});

afterEach(async () => {
  await withKnowledgePlatform(database.db, async (tx) => {
    const db = kdb(tx);
    await db.deleteFrom('knowledge.chunks').where('org_id', 'like', 'org_reembed_%').execute();
    await db.deleteFrom('knowledge.docs').where('org_id', 'like', 'org_reembed_%').execute();
    await db.deleteFrom('knowledge.index_state').where('org_id', 'like', 'org_reembed_%').execute();
    await db.deleteFrom('knowledge.facts').where('org_id', 'like', 'org_reembed_%').execute();
  });
  await asCore(database.db, (trx) =>
    trx
      .updateTable('core.orgs')
      .set({ kit_status: 'active', kit_status_at: null })
      .where('id', 'like', 'org_reembed_%')
      .execute(),
  );
});

class Clock {
  at = new Date('2026-12-09T10:00:00Z');
  readonly now = (): Date => new Date(this.at.getTime());
  advance(ms: number): void {
    this.at = new Date(this.at.getTime() + ms);
  }
}

/**
 * The contracts' embedder, whose `failAt`-th call fails as the vendor would (503), and which runs
 * `onCall` before each call: a test switches the embeddings from there, mid-run.
 */
class PlannedEmbedder extends FakeEmbedder {
  failAt: number | null = null;
  onCall: ((n: number) => void) | null = null;
  #calls = 0;

  override async embed(texts: string[], options?: EmbedOptions): Promise<number[][]> {
    this.#calls += 1;
    this.onCall?.(this.#calls);
    if (this.#calls === this.failAt) {
      throw new VendorError({ kind: 'unavailable', adapter: this.id, status: 503, message: 'planned failure' });
    }
    return super.embed(texts, options);
  }
}

interface Sent {
  name: string;
  data: Record<string, unknown>;
  key: string | undefined;
  inTx: boolean;
  startAfter: Date | undefined;
}

let clock: Clock;
let openai: PlannedEmbedder;
let cohere: PlannedEmbedder;
let lookup: FakeAdapterLookup;
let postgres: FakeSearchIndex;
let events: FakeEventSink;
let sent: Sent[];
let services: Services;

beforeEach(() => {
  clock = new Clock();
  openai = new PlannedEmbedder({ id: 'openai' });
  cohere = new PlannedEmbedder({ id: 'cohere' });
  postgres = new FakeSearchIndex({ id: 'postgres' });
  const r2 = new FakeBlobStore({ id: 'r2', now: clock.now });
  events = new ModuleEventSink({ now: clock.now });
  sent = [];
  lookup = new FakeAdapterLookup({
    now: clock.now,
    bindings: [
      fakeBinding('embeddings', ['openai', 'cohere']),
      fakeBinding('search.index', ['postgres']),
      fakeBinding('storage', ['r2']),
    ],
    adapters: {
      embeddings: { openai: () => openai, cohere: () => cohere },
      'search.index': { postgres: () => postgres },
      storage: { r2: () => r2 },
    },
  });
  const send: JobSender = inModuleSend(async (definition, data, options) => {
    sent.push({
      name: definition.name,
      data: data as Record<string, unknown>,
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
    logger: createLogger({ write: () => {} }),
    domains: {
      events,
      failover: new FakeFailover({ lookup, now: clock.now }),
      // The drift job reads the live uploads; these tests have none.
      uploads: new FakeUploadService({ now: clock.now }),
    },
  };
});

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

/** The kit's status of the organization, as W1-API's organization sync writes it. */
async function setKitStatus(orgId: OrgId, status: 'active' | 'deleted'): Promise<void> {
  await asCore(database.db, (trx) =>
    trx
      .updateTable('core.orgs')
      .set({ kit_status: status, kit_status_at: clock.now() })
      .where('id', '=', orgId)
      .execute(),
  );
}

/** Switches the embeddings as W1-FAIL would, and waits until lookups read the new binding. */
function switchEmbeddings(to: 'openai' | 'cohere'): void {
  lookup.switchTo('embeddings', to, { by: 'auto', reason: null });
  clock.advance(REEMBED_AFTER_SWITCH_MS);
}

let seeded = 0;

/**
 * Writes `count` chunks of a ready document, in the organization's generation 1 (made if missing) with
 * `embedder`'s vectors, or by keyword only. Answers the chunk IDs, in ID order.
 */
async function seedChunks(
  orgId: OrgId,
  count: number,
  options: { embedder?: FakeEmbedder | null; generation?: number } = {},
): Promise<string[]> {
  const embedder = options.embedder === undefined ? openai : options.embedder;
  const generation = options.generation ?? 1;
  seeded += 1;
  const docId = `doc_reembed_${seeded}`;
  const texts = Array.from({ length: count }, (_, i) => `Parking note ${seeded} number ${i} for visitors.`);
  const vectors = embedder === null ? null : await new FakeEmbedder({ id: embedder.id }).embed(texts);
  await seedUpload(database.db, orgId, `upl_${docId}`);
  return withKnowledge(database.db, orgId, async (tx) => {
    const db = kdb(tx);
    await db
      .insertInto('knowledge.index_state')
      .values({
        org_id: orgId,
        adapter: 'postgres',
        generation,
        fingerprint: (embedder ?? openai).fingerprint,
        status: 'active',
      })
      .onConflict((conflict) => conflict.columns(['org_id', 'adapter', 'generation']).doNothing())
      .execute();
    await db
      .insertInto('knowledge.docs')
      .values({ id: docId, org_id: orgId, upload_id: `upl_${docId}`, type: 'txt', status: 'ready' })
      .execute();
    const ids: string[] = [];
    for (const [seq, text] of texts.entries()) {
      const id = `chk_reembed_${String(seeded).padStart(3, '0')}_${String(seq).padStart(3, '0')}`;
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
      const fingerprint = (
        await db
          .selectFrom('knowledge.index_state')
          .select('fingerprint')
          .where('adapter', '=', 'postgres')
          .where('generation', '=', generation)
          .executeTakeFirstOrThrow()
      ).fingerprint;
      await db
        .insertInto('knowledge.vectors')
        .values({
          org_id: orgId,
          chunk_id: id,
          generation,
          fingerprint,
          embedding: vectors === null ? null : `[${(vectors[seq] as number[]).join(',')}]`,
        })
        .execute();
      ids.push(id);
    }
    return ids;
  });
}

interface GenerationState {
  generation: number;
  fingerprint: string;
  status: string;
  chunk_count: number;
  verified: boolean;
  /** `knowledge.vectors` rows of the generation, and how many hold a vector. */
  rows: number;
  embedded: number;
}

async function generations(orgId: OrgId): Promise<GenerationState[]> {
  return withKnowledge(database.db, orgId, async (tx) => {
    const db = kdb(tx);
    const states = await db
      .selectFrom('knowledge.index_state')
      .select(['generation', 'fingerprint', 'status', 'chunk_count', 'verified_at'])
      .where('adapter', '=', 'postgres')
      .orderBy('generation')
      .execute();
    const found: GenerationState[] = [];
    for (const state of states) {
      const vectors = await db
        .selectFrom('knowledge.vectors')
        .select(['fingerprint', 'embedding'])
        .where('generation', '=', state.generation)
        .execute();
      expect(vectors.every((row) => row.fingerprint === state.fingerprint)).toBe(true);
      found.push({
        generation: state.generation,
        fingerprint: state.fingerprint,
        status: state.status,
        chunk_count: state.chunk_count,
        verified: state.verified_at !== null,
        rows: vectors.length,
        embedded: vectors.filter((row) => row.embedding !== null).length,
      });
    }
    return found;
  });
}

function progress(orgId: OrgId) {
  return events
    .ofType('search_index.progress')
    .filter((event) => event.org_id === orgId)
    .map(({ data }) => ({
      generation: data.generation,
      fingerprint: data.fingerprint,
      status: data.status,
      indexed: data.chunks_indexed,
      total: data.chunks_total,
      verified: data.verified_at !== null,
    }));
}

/** The question's search as the agent asks it, and how the Postgres index was asked. */
async function searchOnce(orgId: OrgId): Promise<{ generation: number; mode: string; fingerprint: string }> {
  const search = new KnowledgeSearch({
    now: clock.now,
    logger: services.logger,
    adapters: services.adapters,
    domains: services.domains,
  });
  await withKnowledge(database.db, orgId, (tx) => search.search(tx, 'parking for visitors'));
  const asked = postgres.searches.at(-1);
  if (asked === undefined) throw new Error('the index was not asked');
  return { generation: asked.space.generation, mode: asked.query.mode, fingerprint: asked.space.fingerprint };
}

describe('the re-embed after an embeddings switch', () => {
  it('queues every organization once the lookups read the switch, and only those with knowledge', async () => {
    await seedChunks(ORG_A, 2);
    await seedChunks(ORG_B, 1);
    const at = clock.now();
    await embeddingsSwitchEffect(services.jobs.send)({ from: 'openai', to: 'cohere', at });
    expect(sent).toEqual([
      {
        name: 'knowledge.reembed',
        data: {},
        key: undefined,
        inTx: false,
        startAfter: new Date(at.getTime() + REEMBED_AFTER_SWITCH_MS),
      },
    ]);
    expect(REEMBED_AFTER_SWITCH_MS).toBe(10_000);
    expect(reembedJob.policy).toBe('stately');
    expect(reembedOrgJob.policy).toBe('stately');

    sent = [];
    await job(reembedJob, {});
    expect(sent.map(({ name, data, key }) => ({ name, data, key }))).toEqual([
      { name: 'knowledge.reembed_org', data: { orgId: ORG_A }, key: ORG_A },
      { name: 'knowledge.reembed_org', data: { orgId: ORG_B }, key: ORG_B },
    ]);
  });

  it('fills generation 2 while generation 1 answers by keyword, then flips and deletes the old vectors', async () => {
    const count = REEMBED_BATCH + 6;
    await seedChunks(ORG_A, count);
    const other = await seedChunks(ORG_B, 3);
    expect(await searchOnce(ORG_A)).toEqual({ generation: 1, mode: 'hybrid', fingerprint: openai.fingerprint });

    switchEmbeddings('cohere');
    // The new embedder fails on its second batch: the first run stops halfway.
    cohere.failAt = 2;
    await expect(job(reembedOrgJob, { orgId: ORG_A })).rejects.toThrow('planned failure');
    expect(await generations(ORG_A)).toEqual([
      {
        generation: 1,
        fingerprint: openai.fingerprint,
        status: 'active',
        chunk_count: 0,
        verified: false,
        rows: count,
        embedded: count,
      },
      {
        generation: 2,
        fingerprint: cohere.fingerprint,
        status: 'building',
        chunk_count: 0,
        verified: false,
        rows: count,
        embedded: REEMBED_BATCH,
      },
    ]);
    // Meanwhile generation 1 answers, by keyword only: its vectors aren't the question's model.
    expect(await searchOnce(ORG_A)).toEqual({ generation: 1, mode: 'keyword', fingerprint: openai.fingerprint });

    // A chunk saved as the generation started, whose transaction didn't see it, joins it on the next run.
    const late = await seedChunks(ORG_A, 1);
    clock.advance(5_000);
    await job(reembedOrgJob, { orgId: ORG_A });

    expect(await generations(ORG_A)).toEqual([
      {
        generation: 1,
        fingerprint: openai.fingerprint,
        status: 'retired',
        chunk_count: count + 1,
        verified: false,
        rows: 0,
        embedded: 0,
      },
      {
        generation: 2,
        fingerprint: cohere.fingerprint,
        status: 'active',
        chunk_count: count + 1,
        verified: true,
        rows: count + 1,
        embedded: count + 1,
      },
    ]);
    const lateVectors = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .selectFrom('knowledge.vectors')
        .select(['generation', 'embedding'])
        .where('chunk_id', '=', late[0] as string)
        .execute(),
    );
    expect(lateVectors.map((row) => [row.generation, row.embedding !== null])).toEqual([[2, true]]);
    expect(await searchOnce(ORG_A)).toEqual({ generation: 2, mode: 'hybrid', fingerprint: cohere.fingerprint });

    expect(progress(ORG_A)).toEqual([
      { generation: 2, fingerprint: cohere.fingerprint, status: 'building', indexed: 0, total: count, verified: false },
      {
        generation: 2,
        fingerprint: cohere.fingerprint,
        status: 'building',
        indexed: count + 1,
        total: count + 1,
        verified: false,
      },
      {
        generation: 1,
        fingerprint: openai.fingerprint,
        status: 'retired',
        indexed: count + 1,
        total: count + 1,
        verified: false,
      },
      {
        generation: 2,
        fingerprint: cohere.fingerprint,
        status: 'active',
        indexed: count + 1,
        total: count + 1,
        verified: true,
      },
    ]);
    // Documents stay ready and silent during the rebuild.
    expect(events.emitted.filter((event) => event.type !== 'search_index.progress')).toEqual([]);

    // The other organization keeps its generation until its own run.
    expect(await generations(ORG_B)).toEqual([
      {
        generation: 1,
        fingerprint: openai.fingerprint,
        status: 'active',
        chunk_count: 0,
        verified: false,
        rows: other.length,
        embedded: other.length,
      },
    ]);
    expect(progress(ORG_B)).toEqual([]);
  });

  it('sends progress at most once every 3 seconds while a generation fills', async () => {
    await seedChunks(ORG_A, 3 * REEMBED_BATCH);
    switchEmbeddings('cohere');
    // Each batch after the first takes 2 seconds: the first progress after the start comes with the
    // third batch, 4 seconds in, not with the first or the second.
    cohere.onCall = (n) => {
      if (n > 1) clock.advance(2_000);
    };
    await job(reembedOrgJob, { orgId: ORG_A });
    expect(progress(ORG_A).map(({ generation, status, indexed }) => ({ generation, status, indexed }))).toEqual([
      { generation: 2, status: 'building', indexed: 0 },
      { generation: 2, status: 'building', indexed: 3 * REEMBED_BATCH },
      { generation: 1, status: 'retired', indexed: 3 * REEMBED_BATCH },
      { generation: 2, status: 'active', indexed: 3 * REEMBED_BATCH },
    ]);
  });

  it('retires the generation in progress when the embeddings switch back, and never reuses its number', async () => {
    await seedChunks(ORG_A, REEMBED_BATCH + 1);
    switchEmbeddings('cohere');
    cohere.failAt = 2;
    await expect(job(reembedOrgJob, { orgId: ORG_A })).rejects.toThrow('planned failure');

    switchEmbeddings('openai');
    await job(reembedOrgJob, { orgId: ORG_A });
    expect((await generations(ORG_A)).map(({ generation, status, rows }) => ({ generation, status, rows }))).toEqual([
      { generation: 1, status: 'active', rows: REEMBED_BATCH + 1 },
      { generation: 2, status: 'retired', rows: 0 },
    ]);
    expect(progress(ORG_A).map(({ generation, status }) => ({ generation, status }))).toEqual([
      { generation: 2, status: 'building' },
      { generation: 2, status: 'retired' },
      // Generation 1 was never verified: this run counted it complete.
      { generation: 1, status: 'active' },
    ]);
    expect(await searchOnce(ORG_A)).toEqual({ generation: 1, mode: 'hybrid', fingerprint: openai.fingerprint });

    switchEmbeddings('cohere');
    cohere.failAt = null;
    await job(reembedOrgJob, { orgId: ORG_A });
    expect((await generations(ORG_A)).map(({ generation, status }) => ({ generation, status }))).toEqual([
      { generation: 1, status: 'retired' },
      { generation: 2, status: 'retired' },
      { generation: 3, status: 'active' },
    ]);
  });

  it('stops as superseded when the embeddings switch again mid-run, leaving the next run its work', async () => {
    await seedChunks(ORG_A, 2 * REEMBED_BATCH);
    switchEmbeddings('cohere');
    // While the first batch is being embedded, the embeddings switch back.
    cohere.onCall = (n) => {
      if (n === 1) switchEmbeddings('openai');
    };
    const result = await reembedOrg(services, ORG_A);
    expect(result).toEqual({ outcome: 'superseded', generation: 2, embedded: REEMBED_BATCH });
    expect(
      (await generations(ORG_A)).map(({ generation, status, embedded }) => ({ generation, status, embedded })),
    ).toEqual([
      { generation: 1, status: 'active', embedded: 2 * REEMBED_BATCH },
      { generation: 2, status: 'building', embedded: REEMBED_BATCH },
    ]);
    // The switch back's own run retires it.
    expect(await reembedOrg(services, ORG_A)).toEqual({ outcome: 'complete', generation: 1, embedded: 0 });
    expect((await generations(ORG_A)).map(({ generation, status }) => ({ generation, status }))).toEqual([
      { generation: 1, status: 'active' },
      { generation: 2, status: 'retired' },
    ]);
  });

  it('keeps a FAQ written during the re-embed in both generations, and its embedding queues the fill', async () => {
    await seedChunks(ORG_A, 2);
    switchEmbeddings('cohere');
    cohere.failAt = 1;
    await expect(job(reembedOrgJob, { orgId: ORG_A })).rejects.toThrow('planned failure');

    const factId = await withKnowledge(database.db, ORG_A, async (tx) => {
      const fact = await new FactStore({ now: clock.now }).create(tx, 'faq', {
        question: 'Is there parking?',
        answer: 'Yes, behind the building.',
      });
      await writeFactChunk(tx, fact, clock.now(), services.jobs.send);
      return fact.id;
    });
    sent = [];
    await job(embedFactJob, { orgId: ORG_A, factId });
    const rows = await withKnowledge(database.db, ORG_A, (tx) =>
      kdb(tx)
        .selectFrom('knowledge.vectors')
        .innerJoin('knowledge.chunks', 'knowledge.chunks.id', 'knowledge.vectors.chunk_id')
        .select(['knowledge.vectors.generation', 'knowledge.vectors.embedding'])
        .where('knowledge.chunks.fact_id', '=', factId)
        .orderBy('knowledge.vectors.generation')
        .execute(),
    );
    // The new model's vector where the generation holds it, by keyword in the one it replaces.
    expect(rows.map((row) => [row.generation, row.embedding !== null])).toEqual([
      [1, false],
      [2, true],
    ]);
    expect(sent.map(({ name, data, key, inTx }) => ({ name, data, key, inTx }))).toEqual([
      { name: 'knowledge.reembed_org', data: { orgId: ORG_A }, key: ORG_A, inTx: true },
    ]);

    await job(reembedOrgJob, { orgId: ORG_A });
    expect(
      (await generations(ORG_A)).map(({ generation, status, embedded }) => ({ generation, status, embedded })),
    ).toEqual([
      { generation: 1, status: 'retired', embedded: 0 },
      { generation: 2, status: 'active', embedded: 3 },
    ]);
  });

  it('mends the active generation when chunks lack its vector, and the drift job finds them', async () => {
    await seedChunks(ORG_A, 2);
    await seedChunks(ORG_A, 1, { embedder: null });
    await seedChunks(ORG_B, 2);

    await job(driftOrgJob, { orgId: ORG_B });
    expect(sent).toEqual([]);
    await job(driftOrgJob, { orgId: ORG_A });
    expect(sent.map(({ name, data, key }) => ({ name, data, key }))).toEqual([
      { name: 'knowledge.reembed_org', data: { orgId: ORG_A }, key: ORG_A },
    ]);

    expect(await reembedOrg(services, ORG_A)).toEqual({ outcome: 'complete', generation: 1, embedded: 1 });
    expect(await generations(ORG_A)).toEqual([
      {
        generation: 1,
        fingerprint: openai.fingerprint,
        status: 'active',
        chunk_count: 3,
        verified: true,
        rows: 3,
        embedded: 3,
      },
    ]);
    expect(progress(ORG_A).map(({ generation, status, indexed }) => ({ generation, status, indexed }))).toEqual([
      { generation: 1, status: 'active', indexed: 3 },
    ]);
    // Complete and verified: another run changes nothing and says nothing.
    expect(await reembedOrg(services, ORG_A)).toEqual({ outcome: 'complete', generation: 1, embedded: 0 });
    expect(progress(ORG_A)).toHaveLength(1);
    sent = [];
    await job(driftOrgJob, { orgId: ORG_A });
    expect(sent).toEqual([]);
  });

  it('leaves out an organization the kit deleted: nothing is embedded for it while it waits for its purge', async () => {
    await seedChunks(ORG_A, 2);
    await seedChunks(ORG_B, 2);
    await setKitStatus(ORG_B, 'deleted');
    switchEmbeddings('cohere');
    await job(reembedJob, {});
    expect(sent.map(({ name, data }) => ({ name, data }))).toEqual([
      { name: 'knowledge.reembed_org', data: { orgId: ORG_A } },
    ]);

    // A run queued before the deletion, or by a write since: it embeds nothing and changes nothing.
    const before = await generations(ORG_B);
    expect(await reembedOrg(services, ORG_B)).toEqual({ outcome: 'org_deleted', generation: null, embedded: 0 });
    expect(await generations(ORG_B)).toEqual(before);
    expect(cohere.calls).toEqual([]);
    expect(progress(ORG_B)).toEqual([]);

    // The drift job doesn't queue its re-embed either, though no chunk holds the active embedder's vector.
    sent = [];
    await job(driftOrgJob, { orgId: ORG_B });
    expect(sent).toEqual([]);

    // Active again, it is re-embedded like any other.
    await setKitStatus(ORG_B, 'active');
    await job(driftOrgJob, { orgId: ORG_B });
    expect(sent.map(({ name, data }) => ({ name, data }))).toEqual([
      { name: 'knowledge.reembed_org', data: { orgId: ORG_B } },
    ]);
    expect(await reembedOrg(services, ORG_B)).toMatchObject({ outcome: 'flipped', generation: 2, embedded: 2 });
  });

  it('does nothing for an organization without knowledge', async () => {
    expect(await reembedOrg(services, ORG_EMPTY)).toEqual({ outcome: 'no_knowledge', generation: null, embedded: 0 });
    expect(await generations(ORG_EMPTY)).toEqual([]);
    expect(events.emitted).toEqual([]);
  });
});

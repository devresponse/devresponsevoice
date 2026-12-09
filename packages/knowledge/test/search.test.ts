// searchKnowledge and warm on the test database (design 7.6 "Search", "Failover", "Cold spaces";
// 10.3), and the whole KnowledgeService contract (knowledgeServiceContract), every optional feature
// included. The indexes are the contracts' FakeSearchIndex, ranked by the test where a test needs an
// order: an external index (`turbopuffer`) is active, with Postgres's stand-in as the fallback. The
// chunks, documents, facts and index states are real rows, read back under row-level security.

import { createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import {
  type CallContext,
  DomainError,
  type IndexHit,
  type IndexQuery,
  type IndexSpace,
  type KitCaller,
  KNOWLEDGE_SEARCH,
  knowledgeTokens,
  type OfferedService,
  type OrgId,
  type OrgOpeningHours,
  SearchKnowledgeOutputSchema,
  type ToolPassage,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeEmbedder,
  FakeFailover,
  FakeSearchIndex,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { type KnowledgeServiceDriver, knowledgeServiceContract } from '@devresponse/voice-contracts/suites';
import { createLogger } from '@devresponse/voice-core';
import { FakeNotifications, orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { chunkLanguage } from '../src/chunking.ts';
import { checkedClosure, checkedService, FactStore, offeredService } from '../src/facts.ts';
import { routes } from '../src/routes.ts';
import { QUERY_EMBEDDING_WAIT_MS } from '../src/search.ts';
import { createKnowledgeService, type PgKnowledgeService } from '../src/service.ts';
import type { KnowledgeDatabase } from '../src/tables.ts';

const database = useTestDatabase();
const ORG_A = 'org_a';
const ORG_B = 'org_b';
const QUESTION = 'Is there parking?';
const logger = createLogger({ write: () => {} });

beforeAll(async () => {
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
});

class Clock {
  at = new Date('2026-12-04T15:00:00Z');
  readonly now = (): Date => new Date(this.at.getTime());
}

/**
 * The contracts' in-memory index, whose answer to a query the test may set: it still records every
 * search and fails or times out as planned (FakeSearchIndex's controls), then answers the ranked chunk
 * IDs, best first, when the test ranked that query in that space.
 */
class RankedIndex extends FakeSearchIndex {
  readonly #ranked = new Map<string, string[]>();
  #hangs = 0;

  /** Test control: `chunkIds` answer `query` in the space, best first. */
  rank(space: IndexSpace, query: string, chunkIds: readonly string[]): void {
    this.#ranked.set(rankKey(space, query), [...chunkIds]);
  }

  /** Test control: the next search never answers at all, as a hung connection wouldn't. */
  hangNextSearch(): void {
    this.#hangs += 1;
  }

  override async search(space: IndexSpace, query: IndexQuery): Promise<IndexHit[]> {
    if (this.#hangs > 0) {
      this.#hangs -= 1;
      return new Promise<IndexHit[]>(() => {});
    }
    const own = await super.search(space, query);
    const ranked = this.#ranked.get(rankKey(space, query.text));
    if (ranked === undefined) return own;
    return ranked.slice(0, query.topK).map((chunkId, i) => ({ chunkId, score: 1 / (i + 1), matchedBy: ['keyword'] }));
  }
}

function rankKey(space: IndexSpace, query: string): string {
  return `${space.orgId}\n${space.generation}\n${query}`;
}

/** An embedder that answers only after `delayMs`, as a slow vendor would. */
class SlowEmbedder extends FakeEmbedder {
  delayMs = 0;

  override async embed(texts: string[], options?: Parameters<FakeEmbedder['embed']>[1]): Promise<number[][]> {
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    return super.embed(texts, options);
  }
}

interface World {
  clock: Clock;
  /** The active search index: an external one. */
  active: RankedIndex;
  /** Postgres's stand-in: the fallback, and the active index when `activeIndex` is `postgres`. */
  postgres: RankedIndex;
  embedder: SlowEmbedder;
  lookup: FakeAdapterLookup;
  failover: FakeFailover;
  service: PgKnowledgeService;
}

function world(options: { activeIndex?: 'turbopuffer' | 'postgres' } = {}): World {
  const clock = new Clock();
  const active = new RankedIndex({ id: 'turbopuffer' });
  const postgres = new RankedIndex({ id: 'postgres' });
  const embedder = new SlowEmbedder({ id: 'openai' });
  const order = options.activeIndex === 'postgres' ? ['postgres', 'turbopuffer'] : ['turbopuffer', 'postgres'];
  const lookup = new FakeAdapterLookup({
    bindings: [fakeBinding('search.index', order), fakeBinding('embeddings', ['openai'])],
    adapters: {
      'search.index': { turbopuffer: () => active, postgres: () => postgres },
      embeddings: { openai: () => embedder },
    },
  });
  const failover = new FakeFailover({ lookup, now: clock.now });
  const service = createKnowledgeService({ now: clock.now, logger, adapters: lookup, domains: { failover } });
  return { clock, active, postgres, embedder, lookup, failover, service };
}

/** Deletes every row the tests write, so each starts with no facts and no knowledge. */
async function clean(): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    const db = platformDb<KnowledgeDatabase>(tx);
    // Children first: chunks take their vectors, and calls their questions.
    await db.deleteFrom('kb_chunks').execute();
    await db.deleteFrom('kb_docs').execute();
    await db.deleteFrom('kb_index_state').execute();
    await db.deleteFrom('org_facts').execute();
    await db.deleteFrom('kb_unanswered_questions').execute();
    await platformDb(tx).deleteFrom('calls').execute();
    await platformDb(tx).deleteFrom('agents').execute();
    await platformDb(tx).updateTable('orgs').set({ timezone: 'America/Toronto' }).execute();
  });
}

let seededChunks = 0;

/**
 * Writes `passages` as the organization's chunks, in generation 1 of both indexes' spaces (with the
 * embedder's vectors), and ranks them for `query` in that order: a `document` passage's document is
 * `ready`; a FAQ or service passage belongs to a FAQ or service of its own. Answers the chunk IDs.
 */
async function seed(w: World, orgId: OrgId, query: string, passages: readonly ToolPassage[]): Promise<string[]> {
  const fingerprint = w.embedder.fingerprint;
  // Another embedder of the same model, so the seeding doesn't count as the service's embedding.
  const vectors = await new FakeEmbedder({ id: 'openai' }).embed(passages.map((passage) => passage.text));
  const ids = await withOrg(database.db, orgId, async (tx) => {
    const db = orgDb<KnowledgeDatabase>(tx);
    for (const adapter of ['postgres', 'turbopuffer']) {
      await db
        .insertInto('kb_index_state')
        .values({ org_id: orgId, adapter, generation: 1, fingerprint, status: 'active' })
        .onConflict((conflict) => conflict.columns(['org_id', 'adapter', 'generation']).doNothing())
        .execute();
    }
    const store = new FactStore({ now: w.clock.now });
    const chunkIds: string[] = [];
    for (const [seq, passage] of passages.entries()) {
      let docId: string | null = null;
      let factId: string | null = null;
      if (passage.kind === 'document') {
        docId = passage.document_id;
        await db
          .insertInto('kb_docs')
          .values({ id: docId as string, org_id: orgId, upload_id: `upl_${docId}`, type: 'txt', status: 'ready' })
          .onConflict((conflict) => conflict.column('id').doNothing())
          .execute();
      } else if (passage.kind === 'faq') {
        factId = (await store.create(tx, 'faq', { question: query, answer: 'Seeded.' })).id;
      } else {
        const service = checkedService({
          name: `Seeded ${seq + 1}`,
          description: null,
          durationMinutes: null,
          price: null,
          priceNote: null,
          booking: 'none',
        });
        factId = (await store.create(tx, 'service', service)).id;
      }
      seededChunks += 1;
      const id = `chunk_seeded_${seededChunks}`;
      await db
        .insertInto('kb_chunks')
        .values({
          id,
          org_id: orgId,
          kind: passage.kind,
          doc_id: docId,
          fact_id: factId,
          seq,
          text: passage.text,
          language: chunkLanguage(passage.text),
          token_count: knowledgeTokens(passage.text),
          source: passage.kind === 'document' ? 'text_layer' : 'fact',
        })
        .execute();
      await db
        .insertInto('kb_vectors')
        .values({
          org_id: orgId,
          chunk_id: id,
          generation: 1,
          fingerprint,
          embedding: `[${(vectors[seq] as number[]).join(',')}]`,
        })
        .execute();
      chunkIds.push(id);
    }
    return chunkIds;
  });
  const space = { orgId, generation: 1, fingerprint };
  for (const index of [w.active, w.postgres]) {
    await index.ensureSpace(space);
    index.rank(space, query, ids);
  }
  return ids;
}

/** Makes the call exist for its organization, with an agent, as call setup would (8 `calls`). */
async function startCall(ctx: CallContext): Promise<void> {
  await withOrg(database.db, ctx.orgId, async (tx) => {
    const db = orgDb(tx);
    await db
      .insertInto('agents')
      .values({ id: `agt_${ctx.orgId}`, org_id: ctx.orgId, name: 'Front desk' })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .execute();
    await db
      .insertInto('calls')
      .values({
        id: ctx.callId,
        org_id: ctx.orgId,
        agent_id: `agt_${ctx.orgId}`,
        direction: 'inbound',
        to_number: '+15145550199',
        engine: 'gpt-live',
        status: 'in_progress',
      })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .execute();
  });
}

async function setHours(clock: Clock, orgId: OrgId, hours: OrgOpeningHours): Promise<void> {
  await withPlatform(database.db, (tx) =>
    platformDb(tx).updateTable('orgs').set({ timezone: hours.timeZone }).where('id', '=', orgId).execute(),
  );
  await withOrg(database.db, orgId, async (tx) => {
    await orgDb<KnowledgeDatabase>(tx).deleteFrom('org_facts').where('kind', 'in', ['hours', 'closure']).execute();
    const store = new FactStore({ now: clock.now });
    await store.putHours(tx, hours.weekly);
    for (const closure of hours.closures) await store.create(tx, 'closure', checkedClosure(closure));
  });
}

async function addServices(
  clock: Clock,
  orgId: OrgId,
  services: Array<Omit<OfferedService, 'id'>>,
): Promise<OfferedService[]> {
  const store = new FactStore({ now: clock.now });
  return withOrg(database.db, orgId, async (tx) => {
    const added: OfferedService[] = [];
    for (const service of services)
      added.push(offeredService(await store.create(tx, 'service', checkedService(service))));
    return added;
  });
}

knowledgeServiceContract('PgKnowledgeService', {
  create: async () => {
    await clean();
    const w = world();
    const driver: KnowledgeServiceDriver = {
      inTransaction: (orgId, work) => database.driver.inTransaction(orgId, work),
      setNow: async (at) => {
        w.clock.at = new Date(at.getTime());
      },
      setHours: (orgId, hours) => setHours(w.clock, orgId, hours),
      addServices: (orgId, services) => addServices(w.clock, orgId, services),
      seedSearch: async (orgId, query, passages) => {
        await seed(w, orgId, query, passages);
      },
      unansweredQuestions: (orgId) =>
        withOrg(database.db, orgId, async (tx) =>
          (
            await orgDb<KnowledgeDatabase>(tx)
              .selectFrom('kb_unanswered_questions')
              .select(['question', 'call_id'])
              .orderBy('created_at')
              .orderBy('id')
              .execute()
          ).map((row) => ({ question: row.question, callId: row.call_id })),
        ),
      startCall,
      failNextSearch: async () => {
        w.active.failNext('timeout', { method: 'search' });
        w.postgres.failNext('timeout', { method: 'search' });
      },
      warmedOrgs: async () => w.active.warmed.map((space) => space.orgId),
      setIndexCanWarm: async (can) => {
        w.active.can.warm = can;
      },
      failNextWarm: async () => w.active.failNext('unavailable', { method: 'warm' }),
    };
    return { subject: w.service, driver, dispose: clean };
  },
});

// The search's own rules ----------------------------------------------------------------------------

function callIn(orgId: OrgId): CallContext {
  return {
    orgId,
    agentId: 'agt_1',
    callId: `call_${orgId}`,
    direction: 'inbound',
    taskId: null,
    phone: null,
    keypad: true,
  };
}

async function search(w: World, orgId: OrgId, query = QUESTION): Promise<ToolPassage[]> {
  const output = await withOrg(database.db, orgId, (tx) => w.service.searchKnowledge(tx, callIn(orgId), { query }));
  return SearchKnowledgeOutputSchema.parse(output).passages;
}

async function refusal(w: World, orgId: OrgId, query = QUESTION): Promise<DomainError> {
  try {
    await search(w, orgId, query);
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('the search answered');
}

function document(text: string, documentId: string): ToolPassage {
  return { text, kind: 'document', document_id: documentId };
}

const PARKING = document('Visitors park in the lot behind the clinic.', 'doc_parking');
const HOURS = document('The clinic opens at nine on weekdays.', 'doc_hours');

describe('searchKnowledge', () => {
  beforeEach(clean);

  it('asks the active index for the top KNOWLEDGE_SEARCH.TOP_K by hybrid search, with the question embedded as a query, within KNOWLEDGE_SEARCH.TIMEOUT_MS', async () => {
    const w = world();
    await seed(w, ORG_A, QUESTION, [PARKING, HOURS]);
    expect(await search(w, ORG_A)).toEqual([PARKING, HOURS]);
    const [asked] = w.active.searches;
    expect(asked?.space).toEqual({ orgId: ORG_A, generation: 1, fingerprint: w.embedder.fingerprint });
    expect(asked?.query).toMatchObject({
      text: QUESTION,
      mode: 'hybrid',
      topK: KNOWLEDGE_SEARCH.TOP_K,
      timeoutMs: KNOWLEDGE_SEARCH.TIMEOUT_MS,
    });
    expect(asked?.query.vector).toHaveLength(1024);
    expect(w.embedder.calls).toEqual([{ texts: [QUESTION], inputType: 'query' }]);
    expect(w.postgres.searches).toHaveLength(0);
  });

  it('Postgres answers when the active index fails, and the failure counts toward the active index (7.6 "Failover")', async () => {
    const w = world();
    const [parking] = await seed(w, ORG_A, QUESTION, [PARKING, HOURS]);
    w.postgres.rank({ orgId: ORG_A, generation: 1, fingerprint: w.embedder.fingerprint }, QUESTION, [
      parking as string,
    ]);
    w.active.failNext('unavailable', { method: 'search' });
    expect(await search(w, ORG_A)).toEqual([PARKING]);
    expect(w.postgres.searches).toHaveLength(1);
    expect(w.failover.recorder.samples.map(({ adapter, ok, failure }) => ({ adapter, ok, failure }))).toContainEqual({
      adapter: 'turbopuffer',
      ok: false,
      failure: 'unavailable',
    });
  });

  it('Postgres answers when the active index times out itself, or never answers within KNOWLEDGE_SEARCH.TIMEOUT_MS; both count as timeouts', async () => {
    const w = world();
    await seed(w, ORG_A, QUESTION, [PARKING]);
    w.active.setSearchLatency(KNOWLEDGE_SEARCH.TIMEOUT_MS + 1);
    expect(await search(w, ORG_A)).toEqual([PARKING]);
    w.active.setSearchLatency(0);
    w.active.hangNextSearch();
    const started = Date.now();
    expect(await search(w, ORG_A)).toEqual([PARKING]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(KNOWLEDGE_SEARCH.TIMEOUT_MS - 5);
    expect(w.postgres.searches).toHaveLength(2);
    const failures = w.failover.recorder.samples.filter((sample) => !sample.ok && sample.dependency === 'search.index');
    expect(failures.map((sample) => [sample.adapter, sample.failure])).toEqual([
      ['turbopuffer', 'timeout'],
      ['turbopuffer', 'timeout'],
    ]);
  });

  it('refuses with unavailable when Postgres is the active index and fails: there is nothing further to fall back to', async () => {
    const w = world({ activeIndex: 'postgres' });
    await seed(w, ORG_A, QUESTION, [PARKING]);
    w.postgres.failNext('timeout', { method: 'search' });
    expect((await refusal(w, ORG_A)).code).toBe('unavailable');
    expect(w.postgres.searches).toHaveLength(1);
    expect(w.active.searches).toHaveLength(0);
    expect(await search(w, ORG_A)).toEqual([PARKING]);
  });

  it('Postgres answers when the active index holds no space of the organization yet', async () => {
    const w = world();
    await seed(w, ORG_A, QUESTION, [PARKING]);
    await withOrg(database.db, ORG_A, (tx) =>
      orgDb<KnowledgeDatabase>(tx).deleteFrom('kb_index_state').where('adapter', '=', 'turbopuffer').execute(),
    );
    expect(await search(w, ORG_A)).toEqual([PARKING]);
    expect(w.active.searches).toHaveLength(0);
    expect(w.postgres.searches).toHaveLength(1);
  });

  it('searches by keyword alone, without embedding the question, while the spaces hold another model\'s vectors (7.6 "Generations")', async () => {
    const w = world();
    await seed(w, ORG_A, QUESTION, [PARKING]);
    await withOrg(database.db, ORG_A, (tx) =>
      orgDb<KnowledgeDatabase>(tx).updateTable('kb_index_state').set({ fingerprint: 'cohere:embed-v4:1024' }).execute(),
    );
    const space = { orgId: ORG_A, generation: 1, fingerprint: 'cohere:embed-v4:1024' };
    w.active.rank(space, QUESTION, await chunkIdsOf(ORG_A));
    expect(await search(w, ORG_A)).toEqual([PARKING]);
    const [asked] = w.active.searches;
    expect(asked?.query.mode).toBe('keyword');
    expect(asked?.query.vector).toBeUndefined();
    expect(w.embedder.calls).toEqual([]);
  });

  it('searches by keyword when the embedder fails, rather than refusing', async () => {
    const w = world();
    await seed(w, ORG_A, QUESTION, [PARKING]);
    w.embedder.failNext('unavailable');
    expect(await search(w, ORG_A)).toEqual([PARKING]);
    expect(w.active.searches[0]?.query.mode).toBe('keyword');
  });

  it('goes on by keyword when the embedding is late, and the embedding that lands later serves the same question next time', async () => {
    const w = world();
    await seed(w, ORG_A, QUESTION, [PARKING]);
    w.embedder.delayMs = QUERY_EMBEDDING_WAIT_MS + 200;
    const started = Date.now();
    expect(await search(w, ORG_A)).toEqual([PARKING]);
    expect(Date.now() - started).toBeLessThan(QUERY_EMBEDDING_WAIT_MS + 150);
    expect(w.active.searches[0]?.query.mode).toBe('keyword');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await search(w, ORG_A)).toEqual([PARKING]);
    expect(w.active.searches[1]?.query.mode).toBe('hybrid');
    expect(w.embedder.calls).toHaveLength(1);
  });

  it("keeps the question's embedding per organization and text for KNOWLEDGE_SEARCH.QUERY_EMBEDDING_CACHE_TTL_MS", async () => {
    const w = world();
    await seed(w, ORG_A, QUESTION, [PARKING]);
    await seed(w, ORG_B, QUESTION, [document('Parking is on the street.', 'doc_b')]);
    await search(w, ORG_A);
    await search(w, ORG_A);
    expect(w.embedder.calls).toHaveLength(1);
    await search(w, ORG_B);
    await search(w, ORG_A, 'Where do I park?');
    expect(w.embedder.calls).toHaveLength(3);
    w.clock.at = new Date(w.clock.at.getTime() + KNOWLEDGE_SEARCH.QUERY_EMBEDDING_CACHE_TTL_MS);
    await search(w, ORG_A);
    expect(w.embedder.calls).toHaveLength(4);
  });

  it('keeps only chunks of ready documents, and drops any ID the organization doesn\'t own (7.6 "Search"; 7.7)', async () => {
    const w = world();
    const deleting = document('Parking moved to the garage.', 'doc_deleting');
    const [ready, gone] = await seed(w, ORG_A, QUESTION, [PARKING, deleting]);
    const [foreign] = await seed(w, ORG_B, QUESTION, [document('Org B parks at the back.', 'doc_b')]);
    await withOrg(database.db, ORG_A, (tx) =>
      orgDb<KnowledgeDatabase>(tx)
        .updateTable('kb_docs')
        .set({ status: 'deleting' })
        .where('id', '=', 'doc_deleting')
        .execute(),
    );
    const space = { orgId: ORG_A, generation: 1, fingerprint: w.embedder.fingerprint };
    w.active.rank(space, QUESTION, [foreign as string, gone as string, ready as string]);
    expect(await search(w, ORG_A)).toEqual([PARKING]);
  });

  it('answers no passages, asking no index, for an organization with nothing indexed', async () => {
    const w = world();
    expect(await search(w, ORG_A)).toEqual([]);
    expect(w.active.searches).toHaveLength(0);
    expect(w.embedder.calls).toHaveLength(0);
  });

  it('answers unavailable when the server gave the service no adapter lookup or failover', async () => {
    const w = world();
    await seed(w, ORG_A, QUESTION, [PARKING]);
    const bare = createKnowledgeService({ now: w.clock.now });
    await expect(
      withOrg(database.db, ORG_A, (tx) => bare.searchKnowledge(tx, callIn(ORG_A), { query: QUESTION })),
    ).rejects.toMatchObject({ code: 'unavailable' });
    expect(await withOrg(database.db, ORG_A, (tx) => bare.warm(tx))).toBeUndefined();
  });
});

describe('warm', () => {
  beforeEach(clean);

  it("warms the organization's active space in the active index, and nothing while the document isn't ready", async () => {
    const w = world();
    await seed(w, ORG_A, QUESTION, [PARKING]);
    await withOrg(database.db, ORG_A, (tx) =>
      orgDb<KnowledgeDatabase>(tx).updateTable('kb_docs').set({ status: 'processing' }).execute(),
    );
    await withOrg(database.db, ORG_A, (tx) => w.service.warm(tx));
    expect(w.active.warmed).toEqual([]);
    await withOrg(database.db, ORG_A, (tx) =>
      orgDb<KnowledgeDatabase>(tx).updateTable('kb_docs').set({ status: 'ready' }).execute(),
    );
    await withOrg(database.db, ORG_A, (tx) => w.service.warm(tx));
    expect(w.active.warmed).toEqual([{ orgId: ORG_A, generation: 1, fingerprint: w.embedder.fingerprint }]);
  });

  it('asks nothing of the index while Postgres, which needs no warm-up, is active', async () => {
    const w = world({ activeIndex: 'postgres' });
    await seed(w, ORG_A, QUESTION, [PARKING]);
    await withOrg(database.db, ORG_A, (tx) => w.service.warm(tx));
    expect(w.failover.recorder.samples).toEqual([]);
  });
});

describe('POST /v1/knowledge/search', () => {
  beforeEach(clean);

  const callers: Record<string, [VoicePermission[], OrgId]> = {
    admin: [['voice.knowledge.manage'], ORG_A],
    manager: [['voice.agents.manage'], ORG_A],
  };

  async function post(w: World, token: string, body: unknown): Promise<{ status: number; body: unknown }> {
    const verifier: KitTokenVerifier = {
      verify: async (presented) => {
        const [permissions, orgId] = callers[presented] ?? [[], ORG_A];
        const now = w.clock.now();
        const caller: KitCaller = {
          userId: 'usr_1',
          orgId,
          permissions,
          source: { kind: 'session', id: 'ses_1' },
          tokenId: 'tok_1',
          issuedAt: new Date(now.getTime() - 60_000),
          expiresAt: new Date(now.getTime() + 600_000),
        };
        return caller;
      },
    };
    const services: Services = {
      db: database.db,
      notifications: new FakeNotifications(),
      adapters: w.lookup,
      jobs: {
        send: async () => null,
        retry: async () => false,
        cancel: async () => false,
        metrics: async () => [],
        list: async () => ({ items: [], next: null }),
        get: async () => null,
      },
      now: w.clock.now,
      logger,
      domains: { failover: w.failover },
    };
    const { app } = createApiApp({ verifier, routers: [routes], logger, now: w.clock.now, services });
    const res = await app.request(
      new Request('http://voice.test/v1/knowledge/search', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'idempotency-key': `search-${Math.random()}`,
        },
        body: JSON.stringify(body),
      }),
    );
    const text = await res.text();
    return { status: res.status, body: text === '' ? null : JSON.parse(text) };
  }

  it("answers the documents' chunks the agent's search finds, best first, with their pages and the index's scores", async () => {
    const w = world();
    const faq: ToolPassage = { text: 'Is there parking?\nYes.', kind: 'faq', document_id: null };
    const notReady = document('Parking moved to the garage.', 'doc_processing');
    const [parking, , , hours] = await seed(w, ORG_A, QUESTION, [PARKING, faq, notReady, HOURS]);
    await withOrg(database.db, ORG_A, async (tx) => {
      const db = orgDb<KnowledgeDatabase>(tx);
      await db
        .updateTable('kb_chunks')
        .set({ page: 3 })
        .where('id', '=', parking as string)
        .execute();
      await db.updateTable('kb_docs').set({ status: 'processing' }).where('id', '=', 'doc_processing').execute();
    });
    const answer = await post(w, 'admin', { query: QUESTION, limit: 20 });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      results: [
        { document_id: 'doc_parking', chunk_id: parking, text: PARKING.text, page: 3, score: 1 },
        { document_id: 'doc_hours', chunk_id: hours, text: HOURS.text, page: null, score: 0.25 },
      ],
    });
    expect(w.active.searches[0]?.query.topK).toBe(20);
  });

  it('asks for KNOWLEDGE_SEARCH.TOP_K without a limit, needs voice.knowledge.manage, and answers 503 when no index answers', async () => {
    const w = world();
    await seed(w, ORG_A, QUESTION, [PARKING]);
    expect((await post(w, 'admin', { query: QUESTION })).status).toBe(200);
    expect(w.active.searches[0]?.query.topK).toBe(KNOWLEDGE_SEARCH.TOP_K);
    expect((await post(w, 'manager', { query: QUESTION })).status).toBe(403);
    w.active.failNext('timeout', { method: 'search' });
    w.postgres.failNext('timeout', { method: 'search' });
    expect((await post(w, 'admin', { query: QUESTION })).status).toBe(503);
  });
});

/** The organization's chunk IDs, oldest first. */
async function chunkIdsOf(orgId: OrgId): Promise<string[]> {
  return withOrg(database.db, orgId, async (tx) =>
    (await orgDb<KnowledgeDatabase>(tx).selectFrom('kb_chunks').select('id').orderBy('id').execute()).map(
      (row) => row.id,
    ),
  );
}

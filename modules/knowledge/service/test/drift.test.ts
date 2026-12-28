// The daily drift job on the test database (design 7.6 "Drift"; 7.7 "Orphans"; 12 "Retention";
// QUESTIONS.md Q18, Q21, Q30 to Q32): documents no job is working on fail and may be reprocessed; FAQs
// and services without a chunk get theirs; unanswered questions past the transcript retention go; and
// objects no upload or document owns are deleted from every store once they are old enough. Each
// organization's run touches its own rows and objects only. An organization the kit deleted gets no
// chunks and no embeddings, while its retention and its orphans still run (Q42). The daily run skips
// organizations whose purge has started, and beats the storage reconciler's dead man's switch once its
// last organization has finished (Q41).

import type { Services } from '@devresponse/voice-api-kit';
import { type OrgId, uploadFolder } from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBlobStore,
  FakeEmbedder,
  FakeEventSink,
  FakeFailover,
  FakeUploadService,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import {
  FakeNotifications,
  orgDb,
  platformDb,
  readDeadMansSwitches,
  withOrg,
  withPlatform,
} from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobDefinition, JobSender } from '@devresponse/voice-jobs';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import type { z } from 'zod';
import { STUCK_DOCUMENT_MS } from '../src/drift.ts';
import { FactStore } from '../src/facts.ts';
import { driftJob, driftOrgJob, ORPHAN_AFTER_MS } from '../src/jobs.ts';
import type { KnowledgeDatabase } from '../src/tables.ts';

const database = useTestDatabase();
const ORG_A = 'org_drift_a';
const ORG_B = 'org_drift_b';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

beforeAll(async () => {
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
});

afterEach(async () => {
  await withPlatform(database.db, async (tx) => {
    const db = platformDb<KnowledgeDatabase>(tx);
    await db.deleteFrom('kb_chunks').where('org_id', 'like', 'org_drift_%').execute();
    await db.deleteFrom('kb_docs').where('org_id', 'like', 'org_drift_%').execute();
    await db.deleteFrom('kb_index_state').where('org_id', 'like', 'org_drift_%').execute();
    await db.deleteFrom('org_facts').where('org_id', 'like', 'org_drift_%').execute();
    await db.deleteFrom('kb_unanswered_questions').where('org_id', 'like', 'org_drift_%').execute();
    await db
      .updateTable('orgs')
      .set({ transcript_retention_days: null, kit_status: 'active', kit_status_at: null })
      .where('id', 'like', 'org_drift_%')
      .execute();
    await db.deleteFrom('kb_drift_state').execute();
    await db.deleteFrom('deletions').where('subject', '=', 'org').execute();
    await sql`DELETE FROM dead_mans_switches`.execute(db);
  });
});

/** Starts at the real time: the database stamps `updated_at` with its own clock. */
class Clock {
  at = new Date();
  readonly now = (): Date => new Date(this.at.getTime());
  advance(ms: number): void {
    this.at = new Date(this.at.getTime() + ms);
  }
}

interface Sent {
  name: string;
  data: { orgId?: string } & Record<string, unknown>;
  key: string | undefined;
  inTx: boolean;
}

let clock: Clock;
let uploads: FakeUploadService;
let events: FakeEventSink;
let r2: FakeBlobStore;
let s3: FakeBlobStore;
let sent: Sent[];
let lines: Array<{ level: string; msg: string } & Record<string, unknown>>;
let services: Services;

beforeEach(() => {
  clock = new Clock();
  uploads = new FakeUploadService({ now: clock.now });
  events = new FakeEventSink();
  r2 = new FakeBlobStore({ id: 'r2', now: clock.now });
  s3 = new FakeBlobStore({ id: 's3', now: clock.now });
  sent = [];
  lines = [];
  const embedder = new FakeEmbedder({ id: 'openai' });
  const lookup = new FakeAdapterLookup({
    now: clock.now,
    bindings: [fakeBinding('storage', ['r2', 's3']), fakeBinding('embeddings', ['openai'])],
    adapters: { storage: { r2: () => r2, s3: () => s3 }, embeddings: { openai: () => embedder } },
  });
  const send: JobSender = async (definition, data, options) => {
    sent.push({
      name: definition.name,
      data: data as Sent['data'],
      key: options?.singletonKey,
      inTx: options?.tx !== undefined,
    });
    return `job_${sent.length}`;
  };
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
    domains: { uploads, events, failover: new FakeFailover({ lookup, now: clock.now }) },
  };
});

function job<S extends z.ZodType>(definition: JobDefinition<S>, data: z.output<S>, id = 'job_1') {
  return definition.run({
    id,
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

function drift(orgId: OrgId) {
  return job(driftOrgJob, { orgId });
}

async function seedDocument(
  orgId: OrgId,
  id: string,
  status: 'queued' | 'processing' | 'ready',
  extra: { purged?: boolean } = {},
): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    orgDb<KnowledgeDatabase>(tx)
      .insertInto('kb_docs')
      .values({
        id,
        org_id: orgId,
        upload_id: `upl_${id}`,
        title: 'Price list.pdf',
        type: 'pdf',
        file_prefix: uploadFolder(orgId, `upl_${id}`),
        status: extra.purged ? 'deleting' : status,
        stage: status === 'processing' ? 'embedding' : null,
        progress: status === 'processing' ? 40 : null,
        purged_at: extra.purged ? clock.now() : null,
      })
      .execute(),
  );
}

async function statusOf(orgId: OrgId, id: string) {
  return withOrg(database.db, orgId, (tx) =>
    orgDb<KnowledgeDatabase>(tx)
      .selectFrom('kb_docs')
      .select(['status', 'error'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow(),
  );
}

async function seedQuestion(orgId: OrgId, id: string, ageMs: number): Promise<void> {
  await withOrg(database.db, orgId, async (tx) => {
    const db = orgDb(tx);
    await db
      .insertInto('agents')
      .values({ id: `agt_${orgId}`, org_id: orgId, name: 'Front desk' })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .execute();
    await db
      .insertInto('calls')
      .values({
        id: `call_${orgId}`,
        org_id: orgId,
        agent_id: `agt_${orgId}`,
        direction: 'inbound',
        to_number: '+15145550199',
        engine: 'gpt-live',
        status: 'completed',
      })
      .onConflict((conflict) => conflict.column('id').doNothing())
      .execute();
    await orgDb<KnowledgeDatabase>(tx)
      .insertInto('kb_unanswered_questions')
      .values({
        id,
        org_id: orgId,
        call_id: `call_${orgId}`,
        question: 'Do you sell gift cards?',
        created_at: new Date(clock.now().getTime() - ageMs),
      })
      .execute();
  });
}

async function questionsOf(orgId: OrgId): Promise<string[]> {
  const rows = await withOrg(database.db, orgId, (tx) =>
    orgDb<KnowledgeDatabase>(tx).selectFrom('kb_unanswered_questions').select('id').orderBy('id').execute(),
  );
  return rows.map((row) => row.id);
}

function keysOf(store: FakeBlobStore, orgId: OrgId): string[] {
  return store.keys().filter((key) => key.startsWith(`orgs/${orgId}/`));
}

// Tests ----------------------------------------------------------------------------------------------

describe('documents no job is working on', () => {
  it('fail as processing_timeout after a day without a change, and may be reprocessed', async () => {
    await seedDocument(ORG_A, 'doc_queued', 'queued');
    await seedDocument(ORG_A, 'doc_processing', 'processing');
    await seedDocument(ORG_A, 'doc_ready', 'ready');
    await seedDocument(ORG_B, 'doc_theirs', 'processing');

    // Within the day, nothing changes.
    clock.advance(STUCK_DOCUMENT_MS - HOUR);
    await drift(ORG_A);
    expect((await statusOf(ORG_A, 'doc_queued')).status).toBe('queued');
    expect(events.emitted).toEqual([]);

    clock.advance(2 * HOUR);
    await drift(ORG_A);
    for (const id of ['doc_queued', 'doc_processing']) {
      const row = await statusOf(ORG_A, id);
      expect(row.status).toBe('failed');
      expect(row.error).toMatchObject({ code: 'processing_timeout', retryable: true });
    }
    expect((await statusOf(ORG_A, 'doc_processing')).error).toMatchObject({ stage: 'embedding' });
    expect((await statusOf(ORG_A, 'doc_ready')).status).toBe('ready');
    expect((await statusOf(ORG_B, 'doc_theirs')).status).toBe('processing');
    expect(events.emitted.map((event) => [event.type, (event.data as { document_id: string }).document_id])).toEqual([
      ['knowledge_document.failed', 'doc_processing'],
      ['knowledge_document.failed', 'doc_queued'],
    ]);
    expect(lines.filter((line) => line.msg === 'knowledge.document_stuck')).toHaveLength(2);
  });
});

describe('FAQs and services without a chunk', () => {
  it('get their chunk and their embedding job, once', async () => {
    const store = new FactStore({ now: clock.now });
    const { faq, service } = await withOrg(database.db, ORG_A, async (tx) => ({
      faq: await store.create(tx, 'faq', { question: 'Do you take walk-ins?', answer: 'Yes, until 5 pm.' }),
      service: await store.create(tx, 'service', {
        name: 'Haircut',
        description: null,
        durationMinutes: 30,
        price: null,
        priceNote: null,
        booking: 'book',
      }),
    }));
    await drift(ORG_A);
    const chunks = await withOrg(database.db, ORG_A, (tx) =>
      orgDb<KnowledgeDatabase>(tx)
        .selectFrom('kb_chunks')
        .select(['fact_id', 'kind', 'text'])
        .orderBy('kind')
        .execute(),
    );
    expect(chunks).toEqual([
      { fact_id: faq.id, kind: 'faq', text: 'Do you take walk-ins?\nYes, until 5 pm.' },
      { fact_id: service.id, kind: 'service', text: 'Haircut. 30 minutes.' },
    ]);
    expect(sent.filter((s) => s.name === 'knowledge.embed_fact')).toEqual([
      { name: 'knowledge.embed_fact', data: { orgId: ORG_A, factId: faq.id }, key: faq.id, inTx: true },
      { name: 'knowledge.embed_fact', data: { orgId: ORG_A, factId: service.id }, key: service.id, inTx: true },
    ]);
    sent = [];
    await drift(ORG_A);
    expect(sent.filter((s) => s.name === 'knowledge.embed_fact')).toEqual([]);
  });
});

describe('an organization the kit deleted', () => {
  it('gets no chunks and no embedding jobs, while its retention and its orphans still run', async () => {
    const store = new FactStore({ now: clock.now });
    await withOrg(database.db, ORG_B, (tx) =>
      store.create(tx, 'faq', { question: 'Do you take walk-ins?', answer: 'Yes, until 5 pm.' }),
    );
    await seedQuestion(ORG_B, 'unq_b_old', 400 * DAY);
    await seedQuestion(ORG_B, 'unq_b_new', 300 * DAY);
    r2.seed(`${uploadFolder(ORG_B, 'upl_gone')}original`, 'bytes');
    clock.advance(ORPHAN_AFTER_MS + HOUR);
    await withPlatform(database.db, (tx) =>
      platformDb(tx)
        .updateTable('orgs')
        .set({ kit_status: 'deleted', kit_status_at: clock.now() })
        .where('id', '=', ORG_B)
        .execute(),
    );

    await drift(ORG_B);
    const chunks = await withOrg(database.db, ORG_B, (tx) =>
      orgDb<KnowledgeDatabase>(tx).selectFrom('kb_chunks').select('id').execute(),
    );
    expect(chunks).toEqual([]);
    expect(sent).toEqual([]);
    expect(await questionsOf(ORG_B)).toEqual(['unq_b_new']);
    expect(keysOf(r2, ORG_B)).toEqual([]);
    const done = lines.find((line) => line.msg === 'knowledge drift done');
    expect(done).toMatchObject({ org: ORG_B, factChunks: 0, withoutVectors: 0, questions: 1, orphans: 1 });
  });
});

describe('unanswered questions', () => {
  it("go once older than the organization's transcript retention, or a year by default", async () => {
    await withPlatform(database.db, (tx) =>
      platformDb(tx).updateTable('orgs').set({ transcript_retention_days: 30 }).where('id', '=', ORG_A).execute(),
    );
    await seedQuestion(ORG_A, 'unq_a_old', 31 * DAY);
    await seedQuestion(ORG_A, 'unq_a_new', 29 * DAY);
    await seedQuestion(ORG_B, 'unq_b_old', 400 * DAY);
    await seedQuestion(ORG_B, 'unq_b_new', 300 * DAY);
    await drift(ORG_A);
    expect(await questionsOf(ORG_A)).toEqual(['unq_a_new']);
    expect(await questionsOf(ORG_B)).toEqual(['unq_b_new', 'unq_b_old']);
    await drift(ORG_B);
    expect(await questionsOf(ORG_B)).toEqual(['unq_b_new']);
  });
});

describe('objects no upload or document owns', () => {
  it('are deleted from every store once older than the longest processing time plus the staging window', async () => {
    const live = uploads.seedUpload(ORG_A, {
      kind: 'knowledge_document',
      fileName: 'Menu.pdf',
      status: 'ready',
      checkedType: 'pdf',
      size: 10,
    });
    await seedDocument(ORG_A, 'doc_deleting', 'ready');
    await seedDocument(ORG_A, 'doc_tomb', 'ready', { purged: true });
    const kept = [
      `${uploadFolder(ORG_A, live.id)}original`,
      `${uploadFolder(ORG_A, 'upl_doc_deleting')}original`,
      `${uploadFolder(ORG_A, 'upl_doc_deleting')}extracted.json`,
      `orgs/${ORG_A}/recordings/call_1.wav`,
    ];
    const gone = [`${uploadFolder(ORG_A, 'upl_doc_tomb')}extracted.json`, `${uploadFolder(ORG_A, 'upl_gone')}original`];
    for (const key of [...kept, ...gone]) r2.seed(key, 'bytes');
    s3.seed(`${uploadFolder(ORG_A, 'upl_gone')}original`, 'bytes');
    r2.seed(`${uploadFolder(ORG_B, 'upl_theirs')}original`, 'bytes');

    clock.advance(ORPHAN_AFTER_MS - HOUR);
    await drift(ORG_A);
    expect(keysOf(r2, ORG_A)).toHaveLength(kept.length + gone.length);

    clock.advance(2 * HOUR);
    const young = `${uploadFolder(ORG_A, 'upl_young')}original`;
    r2.seed(young, 'bytes');
    await drift(ORG_A);
    expect(keysOf(r2, ORG_A)).toEqual([...kept, young].sort());
    expect(keysOf(s3, ORG_A)).toEqual([]);
    expect(keysOf(r2, ORG_B)).toEqual([`${uploadFolder(ORG_B, 'upl_theirs')}original`]);
    const deleted = lines.filter((line) => line.msg === 'knowledge.orphan_deleted');
    // In each store's key order.
    expect(deleted.map((line) => [line.adapter, line.key])).toEqual([
      ['r2', gone[0]],
      ['r2', gone[1]],
      ['s3', gone[1]],
    ]);
  });

  it('a store that fails to delete one keeps it for the next run, and the run fails', async () => {
    r2.seed(`${uploadFolder(ORG_A, 'upl_gone')}original`, 'bytes');
    r2.seed(`${uploadFolder(ORG_A, 'upl_gone')}extracted.json`, 'bytes');
    clock.advance(ORPHAN_AFTER_MS + HOUR);
    r2.failNext('unavailable', { method: 'delete' });
    await expect(drift(ORG_A)).rejects.toThrow(/could not be deleted/);
    expect(keysOf(r2, ORG_A)).toHaveLength(1);
    await drift(ORG_A);
    expect(keysOf(r2, ORG_A)).toEqual([]);
  });
});

describe('the daily job', () => {
  /** The drift jobs the run queued. */
  function queuedDrifts(): Sent[] {
    return sent.filter((s) => s.name === 'knowledge.drift_org');
  }

  function dataOf(orgId: string): z.output<typeof driftOrgJob.data> {
    const found = queuedDrifts().find((s) => s.data.orgId === orgId);
    if (found === undefined) throw new Error(`no drift queued for ${orgId}`);
    return found.data as z.output<typeof driftOrgJob.data>;
  }

  async function reconcilerBeat() {
    return (await readDeadMansSwitches(database.db)).find((report) => report.name === 'storage_reconciler');
  }

  /** Starts the purge of each organization given, as far as the drift job can see: its `deletions` row. */
  async function purgeStarted(orgIds: readonly string[]): Promise<void> {
    await withPlatform(database.db, async (tx) => {
      for (const orgId of orgIds) {
        await platformDb(tx)
          .insertInto('deletions')
          .values({ id: `del_${orgId}`, org_id: orgId, subject: 'org', subject_id: orgId, actor: 'operator' })
          .execute();
      }
    });
  }

  it('queues the drift of every organization, one at a time each, with its run', async () => {
    await job(driftJob, {});
    const run = { id: 'job_1', orgs: queuedDrifts().length };
    expect(queuedDrifts().filter((s) => s.data.orgId?.startsWith('org_drift_'))).toEqual([
      { name: 'knowledge.drift_org', data: { orgId: ORG_A, run }, key: ORG_A, inTx: false },
      { name: 'knowledge.drift_org', data: { orgId: ORG_B, run }, key: ORG_B, inTx: false },
    ]);
    expect(driftJob.schedules).toEqual([{ cron: '13 4 * * *', tz: 'UTC', data: {} }]);
  });

  it('beats the storage reconciler once the last organization of the run has finished', async () => {
    await job(driftJob, {});
    const queued = queuedDrifts();
    expect(queued.length).toBeGreaterThanOrEqual(2);
    for (const drift of queued) {
      expect(await reconcilerBeat()).toBeUndefined();
      await job(driftOrgJob, drift.data as z.output<typeof driftOrgJob.data>);
    }
    const beat = await reconcilerBeat();
    expect(beat?.ageMs).toBe(0);
    expect(lines.filter((line) => line.msg === 'knowledge drift run finished')).toHaveLength(1);
    // Each organization records the last run it finished, as itself.
    const recorded = await withOrg(database.db, ORG_A, (tx) =>
      orgDb<KnowledgeDatabase>(tx).selectFrom('kb_drift_state').select(['org_id', 'run_id']).execute(),
    );
    expect(recorded).toEqual([{ org_id: ORG_A, run_id: 'job_1' }]);
  });

  it('a drift queued outside a run records nothing and beats nothing', async () => {
    await drift(ORG_A);
    expect(await reconcilerBeat()).toBeUndefined();
    const recorded = await withPlatform(database.db, (tx) =>
      platformDb<KnowledgeDatabase>(tx).selectFrom('kb_drift_state').selectAll().execute(),
    );
    expect(recorded).toEqual([]);
  });

  it('an organization whose drift fails holds the beat back until its retry finishes', async () => {
    r2.seed(`${uploadFolder(ORG_A, 'upl_gone')}original`, 'bytes');
    clock.advance(ORPHAN_AFTER_MS + HOUR);
    await job(driftJob, {});
    r2.failNext('unavailable', { method: 'delete' });
    await expect(job(driftOrgJob, dataOf(ORG_A))).rejects.toThrow(/could not be deleted/);
    for (const drift of queuedDrifts()) {
      if (drift.data.orgId !== ORG_A) await job(driftOrgJob, drift.data as z.output<typeof driftOrgJob.data>);
    }
    expect(await reconcilerBeat()).toBeUndefined();
    await job(driftOrgJob, dataOf(ORG_A));
    expect((await reconcilerBeat())?.ageMs).toBe(0);
  });

  it('an organization that finished an earlier run counts only for that run', async () => {
    await job(driftJob, {}, 'job_1');
    await job(driftOrgJob, dataOf(ORG_A));
    sent = [];
    await job(driftJob, {}, 'job_2');
    // The new run's organizations finish, but ORG_A only the old one: the new run isn't done.
    for (const drift of queuedDrifts()) {
      if (drift.data.orgId !== ORG_A) await job(driftOrgJob, drift.data as z.output<typeof driftOrgJob.data>);
    }
    expect(await reconcilerBeat()).toBeUndefined();
    await job(driftOrgJob, dataOf(ORG_A));
    expect((await reconcilerBeat())?.ageMs).toBe(0);
  });

  it('skips an organization whose purge has started; a run with none to visit beats at once', async () => {
    await purgeStarted([ORG_B]);
    await job(driftJob, {});
    const visited = queuedDrifts().map((s) => s.data.orgId);
    expect(visited).toContain(ORG_A);
    expect(visited).not.toContain(ORG_B);
    expect(await reconcilerBeat()).toBeUndefined();

    sent = [];
    const left = await withPlatform(database.db, (tx) =>
      platformDb(tx).selectFrom('orgs').select('id').where('id', '!=', ORG_B).execute(),
    );
    await purgeStarted(left.map((row) => row.id));
    await job(driftJob, {}, 'job_2');
    expect(queuedDrifts()).toEqual([]);
    expect((await reconcilerBeat())?.ageMs).toBe(0);
  });
});

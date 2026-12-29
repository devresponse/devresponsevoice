// The per-minute report of two dead man's switches, on the test database (design 13.4 "Detection";
// QUESTIONS.md Q41): `search_outbox`, the age of the oldest index outbox row not applied, and
// `queued_document`, the wait of the oldest document queued for processing, each 0 when none waits,
// across every organization and by the database's clock. test/drift.test.ts covers `storage_reconciler`.

import type { Services } from '@devresponse/voice-api-kit';
import { DEAD_MANS_SWITCHES } from '@devresponse/voice-contracts';
import { FakeAdapterLookup } from '@devresponse/voice-contracts/fakes';
import { createLogger } from '@devresponse/voice-core';
import { FakeNotifications, readDeadMansSwitches } from '@devresponse/voice-db';
import { sendNothing, useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobDefinition } from '@devresponse/voice-jobs';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { kdb, withKnowledge, withKnowledgePlatform } from '../src/db.ts';
import { deadMansSwitchesJob } from '../src/jobs.ts';
import { clearSwitches, seedUpload } from './support.ts';

const database = useTestDatabase();
const ORG_A = 'org_switch_a';
const ORG_B = 'org_switch_b';
const MINUTE = 60_000;
/** How much later than its seed a report may be read: the statements between the two. */
const SLACK = 30_000;

beforeAll(async () => {
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
});

afterEach(async () => {
  await withKnowledgePlatform(database.db, async (tx) => {
    const db = kdb(tx);
    await db.deleteFrom('knowledge.index_queue').execute();
    await db.deleteFrom('knowledge.docs').execute();
  });
  await clearSwitches(database.db);
});

let lines: Array<{ level: string; msg: string } & Record<string, unknown>>;
let services: Services;

beforeEach(() => {
  lines = [];
  const now = () => new Date();
  services = {
    db: database.db,
    notifications: new FakeNotifications(),
    adapters: new FakeAdapterLookup({ now, bindings: [], adapters: {} }),
    jobs: {
      send: sendNothing('job_sent'),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    now,
    logger: createLogger({ write: (line) => lines.push(JSON.parse(line)) }),
    domains: {},
  };
});

function reportNow(): Promise<void> {
  return deadMansSwitchesJob.run({
    id: 'job_1',
    name: deadMansSwitchesJob.name,
    data: {},
    orgId: null,
    attempt: 1,
    signal: new AbortController().signal,
    logger: services.logger,
    db: database.db,
    send: services.jobs.send,
    services,
  } as Parameters<JobDefinition<typeof deadMansSwitchesJob.data>['run']>[0]);
}

async function reported(name: string) {
  const report = (await readDeadMansSwitches(database.db)).find((row) => row.name === name);
  if (report === undefined) throw new Error(`${name} has no report`);
  return report;
}

/** Expects `name`'s newest report to give an age of `ms`, as read just now. */
async function expectAge(name: string, ms: number): Promise<void> {
  const report = await reported(name);
  expect(report.ageMs).toBeGreaterThanOrEqual(ms);
  expect(report.ageMs).toBeLessThan(ms + SLACK);
  expect(report.sinceMs).toBeLessThan(SLACK);
}

/** An index outbox row written `minutes` ago by the database's clock, applied or not. */
async function seedOutboxRow(orgId: string, minutes: number, applied = false): Promise<void> {
  await withKnowledgePlatform(database.db, (tx) =>
    kdb(tx)
      .insertInto('knowledge.index_queue')
      .values({
        org_id: orgId,
        adapter: 'turbopuffer',
        generation: 1,
        operation: 'upsert',
        chunk_id: `chk_${orgId}_${minutes}`,
        doc_id: `doc_${orgId}`,
        created_at: sql<Date>`now() - make_interval(mins => ${minutes}::int)`,
        applied_at: applied ? sql<Date>`now()` : null,
      })
      .execute(),
  );
}

/** A document whose last change, by the database's clock, was `minutes` ago. */
async function seedDocument(
  orgId: string,
  id: string,
  status: 'queued' | 'processing' | 'ready',
  minutes: number,
): Promise<void> {
  await seedUpload(database.db, orgId, `upl_${id}`);
  await withKnowledgePlatform(database.db, (tx) =>
    kdb(tx)
      .insertInto('knowledge.docs')
      .values({
        id,
        org_id: orgId,
        upload_id: `upl_${id}`,
        type: 'pdf',
        status,
        created_at: sql<Date>`now() - make_interval(mins => ${minutes}::int)`,
        updated_at: sql<Date>`now() - make_interval(mins => ${minutes}::int)`,
      })
      .execute(),
  );
}

async function setStatus(orgId: string, id: string, status: 'queued' | 'processing'): Promise<void> {
  await withKnowledge(database.db, orgId, (tx) =>
    kdb(tx).updateTable('knowledge.docs').set({ status }).where('id', '=', id).execute(),
  );
}

describe('the per-minute report', () => {
  it('runs every minute, one at a time, as the platform, and the next minute is its retry', () => {
    expect(deadMansSwitchesJob.schedules).toEqual([{ cron: '* * * * *', tz: 'UTC', data: {} }]);
    expect(deadMansSwitchesJob.policy).toBe('exclusive');
    expect(deadMansSwitchesJob.retry.limit).toBe(0);
    expect(deadMansSwitchesJob.timeoutSeconds * 1_000).toBeLessThan(DEAD_MANS_SWITCHES.search_outbox.everyMs);
  });

  it('reports 0 for both when nothing waits', async () => {
    await reportNow();
    await expectAge('search_outbox', 0);
    await expectAge('queued_document', 0);
    expect(lines.filter((line) => line.level !== 'info')).toEqual([]);
  });
});

describe('search_outbox', () => {
  it("reports the age of the oldest row not applied, of any organization's", async () => {
    await seedOutboxRow(ORG_A, 20, true);
    await seedOutboxRow(ORG_B, 12);
    await seedOutboxRow(ORG_A, 3);
    await reportNow();
    await expectAge('search_outbox', 12 * MINUTE);

    await withKnowledgePlatform(database.db, (tx) =>
      kdb(tx)
        .updateTable('knowledge.index_queue')
        .set({ applied_at: new Date() })
        .where('org_id', '=', ORG_B)
        .execute(),
    );
    await reportNow();
    await expectAge('search_outbox', 3 * MINUTE);
  });

  it('passes the switch’s limit while a row waits longer than 15 minutes', async () => {
    await seedOutboxRow(ORG_A, 16);
    await reportNow();
    const report = await reported('search_outbox');
    expect(report.ageMs).toBeGreaterThan(DEAD_MANS_SWITCHES.search_outbox.maxAgeMs);
  });
});

describe('queued_document', () => {
  it('reports the wait of the oldest queued document, from when it was queued', async () => {
    await seedDocument(ORG_A, 'doc_switch_a1', 'queued', 40);
    await seedDocument(ORG_B, 'doc_switch_b1', 'processing', 120);
    await seedDocument(ORG_B, 'doc_switch_b2', 'queued', 5);
    await seedDocument(ORG_B, 'doc_switch_b3', 'ready', 300);
    await reportNow();
    await expectAge('queued_document', 40 * MINUTE);
    expect((await reported('queued_document')).ageMs).toBeGreaterThan(DEAD_MANS_SWITCHES.queued_document.maxAgeMs);

    // Taken by its job: the next oldest counts.
    await setStatus(ORG_A, 'doc_switch_a1', 'processing');
    await reportNow();
    await expectAge('queued_document', 5 * MINUTE);

    // Sent back to be processed again, it waits from then.
    await setStatus(ORG_B, 'doc_switch_b1', 'queued');
    await setStatus(ORG_B, 'doc_switch_b2', 'processing');
    await reportNow();
    await expectAge('queued_document', 0);
  });
});

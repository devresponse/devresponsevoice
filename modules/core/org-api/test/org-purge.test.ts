// The organization purge (7.7 "Organization purge"; 6.4; briefs QUESTIONS.md Q14; contracts Q245):
// which organizations are due, the start with its log entry before commit, every step against the
// fakes and the real catalog, the store counts kept across a retried attempt, and the other
// organization left alone.

import type { Credential } from '@devresponse/voice-contracts';
import {
  FakeAdapterLookup,
  FakeBlobStore,
  FakeCarrier,
  FakeCredentialResolver,
  FakeDeletionLog,
  FakeKnowledgePurge,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { MODULE_NAMES, type ModuleName } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobSender } from '@devresponse/voice-jobs';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { purgeOrgJob, sweepPurgesJob } from '../src/jobs.ts';
import {
  deletionRecord,
  duePurges,
  KEPT_TABLES,
  OrgPurgeIncompleteError,
  PURGE_MODULES,
  purgeOrg,
  purgeTables,
  runningPurges,
  startPurge,
} from '../src/org-purge.ts';
import { asPlatform, ManualClock, madeUp, servicesFor } from './helpers.ts';

const database = useTestDatabase();
const clock = new ManualClock();
const ORG = 'org_purge_a';
const OTHER = 'org_purge_b';
const RECENT = 'org_purge_recent';
const SHORT = 'org_purge_short';
const ACTIVE = 'org_purge_active';
const DAY = 86_400_000;

let r2: FakeBlobStore;
let s3: FakeBlobStore;
let log: FakeDeletionLog;
let knowledge: FakeKnowledgePurge;
let credentials: FakeCredentialResolver;
let carrier: FakeCarrier;
let sent: Array<{ name: string; data: unknown; inTx: boolean; key: string | undefined }>;

function services(storage = fakeBinding('storage', ['r2', 's3'])) {
  const send: JobSender = async (definition, data, options) => {
    sent.push({ name: definition.name, data, inTx: options?.tx !== undefined, key: options?.singletonKey });
    return 'job_1';
  };
  const adapters = new FakeAdapterLookup({
    bindings: [storage, fakeBinding('carrier.numbers', ['twilio'])],
    adapters: {
      storage: { r2: () => r2, s3: () => s3 },
      'carrier.numbers': { twilio: (bind) => carrier.bound(bind) },
    },
  });
  return servicesFor(database, {
    now: clock.now,
    send,
    adapters,
    domains: { deletionLog: log, knowledgePurge: knowledge, credentials },
  });
}

async function setOrg(id: string, fields: { kit_status: string; kit_status_at: Date }): Promise<void> {
  await asPlatform(database, 'core', (db) => db.updateTable('core.orgs').set(fields).where('id', '=', id).execute());
}

/** The organization's call settings (calls.org_settings), which held its backup number and retention. */
async function setCallSettings(
  id: string,
  fields: { backup_number?: string; transcript_retention_days?: number },
): Promise<void> {
  await asPlatform(database, 'calls', (db) =>
    db
      .insertInto('calls.org_settings')
      .values({ org_id: id, ...fields })
      .execute(),
  );
}

/** One organization's content in several modules' tables, and its objects in both stores. */
async function seedContent(orgId: string): Promise<void> {
  await asPlatform(database, 'core', async (db) => {
    await db
      .insertInto('core.agents')
      .values({ id: `agt_${orgId}`, org_id: orgId, name: 'Desk', languages: ['en-CA'] })
      .execute();
    await db
      .insertInto('core.contacts')
      .values({ id: `con_${orgId}`, org_id: orgId, display_name: 'Pat' })
      .execute();
  });
  await asPlatform(database, 'calls', async (db) => {
    await db
      .insertInto('calls.calls')
      .values({
        id: `call_${orgId}`,
        org_id: orgId,
        agent_id: `agt_${orgId}`,
        direction: 'inbound',
        from_number: '+15145550122',
        to_number: '+15145550111',
        engine: 'gpt-live',
        carrier: 'twilio',
        status: 'ended',
        outcome: 'answered',
        started_at: clock.now(),
        answered_at: clock.now(),
        ended_at: clock.now(),
        billed_seconds: 60,
      })
      .execute();
    await db
      .insertInto('calls.turns')
      .values({ org_id: orgId, call_id: `call_${orgId}`, seq: 1, speaker: 'agent', text: 'Hello', at_ms: 0 })
      .execute();
  });
  await asPlatform(database, 'billing', (db) =>
    db
      .insertInto('billing.usage')
      .values({
        org_id: orgId,
        kind: 'voice_in_seconds',
        quantity: '60',
        source_module: 'calls',
        source_id: `call_${orgId}`,
        vendor: 'openai',
        paid_by: 'deployment',
      })
      .execute(),
  );
  for (const store of [r2, s3]) {
    store.seed(`orgs/${orgId}/recordings/call_${orgId}.mp3`, 'x');
    store.seed(`orgs/${orgId}/files/upl_1/original`, 'y');
  }
}

/** The rows `seedContent` makes that the purge deletes, by schema-qualified table. */
const SEEDED_TABLES = ['calls.calls', 'calls.turns', 'core.agents', 'core.contacts'];
/** The same, as the record counts them (`<schema>_<table>`). */
const SEEDED = { calls_calls: 1, calls_turns: 1, core_agents: 1, core_contacts: 1 };

/** An organization's rows in one table (`<schema>.<table>`), read as that schema's module. */
async function count(table: string, orgId: string): Promise<number> {
  const module = table.split('.', 1)[0] as ModuleName;
  return asPlatform(database, module, async (db) => {
    const result = await sql<{
      n: string;
    }>`select count(*) as n from ${sql.table(table)} where org_id = ${orgId}`.execute(db);
    return Number(result.rows[0]?.n ?? 0);
  });
}

async function deletionOf(orgId: string) {
  return asPlatform(database, 'core', (db) =>
    db.selectFrom('core.deletions').selectAll().where('org_id', '=', orgId).executeTakeFirst(),
  );
}

/** The record's stores, as the contracts list them. */
async function storesOf(orgId: string) {
  const row = await deletionOf(orgId);
  return row === undefined ? [] : deletionRecord(row).stores;
}

beforeEach(async () => {
  const like = 'org_purge_%';
  await asPlatform(database, 'billing', (db) => db.deleteFrom('billing.usage').where('org_id', 'like', like).execute());
  await asPlatform(database, 'calls', async (db) => {
    for (const table of ['calls.turns', 'calls.calls', 'calls.org_settings'] as const) {
      await db.deleteFrom(table).where('org_id', 'like', like).execute();
    }
  });
  await asPlatform(database, 'core', async (db) => {
    for (const table of ['core.contacts', 'core.phone_numbers', 'core.agents', 'core.deletions'] as const) {
      await db.deleteFrom(table).where('org_id', 'like', like).execute();
    }
    await db.deleteFrom('core.orgs').where('id', 'like', like).execute();
  });
  for (const id of [ORG, OTHER, RECENT, SHORT, ACTIVE]) await database.seedOrg(id, { name: `Name of ${id}` });
  const now = clock.now().getTime();
  await setOrg(ORG, { kit_status: 'deleted', kit_status_at: new Date(now - 400 * DAY) });
  await setCallSettings(ORG, { backup_number: '+15145550144' });
  await setOrg(OTHER, { kit_status: 'deleted', kit_status_at: new Date(now - 30 * DAY) });
  await setOrg(RECENT, { kit_status: 'deleted', kit_status_at: new Date(now - 300 * DAY) });
  await setOrg(SHORT, { kit_status: 'deleted', kit_status_at: new Date(now - 31 * DAY) });
  await setCallSettings(SHORT, { transcript_retention_days: 30 });
  await setOrg(ACTIVE, { kit_status: 'active', kit_status_at: new Date(now - 900 * DAY) });
  r2 = new FakeBlobStore({ id: 'r2' });
  s3 = new FakeBlobStore({ id: 's3' });
  log = new FakeDeletionLog({ now: clock.now });
  credentials = new FakeCredentialResolver();
  carrier = new FakeCarrier({ credentials });
  knowledge = new FakeKnowledgePurge({ now: clock.now });
  await knowledge.addSpace('turbopuffer', { orgId: ORG, generation: 1, fingerprint: 'fp1' }, 2);
  await knowledge.addSpace('turbopuffer', { orgId: OTHER, generation: 1, fingerprint: 'fp1' }, 2);
  sent = [];
});

describe('which organizations are due (briefs Q14)', () => {
  it('lists those the kit deleted longer ago than their transcript retention, by default 1 calendar year', async () => {
    expect(await duePurges(services())).toEqual([ORG, SHORT]);
  });

  it('starts one purge per organization, logged before it commits, with its job in the same transaction', async () => {
    const s = services();
    const id = await startPurge(s, ORG, async (tx, task) => {
      await s.jobs.send(purgeOrgJob, task, { tx, singletonKey: task.orgId });
    });
    expect(id).toMatch(/^del_/);
    expect(await startPurge(s, ORG, async () => {})).toBeNull();
    expect(log.entries()).toHaveLength(1);
    expect(log.entries()[0]?.record).toMatchObject({
      id,
      org_id: ORG,
      subject: 'org',
      subject_id: ORG,
      actor: 'system',
      status: 'running',
    });
    expect(sent).toEqual([{ name: 'orgs.purge', data: { orgId: ORG, deletionId: id }, inTx: true, key: ORG }]);
    expect(await duePurges(s)).toEqual([SHORT]);
    expect(await runningPurges(s)).toEqual([{ orgId: ORG, deletionId: id }]);
  });

  it('starts nothing while the deletion log is down (Q245)', async () => {
    log.setUnavailable(true);
    await expect(startPurge(services(), ORG, async () => {})).rejects.toThrow();
    expect(await deletionOf(ORG)).toBeUndefined();
  });

  it('the nightly sweep starts what is due and queues every running purge again (infra Q2)', async () => {
    const s = services();
    await sweepPurgesJob.run({ name: sweepPurgesJob.name, data: {}, logger: s.logger, services: s } as never);
    expect(sent.filter((x) => x.inTx).map((x) => (x.data as { orgId: string }).orgId)).toEqual([ORG, SHORT]);
    expect(
      sent
        .filter((x) => !x.inTx)
        .map((x) => (x.data as { orgId: string }).orgId)
        .sort(),
    ).toEqual([ORG, SHORT]);
    expect(sweepPurgesJob.schedules[0]?.cron).toBe('47 3 * * *');
  });
});

describe('purging an organization (7.7)', () => {
  async function started(): Promise<string> {
    const id = await startPurge(services(), ORG, async () => {});
    if (id === null) throw new Error('not started');
    return id;
  }

  it('orders each module’s organization tables children first, core last, and keeps orgs, usage and deletions', async () => {
    const s = services();
    // Other modules' rows refer to core's (contacts, agents, numbers), never the other way round.
    expect(PURGE_MODULES.at(-1)).toBe('core');
    expect([...PURGE_MODULES].sort()).toEqual([...MODULE_NAMES].sort());
    const all: string[] = [];
    for (const module of PURGE_MODULES) {
      const tables = await purgeTables(s, module);
      // Each module's list holds its own schema's tables only.
      for (const table of tables) expect(table.startsWith(`${module}.`)).toBe(true);
      all.push(...tables);
      // The purge deletes as the module's platform role, so that role needs DELETE on each of them.
      const refused = await asPlatform(database, module, async (db) => {
        const rows = await sql<{ name: string }>`
          select t as name from unnest(${tables}::text[]) as t
          where not has_table_privilege(${`voice_${module}_platform`}, t, 'DELETE')`.execute(db);
        return rows.rows.map((row) => row.name);
      });
      expect(refused).toEqual([]);
    }
    for (const kept of KEPT_TABLES) expect(all).not.toContain(kept);
    // Payment records stay seven years; the provider's own ID of the organization goes.
    expect(all).not.toContain('billing.invoices');
    expect(all).toContain('billing.provider_customers');
    const at = (name: string) => all.indexOf(name);
    expect(at('calls.turns')).toBeLessThan(at('calls.calls'));
    expect(at('calls.calls')).toBeLessThan(at('core.agents'));
    expect(at('core.phone_numbers')).toBeLessThan(at('core.agents'));
    expect(at('core.phone_numbers')).toBeLessThan(at('core.trunks'));
    expect(at('core.contact_identities')).toBeLessThan(at('core.contacts'));
    expect(all).toContain('knowledge.facts');
    expect(all).toContain('calls.org_settings');
    // Append-only for the organization's role, deleted as the platform, before the appointments it refers to.
    expect(at('appointments.change_requests')).toBeGreaterThanOrEqual(0);
    expect(at('appointments.change_requests')).toBeLessThan(at('appointments.appointments'));
  });

  it('deletes its objects and rows, keeps its usage, scrubs its row and verifies the record', async () => {
    await seedContent(ORG);
    await seedContent(OTHER);
    const deletionId = await started();
    expect(await purgeOrg(services(), { orgId: ORG, deletionId })).toBe('verified');

    expect(knowledge.dropCalls).toEqual([ORG]);
    // The organization's call settings (its backup number) went with the calls module's rows.
    const deleted = { ...SEEDED, calls_org_settings: 1 };
    expect(knowledge.afterPurgeCalls).toEqual([{ orgId: ORG, deleted }]);
    expect(await knowledge.count('turbopuffer', { orgId: ORG, generation: 1, fingerprint: 'fp1' })).toBe(0);
    expect(await knowledge.count('turbopuffer', { orgId: OTHER, generation: 1, fingerprint: 'fp1' })).toBe(2);
    for (const table of [...SEEDED_TABLES, 'calls.org_settings']) expect(await count(table, ORG)).toBe(0);
    expect(await count('billing.usage', ORG)).toBe(1);
    expect(r2.keys().filter((k) => k.startsWith(`orgs/${ORG}/`))).toEqual([]);
    expect(s3.keys().filter((k) => k.startsWith(`orgs/${ORG}/`))).toEqual([]);
    const org = await asPlatform(database, 'core', (db) =>
      db.selectFrom('core.orgs').select('name').where('id', '=', ORG).executeTakeFirst(),
    );
    expect(org).toEqual({ name: ORG });

    // The other organization is untouched.
    for (const table of [...SEEDED_TABLES, 'billing.usage']) expect(await count(table, OTHER)).toBe(1);
    expect(r2.keys().filter((k) => k.startsWith(`orgs/${OTHER}/`))).toHaveLength(2);

    const row = await deletionOf(ORG);
    expect(row?.status).toBe('verified');
    expect(row?.verified_at).not.toBeNull();
    expect(await storesOf(ORG)).toEqual([
      {
        store: 'search_index',
        adapter: 'turbopuffer',
        counts: { index_spaces: 1 },
        verified_at: clock.now().toISOString(),
      },
      { store: 'object_storage', adapter: 'r2', counts: { objects: 2 }, verified_at: clock.now().toISOString() },
      { store: 'object_storage', adapter: 's3', counts: { objects: 2 }, verified_at: clock.now().toISOString() },
      {
        store: 'database',
        adapter: 'postgres',
        counts: deleted,
        verified_at: clock.now().toISOString(),
      },
    ]);
    const statuses = log.entries().map((e) => e.record.status);
    expect(statuses[0]).toBe('running');
    expect(statuses.at(-1)).toBe('verified');
    expect(await runningPurges(services())).toEqual([]);
  });

  it('purges rows that point at others of their table: merged contacts over several batches, nested labels', async () => {
    await asPlatform(database, 'core', async (db) => {
      // The winner first and its loser last, with more than a batch between them, so one batch
      // deletes the winner while the loser still points at it.
      await db.insertInto('core.contacts').values({ id: 'con_purge_winner', org_id: ORG }).execute();
      await sql`insert into core.contacts (id, org_id)
                select 'con_purge_' || lpad(i::text, 5, '0'), ${ORG} from generate_series(1, 1000) i`.execute(db);
      await db
        .insertInto('core.contacts')
        .values({ id: 'con_purge_loser', org_id: ORG, merged_into_id: 'con_purge_winner' })
        .execute();
    });
    await asPlatform(database, 'inbox', async (db) => {
      await db.insertInto('inbox.labels').values({ id: 'lbl_purge_parent', org_id: ORG, name: 'Parent' }).execute();
      await db
        .insertInto('inbox.labels')
        .values({ id: 'lbl_purge_child', org_id: ORG, name: 'Child', parent_id: 'lbl_purge_parent' })
        .execute();
    });
    const deletionId = await started();
    expect(await purgeOrg(services(), { orgId: ORG, deletionId })).toBe('verified');
    expect(await count('core.contacts', ORG)).toBe(0);
    expect(await count('inbox.labels', ORG)).toBe(0);
    expect(knowledge.afterPurgeCalls[0]?.deleted).toMatchObject({ core_contacts: 1002, inbox_labels: 2 });
  });

  it('leaves a Coded store alone: it never held an object and has no settings to reach it with (contracts Q268)', async () => {
    await seedContent(ORG);
    const deletionId = await started();
    // As the real bindings start: S3 is Coded, and every call to it fails until it is made Ready.
    s3.failAlways('auth');
    const coded = services(fakeBinding('storage', ['r2', 's3'], { levels: { s3: 'coded' } }));
    expect(await purgeOrg(coded, { orgId: ORG, deletionId })).toBe('verified');
    expect(r2.keys().filter((k) => k.startsWith(`orgs/${ORG}/`))).toEqual([]);
    const stores = await storesOf(ORG);
    expect(stores.map((store) => `${store.store}:${store.adapter}`)).toEqual([
      'search_index:turbopuffer',
      'object_storage:r2',
      'database:postgres',
    ]);
  });

  it('keeps each store’s counts across a retried attempt when a store fails', async () => {
    await seedContent(ORG);
    const deletionId = await started();
    s3.failNextDeleteOf(`orgs/${ORG}/recordings/call_${ORG}.mp3`);
    await expect(purgeOrg(services(), { orgId: ORG, deletionId })).rejects.toThrow(OrgPurgeIncompleteError);
    const midway = await deletionOf(ORG);
    expect(midway?.status).toBe('running');
    expect(await count('calls.calls', ORG)).toBe(1);

    expect(await purgeOrg(services(), { orgId: ORG, deletionId })).toBe('verified');
    const stores = await storesOf(ORG);
    const s3Store = stores.find((store) => store.adapter === 's3');
    expect(s3Store?.counts).toEqual({ objects: 2 });
    // The index's answer is replaced by the later call's, never summed.
    const index = stores.filter((store) => store.store === 'search_index');
    expect(index.map((store) => store.counts)).toEqual([{ index_spaces: 1 }]);
  });

  it('deletes nothing while an index can’t drop the organization’s spaces', async () => {
    await seedContent(ORG);
    const deletionId = await started();
    knowledge.failIndex('turbopuffer', true);
    await expect(purgeOrg(services(), { orgId: ORG, deletionId })).rejects.toThrow();
    expect(knowledge.afterPurgeCalls).toEqual([]);
    expect(await count('calls.calls', ORG)).toBe(1);
    expect(r2.keys().filter((k) => k.startsWith(`orgs/${ORG}/`))).toHaveLength(2);
  });

  it('releases numbers in the operator’s account, and leaves those in the organization’s own account (Q31)', async () => {
    const own = await credentials.save(
      {
        orgId: ORG,
        vendor: 'twilio',
        accountSid: madeUp('account'),
        apiKeySid: madeUp('key'),
        apiKeySecret: madeUp('key-secret'),
        authToken: madeUp('token'),
      },
      { status: 'valid' },
    );
    const buy = async (credential: Credential, phone: string) => {
      const bound = carrier.bound({ credential });
      const trunk = await bound.ensureTrunk({
        name: `t-${credential.id}`,
        origination: [{ uri: 'sip:o@sip.example.com', priority: 0 }],
        disasterRecoveryUrl: null,
      });
      const { numberId } = await bound.buyNumber(phone as never, trunk, 'https://voice.example.com/hooks/x/sms');
      await asPlatform(database, 'core', (db) =>
        db
          .insertInto('core.phone_numbers')
          .values({
            id: `pn_${numberId}`,
            org_id: ORG,
            e164: phone,
            carrier: carrier.id,
            carrier_number_id: numberId,
            credential_id: credential.id,
            trunk_id: null,
          })
          .execute(),
      );
    };
    await buy(credentials.defaultCredential('twilio'), '+15145550101');
    await buy(own, '+15145550102');
    const deletionId = await started();
    expect(await purgeOrg(services(), { orgId: ORG, deletionId })).toBe('verified');
    expect(carrier.numbers.map((n) => n.e164)).toEqual(['+15145550102']);
    expect(await count('core.phone_numbers', ORG)).toBe(0);
  });

  it('keeps the counts of tables done before a failure, and passes afterPurge the totals', async () => {
    await seedContent(ORG);
    const deletionId = await started();
    const s = services();
    // An attempt that stops after its first table: the log refuses the entry that table's count makes,
    // once the count is committed (the index's and the two object stores' entries come first).
    const append = log.append.bind(log);
    let appends = 0;
    const stopping = {
      ...s,
      domains: {
        ...s.domains,
        deletionLog: {
          append: async (record: Parameters<FakeDeletionLog['append']>[0]) => {
            appends += 1;
            if (appends === 4) throw new Error('stopped by the test');
            return append(record);
          },
        },
      },
    };
    await expect(purgeOrg(stopping, { orgId: ORG, deletionId })).rejects.toThrow('stopped by the test');
    const saved = await storesOf(ORG);
    const first = saved.find((store) => store.store === 'database');
    expect(Object.values(first?.counts ?? {})).toEqual([1]);
    expect(first?.verified_at).toBeNull();
    expect(await count('calls.calls', ORG)).toBe(1);

    expect(await purgeOrg(s, { orgId: ORG, deletionId })).toBe('verified');
    const totals = (await storesOf(ORG)).find((store) => store.store === 'database');
    const deleted = { ...SEEDED, calls_org_settings: 1 };
    expect(totals?.counts).toEqual(deleted);
    expect(knowledge.afterPurgeCalls).toEqual([{ orgId: ORG, deleted }]);
  });

  it('logs the verified record again when a run finds it verified, and leaves any other deletion alone', async () => {
    const deletionId = await started();
    expect(await purgeOrg(services(), { orgId: ORG, deletionId })).toBe('verified');
    const logged = log.entries().length;
    expect(await purgeOrg(services(), { orgId: ORG, deletionId })).toBe('verified');
    expect(log.entries()).toHaveLength(logged + 1);
    expect(await purgeOrg(services(), { orgId: OTHER, deletionId })).toBe('not_running');
  });
});

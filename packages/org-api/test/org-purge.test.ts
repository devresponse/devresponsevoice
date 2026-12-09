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
import { platformDb, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobSender } from '@devresponse/voice-jobs';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { purgeOrgJob, sweepPurgesJob } from '../src/jobs.ts';
import {
  duePurges,
  KEPT_TABLES,
  OrgPurgeIncompleteError,
  purgeOrg,
  purgeTables,
  runningPurges,
  startPurge,
} from '../src/org-purge.ts';
import { ManualClock, madeUp, servicesFor } from './helpers.ts';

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

async function setOrg(id: string, fields: Record<string, unknown>): Promise<void> {
  await withPlatform(database.db, (tx) =>
    platformDb(tx).updateTable('orgs').set(fields).where('id', '=', id).execute(),
  );
}

/** One organization's content in several tables, and its objects in both stores. */
async function seedContent(orgId: string): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    const db = platformDb(tx);
    await db
      .insertInto('agents')
      .values({ id: `agt_${orgId}`, org_id: orgId, name: 'Desk', languages: ['en-CA'] })
      .execute();
    await db
      .insertInto('calls')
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
      .insertInto('call_turns')
      .values({ org_id: orgId, call_id: `call_${orgId}`, seq: 1, speaker: 'agent', text: 'Hello', at_ms: 0 })
      .execute();
    await db
      .insertInto('contacts')
      .values({ id: `con_${orgId}`, org_id: orgId, e164: '+15145550133', name: 'Pat' } as never)
      .execute();
    await db
      .insertInto('usage')
      .values({
        org_id: orgId,
        kind: 'voice_in_seconds',
        quantity: 60,
        call_id: `call_${orgId}`,
        vendor: 'openai',
        paid_by: 'deployment',
      })
      .execute();
  });
  for (const store of [r2, s3]) {
    store.seed(`orgs/${orgId}/recordings/call_${orgId}.mp3`, 'x');
    store.seed(`orgs/${orgId}/files/upl_1/original`, 'y');
  }
}

async function count(table: string, orgId: string): Promise<number> {
  return withPlatform(database.db, async (tx) => {
    const row = await platformDb(tx)
      .selectFrom(table as 'agents')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('org_id', '=', orgId)
      .executeTakeFirstOrThrow();
    return Number(row.n);
  });
}

async function deletionOf(orgId: string) {
  return withPlatform(database.db, (tx) =>
    platformDb(tx).selectFrom('deletions').selectAll().where('org_id', '=', orgId).executeTakeFirst(),
  );
}

beforeEach(async () => {
  await withPlatform(database.db, async (tx) => {
    const db = platformDb(tx);
    for (const table of ['usage', 'call_turns', 'calls', 'contacts', 'agents', 'deletions']) {
      await db
        .deleteFrom(table as 'agents')
        .where('org_id', 'like', 'org_purge_%')
        .execute();
    }
    await db.deleteFrom('phone_numbers').where('org_id', 'like', 'org_purge_%').execute();
    await db.deleteFrom('orgs').where('id', 'like', 'org_purge_%').execute();
  });
  for (const id of [ORG, OTHER, RECENT, SHORT, ACTIVE]) await database.seedOrg(id, { name: `Name of ${id}` });
  const now = clock.now().getTime();
  await setOrg(ORG, { kit_status: 'deleted', kit_status_at: new Date(now - 400 * DAY), backup_number: '+15145550144' });
  await setOrg(OTHER, { kit_status: 'deleted', kit_status_at: new Date(now - 30 * DAY) });
  await setOrg(RECENT, { kit_status: 'deleted', kit_status_at: new Date(now - 300 * DAY) });
  await setOrg(SHORT, {
    kit_status: 'deleted',
    kit_status_at: new Date(now - 31 * DAY),
    transcript_retention_days: 30,
  });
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

  it('orders the catalog’s organization tables children first, and keeps orgs, usage and deletions', async () => {
    const tables = await purgeTables(services());
    for (const kept of KEPT_TABLES) expect(tables).not.toContain(kept);
    const at = (name: string) => tables.indexOf(name);
    expect(at('call_turns')).toBeLessThan(at('calls'));
    expect(at('calls')).toBeLessThan(at('agents'));
    expect(at('phone_numbers')).toBeLessThan(at('agents'));
    expect(at('phone_numbers')).toBeLessThan(at('trunks'));
    expect(tables).toContain('org_facts');
    // Append-only for voice_app, deleted as the platform (W1-APPT), before the appointments it refers to.
    expect(at('appointment_change_requests')).toBeGreaterThanOrEqual(0);
    expect(at('appointment_change_requests')).toBeLessThan(at('appointments'));
    // The purge deletes as the platform role, so it needs DELETE on every one of them.
    const refused = await withPlatform(database.db, async (tx) => {
      const rows = await sql<{ name: string }>`
        select t as name from unnest(${tables}::text[]) as t
        where not has_table_privilege('voice_platform', t, 'DELETE')`.execute(platformDb(tx));
      return rows.rows.map((row) => row.name);
    });
    expect(refused).toEqual([]);
  });

  it('deletes its objects and rows, keeps its usage, scrubs its row and verifies the record', async () => {
    await seedContent(ORG);
    await seedContent(OTHER);
    const deletionId = await started();
    expect(await purgeOrg(services(), { orgId: ORG, deletionId })).toBe('verified');

    expect(knowledge.dropCalls).toEqual([ORG]);
    expect(knowledge.afterPurgeCalls).toEqual([
      { orgId: ORG, deleted: { agents: 1, call_turns: 1, calls: 1, contacts: 1 } },
    ]);
    expect(await knowledge.count('turbopuffer', { orgId: ORG, generation: 1, fingerprint: 'fp1' })).toBe(0);
    expect(await knowledge.count('turbopuffer', { orgId: OTHER, generation: 1, fingerprint: 'fp1' })).toBe(2);
    for (const table of ['agents', 'calls', 'call_turns', 'contacts']) expect(await count(table, ORG)).toBe(0);
    expect(await count('usage', ORG)).toBe(1);
    expect(r2.keys().filter((k) => k.startsWith(`orgs/${ORG}/`))).toEqual([]);
    expect(s3.keys().filter((k) => k.startsWith(`orgs/${ORG}/`))).toEqual([]);
    const org = await withPlatform(database.db, (tx) =>
      platformDb(tx).selectFrom('orgs').select(['name', 'backup_number']).where('id', '=', ORG).executeTakeFirst(),
    );
    expect(org).toEqual({ name: ORG, backup_number: null });

    // The other organization is untouched.
    for (const table of ['agents', 'calls', 'call_turns', 'contacts', 'usage'])
      expect(await count(table, OTHER)).toBe(1);
    expect(r2.keys().filter((k) => k.startsWith(`orgs/${OTHER}/`))).toHaveLength(2);

    const row = await deletionOf(ORG);
    expect(row?.status).toBe('verified');
    expect(row?.verified_at).not.toBeNull();
    expect(row?.stores).toEqual([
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
        counts: { agents: 1, call_turns: 1, calls: 1, contacts: 1 },
        verified_at: clock.now().toISOString(),
      },
    ]);
    const statuses = log.entries().map((e) => e.record.status);
    expect(statuses[0]).toBe('running');
    expect(statuses.at(-1)).toBe('verified');
    expect(await runningPurges(services())).toEqual([]);
  });

  it('leaves a Coded store alone: it never held an object and has no settings to reach it with (contracts Q268)', async () => {
    await seedContent(ORG);
    const deletionId = await started();
    // As the real bindings start: S3 is Coded, and every call to it fails until it is made Ready.
    s3.failAlways('auth');
    const coded = services(fakeBinding('storage', ['r2', 's3'], { levels: { s3: 'coded' } }));
    expect(await purgeOrg(coded, { orgId: ORG, deletionId })).toBe('verified');
    expect(r2.keys().filter((k) => k.startsWith(`orgs/${ORG}/`))).toEqual([]);
    const stores = ((await deletionOf(ORG))?.stores ?? []) as Array<{ store: string; adapter: string }>;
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
    expect(await count('calls', ORG)).toBe(1);

    expect(await purgeOrg(services(), { orgId: ORG, deletionId })).toBe('verified');
    const row = await deletionOf(ORG);
    const s3Store = ((row?.stores ?? []) as Array<{ adapter: string; counts: Record<string, number> }>).find(
      (store) => store.adapter === 's3',
    );
    expect(s3Store?.counts).toEqual({ objects: 2 });
    // The index's answer is replaced by the later call's, never summed.
    const index = ((row?.stores ?? []) as Array<{ store: string; counts: Record<string, number> }>).filter(
      (store) => store.store === 'search_index',
    );
    expect(index.map((store) => store.counts)).toEqual([{ index_spaces: 1 }]);
  });

  it('deletes nothing while an index can’t drop the organization’s spaces', async () => {
    await seedContent(ORG);
    const deletionId = await started();
    knowledge.failIndex('turbopuffer', true);
    await expect(purgeOrg(services(), { orgId: ORG, deletionId })).rejects.toThrow();
    expect(knowledge.afterPurgeCalls).toEqual([]);
    expect(await count('calls', ORG)).toBe(1);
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
      await withPlatform(database.db, (tx) =>
        platformDb(tx)
          .insertInto('phone_numbers')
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
    expect(await count('phone_numbers', ORG)).toBe(0);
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
    const midway = await deletionOf(ORG);
    const saved = (midway?.stores ?? []) as Array<{
      store: string;
      counts: Record<string, number>;
      verified_at: string | null;
    }>;
    const first = saved.find((store) => store.store === 'database');
    expect(Object.values(first?.counts ?? {})).toEqual([1]);
    expect(first?.verified_at).toBeNull();
    expect(await count('calls', ORG)).toBe(1);

    expect(await purgeOrg(s, { orgId: ORG, deletionId })).toBe('verified');
    const row = await deletionOf(ORG);
    const totals = ((row?.stores ?? []) as Array<{ store: string; counts: Record<string, number> }>).find(
      (store) => store.store === 'database',
    );
    expect(totals?.counts).toEqual({ agents: 1, call_turns: 1, calls: 1, contacts: 1 });
    expect(knowledge.afterPurgeCalls).toEqual([
      { orgId: ORG, deleted: { agents: 1, call_turns: 1, calls: 1, contacts: 1 } },
    ]);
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

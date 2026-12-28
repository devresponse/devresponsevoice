// The operator's usage, jobs, calls, audit and health (10.4; 13.4; briefs QUESTIONS.md Q10 to Q12),
// the heartbeat, and the nightly retention purge (12; briefs Q14).

import type { KitCaller } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeBlobStore, FakeCallCommands, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobRecord } from '@devresponse/voice-jobs';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { createHeartbeat, HEARTBEAT_SEEN_WITHIN_MS } from '../src/heartbeat.ts';
import { purgeRetentionJob } from '../src/jobs.ts';
import { purgeExpired } from '../src/retention.ts';
import type { OrgApiDatabase } from '../src/tables.ts';
import { caller, OPERATOR, type TestApi, testApi } from './api-harness.ts';
import { ManualClock, memoryLogger, servicesFor } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_ops_a';
const OTHER = 'org_ops_b';
const clock = new ManualClock();
const NOW = clock.now();

const CALLERS: Record<string, KitCaller> = {
  reader: caller(['voice.ops.read'], OPERATOR, NOW),
  operator: caller(['voice.ops.read', 'voice.ops.manage'], OPERATOR, NOW),
  member: caller(['voice.calls.read', 'voice.billing.read'], ORG, NOW),
};

const JOB_ID = '6f1c1d8e-0b5e-4f37-9a52-0d1c4f2b7a10';

function jobRecord(status: JobRecord['status']): JobRecord {
  return {
    id: JOB_ID,
    name: 'greetings.convert',
    orgId: ORG,
    status,
    attempts: 3,
    lastError: status === 'failed' ? 'GreetingRetryError' : null,
    createdAt: new Date('2026-12-09T08:00:00Z'),
    updatedAt: new Date('2026-12-09T08:05:00Z'),
  };
}

let commands: FakeCallCommands;
let r2: FakeBlobStore;
let s3: FakeBlobStore;
let adapters: FakeAdapterLookup;
let job: JobRecord | null;
let api: TestApi;

async function seedCall(
  id: string,
  orgId: string,
  startedAt: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await withOrg(database.db, orgId, (tx) =>
    orgDb(tx)
      .insertInto('calls')
      .values({
        id,
        org_id: orgId,
        agent_id: `agt_${orgId}`,
        direction: 'inbound',
        from_number: '+15145550122',
        to_number: '+15145550111',
        engine: 'gpt-live',
        carrier: 'twilio',
        status: 'ended',
        started_at: new Date(startedAt),
        ended_at: new Date(startedAt),
        ...extra,
      } as never)
      .execute(),
  );
}

beforeEach(async () => {
  await withPlatform(database.db, async (tx) => {
    const db = platformDb(tx);
    await db.deleteFrom('usage').where('org_id', 'like', 'org_ops_%').execute();
    await db.deleteFrom('audit_log').where('org_id', 'like', 'org_ops_%').execute();
    await db.deleteFrom('call_state').where('org_id', 'like', 'org_ops_%').execute();
    await db.deleteFrom('calls').where('org_id', 'like', 'org_ops_%').execute();
    await db.deleteFrom('agents').where('org_id', 'like', 'org_ops_%').execute();
    await db.deleteFrom('orgs').where('id', 'like', 'org_ops_%').execute();
    await platformDb<OrgApiDatabase>(tx).deleteFrom('org_api_copies').where('id', 'like', 'copy_ops_%').execute();
  });
  await database.seedOrg(ORG, { name: 'Acme', timezone: 'America/Toronto' });
  await database.seedOrg(OTHER, { name: 'Beta', timezone: 'UTC' });
  for (const orgId of [ORG, OTHER]) {
    await withOrg(database.db, orgId, (tx) =>
      orgDb(tx)
        .insertInto('agents')
        .values({ id: `agt_${orgId}`, org_id: orgId, name: 'Desk', languages: ['en-CA'] })
        .execute(),
    );
  }
  commands = new FakeCallCommands();
  r2 = new FakeBlobStore({ id: 'r2' });
  s3 = new FakeBlobStore({ id: 's3' });
  adapters = new FakeAdapterLookup({
    bindings: [fakeBinding('storage', ['r2', 's3'])],
    adapters: { storage: { r2: () => r2, s3: () => s3 } },
  });
  job = jobRecord('failed');
  const jobs = {
    send: async () => null,
    metrics: async () => [
      { name: 'greetings.convert', ready: 4, deferred: 1, active: 0, failed: 2, oldestReadySeconds: 12 },
      { name: 'orgs.sync', ready: 0, deferred: 0, active: 1, failed: 0, oldestReadySeconds: null },
    ],
    list: async (options: { status?: string }) => ({
      items: job !== null && (options.status === undefined || options.status === job.status) ? [job] : [],
      next: null,
    }),
    get: async (id: string) => (id === JOB_ID ? job : null),
    retry: async () => {
      if (job?.status !== 'failed') return false;
      job = { ...job, status: 'retry' };
      return true;
    },
    cancel: async () => {
      if (job === null || !['created', 'retry', 'active'].includes(job.status)) return false;
      job = { ...job, status: 'cancelled' };
      return true;
    },
  };
  api = testApi(database, clock, CALLERS, { calls: commands }, { adapters, jobs: jobs as never });
});

describe('/v1/ops', () => {
  it('lists calls across organizations, live ones by status, and refuses an organization’s token', async () => {
    await seedCall('call_ops_1', ORG, '2026-12-08T10:00:00Z', { archived_at: NOW });
    await seedCall('call_ops_2', OTHER, '2026-12-09T08:00:00Z', {
      status: 'bridging',
      ended_at: null,
      answered_at: NOW,
    });
    expect((await api.call('GET', '/v1/ops/calls', 'member')).status).toBe(403);
    const all = await api.call('GET', '/v1/ops/calls', 'reader');
    expect(all.status).toBe(200);
    expect(all.body.items.map((c: { id: string; org_id: string }) => [c.id, c.org_id])).toEqual([
      ['call_ops_2', OTHER],
      ['call_ops_1', ORG],
    ]);
    const live = await api.call('GET', '/v1/ops/calls?status=in_progress', 'reader');
    expect(live.body.items.map((c: { id: string }) => c.id)).toEqual(['call_ops_2']);
    const one = await api.call(`GET`, `/v1/ops/calls?org=${ORG}`, 'reader');
    expect(one.body.items.map((c: { id: string }) => c.id)).toEqual(['call_ops_1']);
  });

  it('hangs up a live call through the runner’s commands, 409 once ended, 404 when unknown (Q12)', async () => {
    await seedCall('call_ops_live', ORG, '2026-12-09T08:00:00Z', {
      status: 'in_progress',
      ended_at: null,
      answered_at: NOW,
    });
    await seedCall('call_ops_done', ORG, '2026-12-09T07:00:00Z');
    expect((await api.call('POST', '/v1/ops/calls/call_ops_live/hangup', 'reader', { reason: 'abuse' })).status).toBe(
      403,
    );
    const res = await api.call('POST', '/v1/ops/calls/call_ops_live/hangup', 'operator', { reason: 'abuse' });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'accepted' });
    expect(commands.commands(ORG, 'call_ops_live').map((c) => c.payload)).toEqual([
      { kind: 'end', reason: 'Ended by DevResponse staff: abuse' },
    ]);
    expect((await api.call('POST', '/v1/ops/calls/call_ops_done/hangup', 'operator', { reason: 'x' })).status).toBe(
      409,
    );
    expect((await api.call('POST', '/v1/ops/calls/call_nobody/hangup', 'operator', { reason: 'x' })).status).toBe(404);
  });

  it('lists, retries and cancels jobs', async () => {
    const list = await api.call('GET', '/v1/ops/jobs?status=failed', 'reader');
    expect(list.body.items).toEqual([
      {
        id: JOB_ID,
        name: 'greetings.convert',
        org_id: ORG,
        status: 'failed',
        attempts: 3,
        last_error: 'GreetingRetryError',
        created_at: '2026-12-09T08:00:00.000Z',
        updated_at: '2026-12-09T08:05:00.000Z',
      },
    ]);
    expect((await api.call('POST', `/v1/ops/jobs/${JOB_ID}/cancel`, 'operator')).status).toBe(409);
    const retried = await api.call('POST', `/v1/ops/jobs/${JOB_ID}/retry`, 'operator');
    expect(retried.status).toBe(200);
    expect(retried.body.status).toBe('retry');
    expect((await api.call('POST', `/v1/ops/jobs/${JOB_ID}/retry`, 'operator')).status).toBe(409);
    expect((await api.call('POST', `/v1/ops/jobs/${JOB_ID}/cancel`, 'operator')).body.status).toBe('cancelled');
    expect((await api.call('POST', '/v1/ops/jobs/00000000-0000-4000-8000-000000000000/retry', 'operator')).status).toBe(
      404,
    );
  });

  it('sums usage per organization in each one’s own month', async () => {
    const use = (orgId: string, at: string, quantity: number, paidBy: 'org' | 'deployment' = 'deployment') =>
      withOrg(database.db, orgId, (tx) =>
        orgDb(tx)
          .insertInto('usage')
          .values({
            org_id: orgId,
            kind: 'voice_in_seconds',
            quantity,
            vendor: 'openai',
            paid_by: paidBy,
            at: new Date(at),
          })
          .execute(),
      );
    await use(ORG, '2026-12-01T03:00:00Z', 30); // November in Toronto
    await use(ORG, '2026-12-02T03:00:00Z', 60);
    await use(OTHER, '2026-12-01T03:00:00Z', 7, 'org'); // December in UTC
    const res = await api.call('GET', '/v1/ops/usage?period=2026-12', 'reader');
    expect(res.body).toEqual({
      period: '2026-12',
      lines: [
        { org_id: ORG, vendor: 'openai', kind: 'voice_in_seconds', paid_by: 'deployment', quantity: 60 },
        { org_id: OTHER, vendor: 'openai', kind: 'voice_in_seconds', paid_by: 'org', quantity: 7 },
      ],
    });
    const paid = await api.call('GET', '/v1/ops/usage?period=2026-12&paid_by=org', 'reader');
    expect(paid.body.lines.map((l: { org_id: string }) => l.org_id)).toEqual([OTHER]);
    expect((await api.call('GET', '/v1/ops/usage', 'reader')).body.period).toBe('2026-12');
  });

  it('lists the audit log across organizations, by actor and organization', async () => {
    await withPlatform(database.db, (tx) =>
      platformDb(tx)
        .insertInto('audit_log')
        .values([
          {
            org_id: ORG,
            actor: 'usr_a',
            actor_source: 'session:s',
            method: 'PATCH',
            route: '/v1/org',
            target_id: null,
            status: 200,
          },
          {
            org_id: OTHER,
            actor: 'usr_staff',
            actor_source: 'session:s',
            method: 'POST',
            route: '/v1/ops/orgs/{id}/suspend',
            target_id: OTHER,
            status: 200,
          },
        ])
        .execute(),
    );
    const byActor = await api.call('GET', '/v1/ops/audit?actor=usr_staff', 'reader');
    expect(byActor.body.items.map((e: { org_id: string }) => e.org_id)).toEqual([OTHER]);
    const byOrg = await api.call(`GET`, `/v1/ops/audit?org=${ORG}`, 'reader');
    expect(byOrg.body.items.map((e: { user_id: string }) => e.user_id)).toEqual(['usr_a']);
  });

  it('reports the copies seen lately, the call leases and the queue depth (Q11)', async () => {
    const beat = (id: string, role: 'edge' | 'runner') =>
      createHeartbeat({
        db: database.db,
        copy: { role, runtime: 'bun', version: 'v1' },
        now: clock.now,
        logger: memoryLogger().logger,
        id,
      });
    const edge = beat('copy_ops_edge', 'edge');
    const old = beat('copy_ops_old', 'runner');
    await old.beat();
    clock.advance(HEARTBEAT_SEEN_WITHIN_MS + 1);
    await edge.beat();
    await seedCall('call_ops_held', ORG, '2026-12-09T08:00:00Z', { ended_at: null, status: 'in_progress' });
    await seedCall('call_ops_lapsed', ORG, '2026-12-09T08:00:00Z', { ended_at: null, status: 'in_progress' });
    await withOrg(database.db, ORG, (tx) =>
      orgDb(tx)
        .insertInto('call_state')
        .values([
          {
            call_id: 'call_ops_held',
            org_id: ORG,
            holder: 'copy_a',
            lease_until: new Date(clock.now().getTime() + 10_000),
          },
          {
            call_id: 'call_ops_lapsed',
            org_id: ORG,
            holder: 'copy_b',
            lease_until: new Date(clock.now().getTime() - 10_000),
          },
        ])
        .execute(),
    );
    const res = await api.call('GET', '/v1/ops/health', 'reader');
    expect(res.status).toBe(200);
    expect(res.body.copies.filter((c: { id: string }) => c.id.startsWith('copy_ops_'))).toEqual([
      {
        id: 'copy_ops_edge',
        role: 'edge',
        runtime: 'bun',
        version: 'v1',
        started_at: clock.now().toISOString(),
        last_seen_at: clock.now().toISOString(),
      },
    ]);
    expect(res.body.leases.held).toBeGreaterThanOrEqual(1);
    expect(res.body.leases.lapsed).toBeGreaterThanOrEqual(1);
    expect(res.body.queue_depth).toEqual({ 'greetings.convert': 4, 'orgs.sync': 0 });
    await edge.stop();
    const after = await api.call('GET', '/v1/ops/health', 'reader');
    expect(after.body.copies.filter((c: { id: string }) => c.id.startsWith('copy_ops_'))).toEqual([]);
  });
});

describe('retention.purge', () => {
  it('purges recordings, turns and summaries by each organization’s settings, and usage past 7 years', async () => {
    await withPlatform(database.db, (tx) =>
      platformDb(tx)
        .updateTable('orgs')
        .set({ recording_retention_days: 30, transcript_retention_days: 60 })
        .where('id', '=', OTHER)
        .execute(),
    );
    const key = (id: string) => `orgs/x/recordings/${id}.mp3`;
    const stored = async (id: string) => {
      await r2.put(key(id), new Blob([new Uint8Array([1])]).stream());
      await s3.put(key(id), new Blob([new Uint8Array([1])]).stream());
    };
    // ORG keeps the defaults: recordings 90 days, transcripts 1 year.
    for (const [id, orgId, startedAt] of [
      ['call_ops_old', ORG, '2025-11-01T00:00:00Z'],
      ['call_ops_mid', ORG, '2026-08-01T00:00:00Z'],
      ['call_ops_new', ORG, '2026-12-01T00:00:00Z'],
      ['call_ops_b40', OTHER, '2026-10-30T00:00:00Z'],
    ] as const) {
      await stored(id);
      await seedCall(id, orgId, startedAt, { recording_key: key(id), summary: 'Summary' });
      await withOrg(database.db, orgId, (tx) =>
        orgDb(tx)
          .insertInto('call_turns')
          .values({ org_id: orgId, call_id: id, seq: 1, speaker: 'agent', text: 'Hi', at_ms: 0 })
          .execute(),
      );
    }
    await withOrg(database.db, ORG, (tx) =>
      orgDb(tx)
        .insertInto('usage')
        .values([
          {
            org_id: ORG,
            kind: 'sms',
            quantity: 1,
            vendor: 'twilio',
            paid_by: 'deployment',
            at: new Date('2019-12-01T00:00:00Z'),
          },
          {
            org_id: ORG,
            kind: 'sms',
            quantity: 2,
            vendor: 'twilio',
            paid_by: 'deployment',
            at: new Date('2020-01-01T00:00:00Z'),
          },
        ])
        .execute(),
    );
    const services = { ...servicesFor(database, { now: clock.now, adapters }) };
    const counts = await purgeExpired(services);
    expect(counts).toMatchObject({ recordings: 3, recordingsKept: 0, turns: 1, summaries: 1 });
    expect(counts.usage).toBeGreaterThanOrEqual(1);
    const calls = await withPlatform(database.db, (tx) =>
      platformDb(tx)
        .selectFrom('calls')
        .select(['id', 'recording_key', 'summary'])
        .where('org_id', 'like', 'org_ops_%')
        .orderBy('id')
        .execute(),
    );
    expect(calls).toEqual([
      { id: 'call_ops_b40', recording_key: null, summary: 'Summary' },
      { id: 'call_ops_mid', recording_key: null, summary: 'Summary' },
      { id: 'call_ops_new', recording_key: key('call_ops_new'), summary: 'Summary' },
      { id: 'call_ops_old', recording_key: null, summary: null },
    ]);
    expect(await r2.head(key('call_ops_old'))).toBeNull();
    expect(await s3.head(key('call_ops_mid'))).toBeNull();
    expect(await r2.head(key('call_ops_new'))).not.toBeNull();
    const usage = await withOrg(database.db, ORG, (tx) => orgDb(tx).selectFrom('usage').select('quantity').execute());
    expect(usage).toEqual([{ quantity: '2' }]);
    expect(purgeRetentionJob.schedules).toEqual([{ cron: '17 3 * * *', tz: 'UTC', data: {} }]);
  });

  it('keeps a recording a store could not delete, and logs it for the operator', async () => {
    await r2.put('orgs/x/recordings/k.mp3', new Blob([new Uint8Array([1])]).stream());
    await seedCall('call_ops_old', ORG, '2025-11-01T00:00:00Z', { recording_key: 'orgs/x/recordings/k.mp3' });
    const failing = new FakeAdapterLookup({
      bindings: [fakeBinding('storage', ['r2', 's3'])],
      adapters: {
        storage: {
          r2: () => r2,
          s3: () =>
            Object.assign(Object.create(s3), {
              delete: async () => {
                throw new Error('down');
              },
            }),
        },
      },
    });
    const log = memoryLogger();
    const counts = await purgeExpired(servicesFor(database, { now: clock.now, adapters: failing, logger: log.logger }));
    expect(counts).toMatchObject({ recordings: 0, recordingsKept: 1 });
    const row = await withOrg(database.db, ORG, (tx) =>
      orgDb(tx).selectFrom('calls').select('recording_key').where('id', '=', 'call_ops_old').executeTakeFirstOrThrow(),
    );
    expect(row.recording_key).toBe('orgs/x/recordings/k.mp3');
    expect(log.lines.map((line) => line.msg ?? line.message)).toContain(
      'retention purge left recordings a store could not delete: they are tried again tomorrow',
    );
  });
});

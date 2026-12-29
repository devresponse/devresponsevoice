// The operator's usage, jobs, audit and health (10.4; 13.4; briefs QUESTIONS.md Q10 and Q11), the
// heartbeat, and the nightly retention purge of usage (12; briefs Q14). The operator's calls, the
// hang-up and the purge of call content moved to modules/calls/history.

import type { KitCaller } from '@devresponse/voice-contracts';
import { sendNothing, useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobRecord } from '@devresponse/voice-jobs';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { createHeartbeat, HEARTBEAT_SEEN_WITHIN_MS } from '../src/heartbeat.ts';
import { purgeRetentionJob } from '../src/jobs.ts';
import { purgeExpired } from '../src/retention.ts';
import { caller, OPERATOR, type TestApi, testApi } from './api-harness.ts';
import { asOrg, asPlatform, ManualClock, memoryLogger, servicesFor } from './helpers.ts';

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

let job: JobRecord | null;
let api: TestApi;
let used = 0;

async function seedCall(id: string, orgId: string, startedAt: string, extra: Record<string, unknown> = {}) {
  await asOrg(database, orgId, 'calls', (db) =>
    db
      .insertInto('calls.calls')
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

async function use(
  orgId: string,
  at: string,
  quantity: number,
  options: { paidBy?: 'org' | 'deployment'; kind?: 'voice_in_seconds' | 'sms_segments' } = {},
) {
  used += 1;
  const kind = options.kind ?? 'voice_in_seconds';
  await asOrg(database, orgId, 'billing', (db) =>
    db
      .insertInto('billing.usage')
      .values({
        org_id: orgId,
        kind,
        quantity: String(quantity),
        source_module: 'calls',
        source_id: `src_ops_${used}`,
        vendor: kind === 'sms_segments' ? 'twilio' : 'openai',
        paid_by: options.paidBy ?? 'deployment',
        at: new Date(at),
      })
      .execute(),
  );
}

beforeEach(async () => {
  await asPlatform(database, 'billing', (db) =>
    db.deleteFrom('billing.usage').where('org_id', 'like', 'org_ops_%').execute(),
  );
  await asPlatform(database, 'calls', (db) =>
    db.deleteFrom('calls.calls').where('org_id', 'like', 'org_ops_%').execute(),
  );
  await asPlatform(database, 'ops', (db) => db.deleteFrom('ops.instances').where('id', 'like', 'copy_ops_%').execute());
  await asPlatform(database, 'core', async (db) => {
    await db.deleteFrom('core.audit_log').where('org_id', 'like', 'org_ops_%').execute();
    await db.deleteFrom('core.agents').where('org_id', 'like', 'org_ops_%').execute();
    await db.deleteFrom('core.orgs').where('id', 'like', 'org_ops_%').execute();
  });
  await database.seedOrg(ORG, { name: 'Acme', timezone: 'America/Toronto' });
  await database.seedOrg(OTHER, { name: 'Beta', timezone: 'UTC' });
  for (const orgId of [ORG, OTHER]) {
    await asOrg(database, orgId, 'core', (db) =>
      db
        .insertInto('core.agents')
        .values({ id: `agt_${orgId}`, org_id: orgId, name: 'Desk', languages: ['en-CA'] })
        .execute(),
    );
  }
  job = jobRecord('failed');
  const jobs = {
    send: sendNothing(),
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
  api = testApi(database, clock, CALLERS, {}, { jobs: jobs as never });
});

describe('/v1/ops', () => {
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
    await use(ORG, '2026-12-01T03:00:00Z', 30); // November in Toronto
    await use(ORG, '2026-12-02T03:00:00Z', 60);
    await use(OTHER, '2026-12-01T03:00:00Z', 7, { paidBy: 'org' }); // December in UTC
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
    await asPlatform(database, 'core', (db) =>
      db
        .insertInto('core.audit_log')
        .values([
          {
            org_id: ORG,
            actor: 'usr_a',
            actor_source: 'session:s',
            module: 'core',
            method: 'PATCH',
            route: '/v1/org',
            target_id: null,
            status: 200,
          },
          {
            org_id: OTHER,
            actor: 'usr_staff',
            actor_source: 'session:s',
            module: 'core',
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
    await asOrg(database, ORG, 'calls', (db) =>
      db
        .insertInto('calls.state')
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
  it('purges usage past 7 years, for every organization at once', async () => {
    await use(ORG, '2019-12-01T00:00:00Z', 1, { kind: 'sms_segments' });
    await use(ORG, '2020-01-01T00:00:00Z', 2, { kind: 'sms_segments' });
    await use(OTHER, '2019-11-01T00:00:00Z', 3);
    const counts = await purgeExpired(servicesFor(database, { now: clock.now }));
    expect(counts.usage).toBeGreaterThanOrEqual(2);
    const usage = await asPlatform(database, 'billing', (db) =>
      db.selectFrom('billing.usage').select('quantity').where('org_id', 'like', 'org_ops_%').execute(),
    );
    expect(usage).toEqual([{ quantity: '2' }]);
    expect(purgeRetentionJob.schedules).toEqual([{ cron: '17 3 * * *', tz: 'UTC', data: {} }]);
  });
});

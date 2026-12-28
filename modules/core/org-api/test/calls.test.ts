// `/v1/calls`, `/v1/usage` and `/v1/audit` (10.4; 12; contracts Q252; briefs QUESTIONS.md Q10): newest
// first with archived calls left out, details with turns and legs, recordings from the store that
// holds them, archive, delete for good with usage kept, usage per month in the organization's time
// zone, the audit log with the operator's access, and one organization kept from another.

import type { KitCaller } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeBlobStore, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobSender } from '@devresponse/voice-jobs';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { apiStatus, monthAt } from '../src/index.ts';
import { deleteRecordingJob } from '../src/jobs.ts';
import { caller, type TestApi, testApi } from './api-harness.ts';
import { ManualClock, servicesFor } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_calls_a';
const OTHER = 'org_calls_b';
const clock = new ManualClock();
const NOW = clock.now();
const AGENT = 'agt_calls_a';

const CALLERS: Record<string, KitCaller> = {
  reader: caller(['voice.calls.read'], ORG, NOW),
  manager: caller(['voice.calls.manage'], ORG, NOW),
  deleter: caller(['voice.calls.read', 'voice.agents.manage'], ORG, NOW),
  billing: caller(['voice.billing.read'], ORG, NOW),
  owner: caller(['voice.credentials.manage'], ORG, NOW),
  other: caller(['voice.calls.read', 'voice.agents.manage', 'voice.calls.manage', 'voice.billing.read'], OTHER, NOW),
};

let r2: FakeBlobStore;
let s3: FakeBlobStore;
let api: TestApi;
let sent: Array<{ name: string; data: unknown; inTx: boolean }>;

interface CallSeed {
  id: string;
  startedAt: string;
  orgId?: string;
  status?: string;
  endedAt?: string | null;
  recordingKey?: string | null;
  outcome?: string;
}

async function seedCall(seed: CallSeed): Promise<void> {
  const orgId = seed.orgId ?? ORG;
  await withOrg(database.db, orgId, (tx) =>
    orgDb(tx)
      .insertInto('calls')
      .values({
        id: seed.id,
        org_id: orgId,
        agent_id: orgId === ORG ? AGENT : 'agt_calls_b',
        direction: 'inbound',
        from_number: '+15145550122',
        to_number: '+15145550111',
        engine: 'gpt-live',
        carrier: 'twilio',
        status: seed.status ?? 'ended',
        outcome: seed.outcome ?? 'answered',
        started_at: new Date(seed.startedAt),
        answered_at: new Date(seed.startedAt),
        ended_at:
          seed.endedAt === undefined ? new Date(seed.startedAt) : seed.endedAt === null ? null : new Date(seed.endedAt),
        billed_seconds: 60,
        recording_key: seed.recordingKey ?? null,
        summary: 'Booked a cleaning.',
      })
      .execute(),
  );
}

beforeEach(async () => {
  await withPlatform(database.db, async (tx) => {
    const db = platformDb(tx);
    await db.deleteFrom('usage').where('org_id', 'like', 'org_calls_%').execute();
    await db.deleteFrom('audit_log').where('org_id', 'like', 'org_calls_%').execute();
    await db.deleteFrom('calls').where('org_id', 'like', 'org_calls_%').execute();
    await db.deleteFrom('agents').where('org_id', 'like', 'org_calls_%').execute();
    await db.deleteFrom('orgs').where('id', 'like', 'org_calls_%').execute();
  });
  await database.seedOrg(ORG, { name: 'Acme', timezone: 'America/Toronto' });
  await database.seedOrg(OTHER, { name: 'Beta' });
  for (const [orgId, id] of [
    [ORG, AGENT],
    [OTHER, 'agt_calls_b'],
  ] as const) {
    await withOrg(database.db, orgId, (tx) =>
      orgDb(tx)
        .insertInto('agents')
        .values({ id, org_id: orgId, name: 'Desk', languages: ['en-CA'] })
        .execute(),
    );
  }
  r2 = new FakeBlobStore({ id: 'r2' });
  s3 = new FakeBlobStore({ id: 's3' });
  const adapters = new FakeAdapterLookup({
    bindings: [fakeBinding('storage', ['r2', 's3'])],
    adapters: { storage: { r2: () => r2, s3: () => s3 } },
  });
  sent = [];
  const send: JobSender = async (definition, data, options) => {
    sent.push({ name: definition.name, data, inTx: options?.tx !== undefined });
    return 'job_1';
  };
  api = testApi(database, clock, CALLERS, {}, { adapters, jobs: servicesFor(database, { send }).jobs });
});

describe('/v1/calls', () => {
  it('lists newest first, pages, filters, and leaves archived calls out by default (Q252)', async () => {
    await seedCall({ id: 'call_calls_1', startedAt: '2026-12-01T10:00:00Z' });
    await seedCall({ id: 'call_calls_2', startedAt: '2026-12-02T10:00:00Z', outcome: 'voicemail' });
    await seedCall({ id: 'call_calls_3', startedAt: '2026-12-03T10:00:00Z' });
    await seedCall({ id: 'call_calls_9', startedAt: '2026-12-04T10:00:00Z', orgId: OTHER });
    const first = await api.call('GET', '/v1/calls?limit=2', 'reader');
    expect(first.status).toBe(200);
    expect(first.body.items.map((c: { id: string }) => c.id)).toEqual(['call_calls_3', 'call_calls_2']);
    const second = await api.call('GET', `/v1/calls?limit=2&cursor=${first.body.next_cursor}`, 'reader');
    expect(second.body.items.map((c: { id: string }) => c.id)).toEqual(['call_calls_1']);
    expect(second.body.next_cursor).toBeNull();
    const voicemail = await api.call('GET', '/v1/calls?outcome=voicemail&direction=inbound', 'reader');
    expect(voicemail.body.items.map((c: { id: string }) => c.id)).toEqual(['call_calls_2']);
    expect((await api.call('GET', '/v1/calls?direction=outbound', 'reader')).body.items).toEqual([]);
    expect((await api.call('POST', '/v1/calls/call_calls_1/archive', 'reader')).status).toBe(403);
    const archived = await api.call('POST', '/v1/calls/call_calls_1/archive', 'manager');
    expect(archived.status).toBe(200);
    expect(archived.body.archived_at).toBe(NOW.toISOString());
    const again = await api.call('POST', '/v1/calls/call_calls_1/archive', 'manager');
    expect(again.body.archived_at).toBe(NOW.toISOString());
    const rest = await api.call('GET', '/v1/calls', 'reader');
    expect(rest.body.items.map((c: { id: string }) => c.id)).toEqual(['call_calls_3', 'call_calls_2']);
    const only = await api.call('GET', '/v1/calls?archived=true', 'reader');
    expect(only.body.items.map((c: { id: string }) => c.id)).toEqual(['call_calls_1']);
  });

  it('shows a call with its turns and legs, and never another organization’s', async () => {
    await seedCall({ id: 'call_calls_1', startedAt: '2026-12-01T10:00:00Z' });
    await withOrg(database.db, ORG, async (tx) => {
      await orgDb(tx)
        .insertInto('call_turns')
        .values([
          { org_id: ORG, call_id: 'call_calls_1', seq: 1, speaker: 'agent', text: 'Hello', at_ms: 0 },
          { org_id: ORG, call_id: 'call_calls_1', seq: 2, speaker: 'caller', text: 'Hi', at_ms: 1200 },
        ])
        .execute();
      await orgDb(tx)
        .insertInto('call_attempt_legs')
        .values({
          id: 'leg_calls_1',
          org_id: ORG,
          call_id: 'call_calls_1',
          seq: 1,
          route: 'in',
          started_at: new Date('2026-12-01T10:00:00Z'),
        })
        .execute();
    });
    const res = await api.call('GET', '/v1/calls/call_calls_1', 'reader');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: 'call_calls_1',
      from: '+15145550122',
      to: '+15145550111',
      status: 'ended',
      has_recording: false,
      archived_at: null,
      turns: [
        { seq: 1, speaker: 'agent', text: 'Hello', at_ms: 0 },
        { seq: 2, speaker: 'caller', text: 'Hi', at_ms: 1200 },
      ],
      legs: [{ route: 'in', failure_class: null, detail: null, at: '2026-12-01T10:00:00.000Z' }],
    });
    expect((await api.call('GET', '/v1/calls/call_calls_1', 'other')).status).toBe(404);
    expect((await api.call('GET', '/v1/calls', 'other')).body.items).toEqual([]);
    expect((await api.call('POST', '/v1/calls/call_calls_1/archive', 'other')).status).toBe(404);
    expect((await api.call('DELETE', '/v1/calls/call_calls_1', 'other')).status).toBe(404);
  });

  it('redirects to a signed URL from the store that holds the recording', async () => {
    const key = `orgs/${ORG}/recordings/call_calls_1.mp3`;
    await s3.put(key, new Blob([new Uint8Array([1, 2, 3])]).stream(), { contentType: 'audio/mpeg' });
    await seedCall({ id: 'call_calls_1', startedAt: '2026-12-01T10:00:00Z', recordingKey: key });
    await seedCall({ id: 'call_calls_2', startedAt: '2026-12-01T11:00:00Z' });
    const res = await api.call('GET', '/v1/calls/call_calls_1/recording', 'reader');
    expect(res.status).toBe(302);
    expect(res.location).toBe(await s3.signGet(key, 300));
    expect((await api.call('GET', '/v1/calls/call_calls_2/recording', 'reader')).status).toBe(404);
    expect((await api.call('GET', '/v1/calls/call_calls_1/recording', 'other')).status).toBe(404);
  });

  it('answers the signed URL and its expiry as JSON when asked with Accept: application/json (10.4 "Files")', async () => {
    const key = `orgs/${ORG}/recordings/call_calls_1.mp3`;
    await s3.put(key, new Blob([new Uint8Array([1, 2, 3])]).stream(), { contentType: 'audio/mpeg' });
    await seedCall({ id: 'call_calls_1', startedAt: '2026-12-01T10:00:00Z', recordingKey: key });
    await seedCall({ id: 'call_calls_2', startedAt: '2026-12-01T11:00:00Z' });
    const json = { accept: 'application/json' };
    const res = await api.call('GET', '/v1/calls/call_calls_1/recording', 'reader', undefined, json);
    const expiresAt = new Date((Math.floor(clock.now().getTime() / 1000) + 300) * 1000).toISOString();
    expect([res.status, res.location, res.body]).toEqual([
      200,
      null,
      { url: await s3.signGet(key, 300), expires_at: expiresAt },
    ]);
    expect((await api.call('GET', '/v1/calls/call_calls_2/recording', 'reader', undefined, json)).status).toBe(404);
    expect((await api.call('GET', '/v1/calls/call_calls_1/recording', 'other', undefined, json)).status).toBe(404);
  });

  it('deletes a call for good with its turns, queues its recording’s deletion, keeps its usage, and refuses one in progress', async () => {
    const key = `orgs/${ORG}/recordings/call_calls_1.mp3`;
    await r2.put(key, new Blob([new Uint8Array([1])]).stream());
    await s3.put(key, new Blob([new Uint8Array([1])]).stream());
    await seedCall({ id: 'call_calls_1', startedAt: '2026-12-01T10:00:00Z', recordingKey: key });
    await seedCall({ id: 'call_calls_2', startedAt: '2026-12-01T11:00:00Z', status: 'in_progress', endedAt: null });
    await withOrg(database.db, ORG, async (tx) => {
      await orgDb(tx)
        .insertInto('call_turns')
        .values({ org_id: ORG, call_id: 'call_calls_1', seq: 1, speaker: 'agent', text: 'Hello', at_ms: 0 })
        .execute();
      await orgDb(tx)
        .insertInto('usage')
        .values({
          org_id: ORG,
          kind: 'voice_in_seconds',
          quantity: 60,
          call_id: 'call_calls_1',
          vendor: 'openai',
          paid_by: 'deployment',
        })
        .execute();
    });
    expect((await api.call('DELETE', '/v1/calls/call_calls_1', 'manager')).status).toBe(403);
    expect((await api.call('DELETE', '/v1/calls/call_calls_2', 'deleter')).status).toBe(409);
    expect((await api.call('DELETE', '/v1/calls/call_calls_1', 'deleter')).status).toBe(204);
    expect((await api.call('GET', '/v1/calls/call_calls_1', 'reader')).status).toBe(404);
    expect(sent).toEqual([
      { name: 'calls.delete_recording', data: { orgId: ORG, callId: 'call_calls_1', key }, inTx: true },
    ]);
    await deleteRecordingJob.run({
      id: 'job_1',
      name: deleteRecordingJob.name,
      data: { orgId: ORG, callId: 'call_calls_1', key },
      orgId: ORG,
      attempt: 1,
      signal: new AbortController().signal,
      logger: api.services.logger,
      db: database.db,
      send: async () => null,
      services: api.services,
    } as never);
    expect(await r2.head(key)).toBeNull();
    expect(await s3.head(key)).toBeNull();
    const left = await withOrg(database.db, ORG, async (tx) => ({
      turns: await orgDb(tx).selectFrom('call_turns').select('seq').where('call_id', '=', 'call_calls_1').execute(),
      usage: await orgDb(tx).selectFrom('usage').select(['call_id', 'quantity']).execute(),
    }));
    expect(left.turns).toEqual([]);
    expect(left.usage).toEqual([{ call_id: null, quantity: '60' }]);
  });

  it('shows a status code outside the API’s list from the call’s times (Q23)', () => {
    expect(apiStatus({ status: 'bridging', answered_at: null, ended_at: null })).toBe('ringing');
    expect(apiStatus({ status: 'bridging', answered_at: NOW, ended_at: null })).toBe('in_progress');
    expect(apiStatus({ status: 'completed', answered_at: NOW, ended_at: NOW })).toBe('ended');
    expect(apiStatus({ status: 'failed', answered_at: null, ended_at: null })).toBe('failed');
  });
});

describe('/v1/usage', () => {
  async function use(
    at: string,
    kind: 'voice_in_seconds' | 'sms',
    quantity: number,
    orgId = ORG,
    paidBy: 'org' | 'deployment' = 'deployment',
  ) {
    await withOrg(database.db, orgId, (tx) =>
      orgDb(tx)
        .insertInto('usage')
        .values({
          org_id: orgId,
          kind,
          quantity,
          vendor: kind === 'sms' ? 'twilio' : 'openai',
          paid_by: paidBy,
          at: new Date(at),
        })
        .execute(),
    );
  }

  it('sums one month in the organization’s time zone, this month by default', async () => {
    // Toronto is UTC-5 in December: 2026-12-01T03:00Z is still November there.
    await use('2026-12-01T03:00:00Z', 'voice_in_seconds', 30);
    await use('2026-12-01T06:00:00Z', 'voice_in_seconds', 60);
    await use('2026-12-05T06:00:00Z', 'voice_in_seconds', 40);
    await use('2026-12-05T06:00:00Z', 'voice_in_seconds', 15, ORG, 'org');
    await use('2026-12-05T06:00:00Z', 'sms', 2);
    await use('2026-12-05T06:00:00Z', 'sms', 99, OTHER);
    expect(monthAt(NOW, 'America/Toronto')).toBe('2026-12');
    expect((await api.call('GET', '/v1/usage', 'reader')).status).toBe(403);
    const res = await api.call('GET', '/v1/usage', 'billing');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      period: '2026-12',
      lines: [
        { kind: 'sms', vendor: 'twilio', paid_by: 'deployment', quantity: 2 },
        { kind: 'voice_in_seconds', vendor: 'openai', paid_by: 'deployment', quantity: 100 },
        { kind: 'voice_in_seconds', vendor: 'openai', paid_by: 'org', quantity: 15 },
      ],
    });
    const november = await api.call('GET', '/v1/usage?period=2026-11', 'billing');
    expect(november.body.lines).toEqual([
      { kind: 'voice_in_seconds', vendor: 'openai', paid_by: 'deployment', quantity: 30 },
    ]);
    expect((await api.call('GET', '/v1/usage?period=2026-13', 'billing')).status).toBe(422);
  });
});

describe('/v1/audit', () => {
  it('lists the organization’s entries newest first, with the operator’s, and filters them', async () => {
    await withPlatform(database.db, (tx) =>
      platformDb(tx)
        .insertInto('audit_log')
        .values([
          {
            org_id: ORG,
            actor: 'usr_a',
            actor_source: 'session:ses_1',
            act_as: false,
            method: 'PATCH',
            route: '/v1/org',
            target_id: null,
            status: 200,
          },
          {
            org_id: ORG,
            actor: 'usr_staff',
            actor_source: 'session:ses_2',
            act_as: true,
            method: 'POST',
            route: '/v1/agents',
            target_id: null,
            status: 201,
          },
          {
            org_id: ORG,
            actor: 'usr_staff',
            actor_source: 'session:ses_2',
            act_as: false,
            method: 'POST',
            route: '/v1/ops/orgs/{id}/suspend',
            target_id: ORG,
            status: 200,
          },
          {
            org_id: OTHER,
            actor: 'usr_b',
            actor_source: 'session:ses_3',
            act_as: false,
            method: 'PATCH',
            route: '/v1/org',
            target_id: null,
            status: 200,
          },
          {
            org_id: null,
            actor: 'usr_staff',
            actor_source: 'session:ses_2',
            act_as: false,
            method: 'GET',
            route: '/v1/ops/orgs',
            target_id: null,
            status: 200,
          },
        ])
        .execute(),
    );
    expect((await api.call('GET', '/v1/audit', 'reader')).status).toBe(403);
    const all = await api.call('GET', '/v1/audit?limit=2', 'owner');
    expect(all.status).toBe(200);
    expect(all.body.items.map((e: { path: string }) => e.path)).toEqual(['/v1/ops/orgs/{id}/suspend', '/v1/agents']);
    expect(all.body.items[0]).toMatchObject({
      user_id: 'usr_staff',
      operator: true,
      method: 'POST',
      target_id: ORG,
      action: 'POST /v1/ops/orgs/{id}/suspend',
    });
    const rest = await api.call('GET', `/v1/audit?limit=2&cursor=${all.body.next_cursor}`, 'owner');
    expect(rest.body.items.map((e: { path: string }) => e.path)).toEqual(['/v1/org']);
    expect(rest.body.next_cursor).toBeNull();
    const operator = await api.call('GET', '/v1/audit?operator=true', 'owner');
    expect(operator.body.items).toHaveLength(2);
    const own = await api.call('GET', '/v1/audit?operator=false', 'owner');
    expect(own.body.items.map((e: { user_id: string }) => e.user_id)).toEqual(['usr_a']);
  });
});

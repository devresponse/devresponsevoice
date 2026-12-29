// `/v1/calls` (10.4; 12; contracts Q252): newest first with archived calls left out, details with
// turns and legs, recordings from the store that holds them, archive, delete for good with usage kept
// and `calls.call.deleted.v1` emitted, and one organization kept from another.

import type { KitCaller } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeBlobStore, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { sendNothing, useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobSender } from '@devresponse/voice-jobs';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { apiStatus, CALL_DELETED_EVENT } from '../src/index.ts';
import { deleteRecordingJob } from '../src/jobs.ts';
import {
  asOrg,
  asPlatform,
  type CallSeed,
  caller,
  ManualClock,
  seedCall,
  seedOrgWithAgent,
  servicesFor,
  type TestApi,
  testApi,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_calls_a';
const OTHER = 'org_calls_b';
const clock = new ManualClock();
const NOW = clock.now();

const CALLERS: Record<string, KitCaller> = {
  reader: caller(['voice.calls.read'], ORG, NOW),
  manager: caller(['voice.calls.manage'], ORG, NOW),
  deleter: caller(['voice.calls.read', 'voice.agents.manage'], ORG, NOW),
  other: caller(['voice.calls.read', 'voice.agents.manage', 'voice.calls.manage'], OTHER, NOW),
};

let r2: FakeBlobStore;
let s3: FakeBlobStore;
let api: TestApi;
let sent: Array<{ name: string; data: unknown; inTx: boolean }>;

const call = (seed: Omit<CallSeed, 'orgId'> & { orgId?: string }) => seedCall(database, { orgId: ORG, ...seed });

beforeAll(async () => {
  await seedOrgWithAgent(database, ORG, { name: 'Acme', timezone: 'America/Toronto' });
  await seedOrgWithAgent(database, OTHER, { name: 'Beta' });
});

beforeEach(async () => {
  await asPlatform(database, 'calls', (db) => db.deleteFrom('calls.calls').execute());
  await asPlatform(database, 'calls', (db) => db.deleteFrom('calls.outbox').execute());
  await asPlatform(database, 'billing', (db) => db.deleteFrom('billing.usage').execute());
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
  api = testApi(database, clock, CALLERS, { adapters, jobs: servicesFor(database, { send }).jobs });
});

describe('/v1/calls', () => {
  it('lists newest first, pages, filters, and leaves archived calls out by default (Q252)', async () => {
    await call({ id: 'call_calls_1', startedAt: '2026-12-01T10:00:00Z' });
    await call({ id: 'call_calls_2', startedAt: '2026-12-02T10:00:00Z', outcome: 'voicemail' });
    await call({ id: 'call_calls_3', startedAt: '2026-12-03T10:00:00Z' });
    await call({ id: 'call_calls_9', startedAt: '2026-12-04T10:00:00Z', orgId: OTHER });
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

  it('pages calls that started within one millisecond without skipping any (cursor to the microsecond)', async () => {
    // Ids run against the time order, so a cursor cut to the millisecond skips call_us_b and call_us_a.
    const micros = { call_us_c: '10:00:00.123400', call_us_b: '10:00:00.123500', call_us_a: '10:00:00.123600' };
    for (const [id, time] of Object.entries(micros)) {
      await call({ id, startedAt: '2026-12-05T10:00:00Z' });
      // A Date keeps only milliseconds: set the microseconds in SQL.
      await asOrg(database, ORG, 'calls', (db) =>
        db
          .updateTable('calls.calls')
          .set({ started_at: sql<Date>`${`2026-12-05T${time}Z`}::timestamptz` })
          .where('id', '=', id)
          .execute(),
      );
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { status: number; body: { items: Array<{ id: string }>; next_cursor: string | null } } =
        await api.call('GET', `/v1/calls?limit=1${cursor === null ? '' : `&cursor=${cursor}`}`, 'reader');
      expect(page.status).toBe(200);
      seen.push(...page.body.items.map((c) => c.id));
      cursor = page.body.next_cursor;
    } while (cursor !== null && seen.length < 5);
    expect(seen).toEqual(['call_us_a', 'call_us_b', 'call_us_c']);
    const bad = Buffer.from(JSON.stringify({ v: 1, p: { at: '2026-02-30T10:00:00.000000Z', id: 'x' } })).toString(
      'base64url',
    );
    expect((await api.call('GET', `/v1/calls?cursor=${bad}`, 'reader')).status).toBe(422);
  });

  it('shows a call with its turns and legs, and never another organization’s', async () => {
    await call({ id: 'call_calls_1', startedAt: '2026-12-01T10:00:00Z' });
    await asOrg(database, ORG, 'calls', async (db) => {
      await db
        .insertInto('calls.turns')
        .values([
          { org_id: ORG, call_id: 'call_calls_1', seq: 1, speaker: 'agent', text: 'Hello', at_ms: 0 },
          { org_id: ORG, call_id: 'call_calls_1', seq: 2, speaker: 'caller', text: 'Hi', at_ms: 1200 },
        ])
        .execute();
      await db
        .insertInto('calls.legs')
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
    await call({ id: 'call_calls_1', startedAt: '2026-12-01T10:00:00Z', recordingKey: key });
    await call({ id: 'call_calls_2', startedAt: '2026-12-01T11:00:00Z' });
    const res = await api.call('GET', '/v1/calls/call_calls_1/recording', 'reader');
    expect(res.status).toBe(302);
    expect(res.location).toBe(await s3.signGet(key, 300));
    expect((await api.call('GET', '/v1/calls/call_calls_2/recording', 'reader')).status).toBe(404);
    expect((await api.call('GET', '/v1/calls/call_calls_1/recording', 'other')).status).toBe(404);
  });

  it('answers the signed URL and its expiry as JSON when asked with Accept: application/json (10.4 "Files")', async () => {
    const key = `orgs/${ORG}/recordings/call_calls_1.mp3`;
    await s3.put(key, new Blob([new Uint8Array([1, 2, 3])]).stream(), { contentType: 'audio/mpeg' });
    await call({ id: 'call_calls_1', startedAt: '2026-12-01T10:00:00Z', recordingKey: key });
    await call({ id: 'call_calls_2', startedAt: '2026-12-01T11:00:00Z' });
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
    await call({ id: 'call_calls_1', startedAt: '2026-12-01T10:00:00Z', recordingKey: key });
    await call({ id: 'call_calls_2', startedAt: '2026-12-01T11:00:00Z', status: 'in_progress', endedAt: null });
    await asOrg(database, ORG, 'calls', (db) =>
      db
        .insertInto('calls.turns')
        .values({ org_id: ORG, call_id: 'call_calls_1', seq: 1, speaker: 'agent', text: 'Hello', at_ms: 0 })
        .execute(),
    );
    await asOrg(database, ORG, 'billing', (db) =>
      db
        .insertInto('billing.usage')
        .values({
          org_id: ORG,
          kind: 'voice_in_seconds',
          quantity: '60',
          source_module: 'calls',
          source_id: 'call_calls_1',
          vendor: 'openai',
          paid_by: 'deployment',
        })
        .execute(),
    );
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
      send: sendNothing(),
      services: api.services,
    } as never);
    expect(await r2.head(key)).toBeNull();
    expect(await s3.head(key)).toBeNull();
    const turns = await asOrg(database, ORG, 'calls', (db) =>
      db.selectFrom('calls.turns').select('seq').where('call_id', '=', 'call_calls_1').execute(),
    );
    const usage = await asOrg(database, ORG, 'billing', (db) =>
      db.selectFrom('billing.usage').select(['source_id', 'quantity']).execute(),
    );
    expect(turns).toEqual([]);
    expect(usage).toEqual([{ source_id: 'call_calls_1', quantity: '60' }]);
  });

  it('tells the other modules with calls.call.deleted.v1, in the delete’s transaction', async () => {
    await call({ id: 'call_calls_1', startedAt: '2026-12-01T10:00:00Z' });
    await call({ id: 'call_calls_2', startedAt: '2026-12-01T11:00:00Z', status: 'in_progress', endedAt: null });
    expect((await api.call('DELETE', '/v1/calls/call_calls_2', 'deleter')).status).toBe(409);
    expect((await api.call('DELETE', '/v1/calls/call_calls_1', 'deleter')).status).toBe(204);
    const events = await asPlatform(database, 'calls', (db) =>
      db
        .selectFrom('calls.outbox')
        .select(['org_id', 'type', 'aggregate_type', 'aggregate_id', 'aggregate_version', 'payload'])
        .execute(),
    );
    expect(events).toEqual([
      {
        org_id: ORG,
        type: CALL_DELETED_EVENT,
        aggregate_type: 'call',
        aggregate_id: 'call_calls_1',
        aggregate_version: '2',
        payload: { call_id: 'call_calls_1', contact_id: null },
      },
    ]);
    expect(CALL_DELETED_EVENT).toBe('calls.call.deleted.v1');
  });

  it('shows a status code outside the API’s list from the call’s times (Q23)', () => {
    expect(apiStatus({ status: 'bridging', answered_at: null, ended_at: null })).toBe('ringing');
    expect(apiStatus({ status: 'bridging', answered_at: NOW, ended_at: null })).toBe('in_progress');
    expect(apiStatus({ status: 'completed', answered_at: NOW, ended_at: NOW })).toBe('ended');
    expect(apiStatus({ status: 'failed', answered_at: null, ended_at: null })).toBe('failed');
  });
});

// `/v1/agents` and the greeting conversion (10.4 "Agents"; 10.9 step 5; contracts Q182, Q186, Q191,
// Q201): greetings attached, released and queued in the agent's transaction, an agent with calls only
// marked deleted, clips stored in the upload's folder, kills given up on, and one organization kept
// from another.

import type { KitCaller } from '@devresponse/voice-contracts';
import { type FixtureFormat, greetingClipKey, uploadFinalKey } from '@devresponse/voice-contracts';
import {
  encodeSilentWav,
  FakeAdapterLookup,
  FakeBlobStore,
  FakeFailover,
  FakeGreetingConverter,
  FakeUploadService,
  FakeVoiceEngine,
  fakeBinding,
} from '@devresponse/voice-contracts/fakes';
import { sendNothing, useTestDatabase } from '@devresponse/voice-db/testing';
import type { JobSender } from '@devresponse/voice-jobs';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { convertGreeting } from '../src/greetings.ts';
import { convertGreetingJob } from '../src/jobs.ts';
import { caller, type TestApi, testApi } from './api-harness.ts';
import { asOrg, asPlatform, ManualClock, memoryLogger, servicesFor, storeUpload } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_agents_a';
const OTHER = 'org_agents_b';
const clock = new ManualClock();
const NOW = clock.now();

const CALLERS: Record<string, KitCaller> = {
  admin: caller(['voice.agents.manage'], ORG, NOW),
  reader: caller(['voice.calls.read'], ORG, NOW),
  other: caller(['voice.agents.manage'], OTHER, NOW),
};

const WAV_24K: FixtureFormat = { contentType: 'audio/wav', sampleRateHz: 24_000, channels: 1 };
const MP3_24K: FixtureFormat = { contentType: 'audio/mpeg', sampleRateHz: 24_000, channels: 1 };

interface Sent {
  name: string;
  data: unknown;
  key: string | undefined;
}

let uploads: FakeUploadService;
let converter: FakeGreetingConverter;
let r2: FakeBlobStore;
let s3: FakeBlobStore;
let adapters: FakeAdapterLookup;
let sent: Sent[];
let sentInTx: boolean[];
let failover: FakeFailover;
let api: TestApi;

/** The other packages' services the routes and the job reach: uploads, the converter and failover. */
function domainsFor(lookup: FakeAdapterLookup) {
  failover = new FakeFailover({ lookup, now: clock.now });
  return { uploads, greetings: converter, failover };
}

function lookup(engines: Record<string, FixtureFormat | null>): FakeAdapterLookup {
  const ids = Object.keys(engines);
  return new FakeAdapterLookup({
    bindings: [fakeBinding('voice.inbound', ids), fakeBinding('storage', ['r2', 's3'])],
    adapters: {
      'voice.inbound': Object.fromEntries(
        ids.map((id) => {
          const format = engines[id] ?? null;
          return [
            id,
            () =>
              new FakeVoiceEngine({
                engine: id as 'gpt-live',
                can: { fixtures: format !== null, fixtureFormat: format },
              }),
          ];
        }),
      ),
      storage: { r2: () => r2, s3: () => s3 },
    },
  });
}

beforeEach(async () => {
  await asPlatform(database, 'calls', (db) =>
    db.deleteFrom('calls.calls').where('org_id', 'like', 'org_agents_%').execute(),
  );
  await asPlatform(database, 'core', async (db) => {
    await db.deleteFrom('core.phone_numbers').where('org_id', 'like', 'org_agents_%').execute();
    await db.deleteFrom('core.agents').where('org_id', 'like', 'org_agents_%').execute();
    await db.deleteFrom('core.uploads').where('org_id', 'like', 'org_agents_%').execute();
    await db.deleteFrom('core.orgs').where('id', 'like', 'org_agents_%').execute();
  });
  await database.seedOrg(ORG, { name: 'Acme' });
  await database.seedOrg(OTHER, { name: 'Beta' });
  uploads = new FakeUploadService({ now: clock.now });
  converter = new FakeGreetingConverter();
  r2 = new FakeBlobStore({ id: 'r2' });
  s3 = new FakeBlobStore({ id: 's3' });
  adapters = lookup({ 'gpt-live': WAV_24K, ultravox: null });
  sent = [];
  sentInTx = [];
  const send: JobSender = async (definition, data, options) => {
    sent.push({ name: definition.name, data, key: options?.singletonKey });
    sentInTx.push(options?.tx !== undefined);
    return 'job_1';
  };
  const base = servicesFor(database, { send });
  api = testApi(database, clock, CALLERS, domainsFor(adapters), { adapters, jobs: base.jobs });
});

/** A greeting upload `/complete` has checked, with its original in `store`. */
async function greetingUpload(orgId = ORG, store = r2): Promise<string> {
  const upload = uploads.seedUpload(orgId, {
    kind: 'greeting',
    fileName: 'hello.wav',
    status: 'ready',
    checkedType: 'wav',
    size: 4_000,
  });
  await storeUpload(database, orgId, upload.id);
  const bytes = encodeSilentWav({ sampleRateHz: 16_000, durationMs: 500 });
  await store.put(uploadFinalKey(orgId, upload.id), new Blob([bytes]).stream(), { contentType: 'audio/wav' });
  return upload.id;
}

const AGENT = { name: 'Front desk', languages: ['en-CA'] };

/** The agent's current ETag: the API sends one with a read (10.4 "Format"). */
async function tag(id: string, who = 'admin'): Promise<string> {
  return (await api.call('GET', `/v1/agents/${id}`, who)).etag ?? '';
}

describe('/v1/agents', () => {
  it('creates, lists, reads, changes and deletes an agent', async () => {
    const created = await api.call('POST', '/v1/agents', 'admin', {
      ...AGENT,
      voices: { 'gpt-live': 'marin' },
      greeting: { text: 'Hi, how can I help?' },
      instructions: 'Be brief.',
      transfer_targets: [{ name: 'Owner', phone: '+15145550100' }],
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: 'Front desk',
      voices: { 'gpt-live': 'marin' },
      languages: ['en-CA'],
      greeting: { text: 'Hi, how can I help?', upload_id: null },
      instructions: 'Be brief.',
      transfer_targets: [{ name: 'Owner', phone: '+15145550100' }],
    });
    const id = created.body.id;
    expect((await api.call('GET', '/v1/agents', 'reader')).status).toBe(403);
    const list = await api.call('GET', '/v1/agents', 'admin');
    expect(list.body.items.map((a: { id: string }) => a.id)).toEqual([id]);
    const read = await api.call('GET', `/v1/agents/${id}`, 'admin');
    expect(read.status).toBe(200);
    const patched = await api.call(
      'PATCH',
      `/v1/agents/${id}`,
      'admin',
      { name: 'Desk' },
      { 'if-match': read.etag ?? '' },
    );
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ name: 'Desk', instructions: 'Be brief.' });
    const stale = await api.call('DELETE', `/v1/agents/${id}`, 'admin', undefined, { 'if-match': read.etag ?? '' });
    expect(stale.status).toBe(412);
    const deleted = await api.call('DELETE', `/v1/agents/${id}`, 'admin', undefined, { 'if-match': await tag(id) });
    expect(deleted.status).toBe(204);
    expect((await api.call('GET', `/v1/agents/${id}`, 'admin')).status).toBe(404);
    expect(sent).toEqual([]);
  });

  it('an If-Match change compares against the agent as it is once a concurrent change commits (review item 32)', async () => {
    const id = (await api.call('POST', '/v1/agents', 'admin', AGENT)).body.id as string;
    const read = await api.call('GET', `/v1/agents/${id}`, 'admin');
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held: () => void = () => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const other = asOrg(database, ORG, 'core', async (db) => {
      await db.updateTable('core.agents').set({ name: 'Renamed' }).where('id', '=', id).execute();
      held();
      await gate;
    });
    await holding;
    const waiting = () =>
      database.owner.transaction().execute(async (trx) => {
        const { rows } = await sql<{ n: number }>`select count(*)::int as n from pg_locks where not granted`.execute(
          trx,
        );
        return rows[0]?.n ?? 0;
      });
    const ours = api.call('PATCH', `/v1/agents/${id}`, 'admin', { name: 'Mine' }, { 'if-match': read.etag ?? '' });
    for (let i = 0; i < 200 && (await waiting()) === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(await waiting()).toBeGreaterThan(0);
    release();
    await other;
    expect((await ours).status).toBe(412);
    expect((await api.call('GET', `/v1/agents/${id}`, 'admin')).body.name).toBe('Renamed');
  });

  it('pages agents in ID order', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      ids.push((await api.call('POST', '/v1/agents', 'admin', { ...AGENT, name: `A${i}` })).body.id);
    }
    const first = await api.call('GET', '/v1/agents?limit=2', 'admin');
    const second = await api.call('GET', `/v1/agents?limit=2&cursor=${first.body.next_cursor}`, 'admin');
    expect([...first.body.items, ...second.body.items].map((a: { id: string }) => a.id)).toEqual([...ids].sort());
    expect(second.body.next_cursor).toBeNull();
  });

  it('keeps one organization from reading or changing another one’s agents', async () => {
    const id = (await api.call('POST', '/v1/agents', 'admin', AGENT)).body.id;
    expect((await api.call('GET', `/v1/agents/${id}`, 'other')).status).toBe(404);
    expect((await api.call('GET', '/v1/agents', 'other')).body.items).toEqual([]);
    expect((await api.call('PATCH', `/v1/agents/${id}`, 'other', { name: 'x' }, { 'if-match': '"x"' })).status).toBe(
      404,
    );
  });

  it('attaches a recorded greeting and queues its conversion, keyed by the upload (Q186)', async () => {
    const upload = await greetingUpload();
    const res = await api.call('POST', '/v1/agents', 'admin', {
      ...AGENT,
      greeting: { text: 'Hello', upload_id: upload },
    });
    expect(res.status).toBe(201);
    expect(res.body.greeting).toEqual({ text: 'Hello', upload_id: upload });
    expect(uploads.uploadsOf(ORG).find((u) => u.id === upload)?.status).toBe('attached');
    expect(sent).toEqual([
      { name: 'greetings.convert', data: { orgId: ORG, agentId: res.body.id, uploadId: upload }, key: upload },
    ]);
    expect(sentInTx).toEqual([true]);
  });

  it('refuses a recording without a text (Q201) and an upload that is not ready', async () => {
    const upload = await greetingUpload();
    const res = await api.call('POST', '/v1/agents', 'admin', { ...AGENT, greeting: { upload_id: upload } });
    expect(res.status).toBe(422);
    const pending = uploads.seedUpload(ORG, { kind: 'greeting', fileName: 'x.wav' });
    await storeUpload(database, ORG, pending.id, 'pending');
    const refused = await api.call('POST', '/v1/agents', 'admin', {
      ...AGENT,
      greeting: { text: 'Hi', upload_id: pending.id },
    });
    expect(refused.status).toBe(409);
    expect(sent).toEqual([]);
  });

  it('saving the same upload again attaches nothing; replacing it releases the old one; delete releases it', async () => {
    const first = await greetingUpload();
    const created = await api.call('POST', '/v1/agents', 'admin', {
      ...AGENT,
      greeting: { text: 'Hi', upload_id: first },
    });
    const id = created.body.id;
    const same = await api.call(
      'PATCH',
      `/v1/agents/${id}`,
      'admin',
      { greeting: { text: 'Hi there', upload_id: first } },
      { 'if-match': await tag(id) },
    );
    expect(same.status).toBe(200);
    expect(sent).toHaveLength(1);
    const second = await greetingUpload();
    const replaced = await api.call(
      'PATCH',
      `/v1/agents/${id}`,
      'admin',
      { greeting: { upload_id: second } },
      { 'if-match': await tag(id) },
    );
    expect(replaced.status).toBe(200);
    expect(replaced.body.greeting).toEqual({ text: 'Hi there', upload_id: second });
    expect(uploads.uploadsOf(ORG).map((u) => u.id)).not.toContain(first);
    expect(sent.map((s) => s.key)).toEqual([first, second]);
    const removed = await api.call(
      'PATCH',
      `/v1/agents/${id}`,
      'admin',
      { greeting: { upload_id: null } },
      { 'if-match': await tag(id) },
    );
    expect(removed.body.greeting).toEqual({ text: 'Hi there', upload_id: null });
    expect(uploads.uploadsOf(ORG).map((u) => u.id)).not.toContain(second);
    const third = await greetingUpload();
    expect(
      (
        await api.call(
          'PATCH',
          `/v1/agents/${id}`,
          'admin',
          { greeting: { upload_id: third } },
          { 'if-match': await tag(id) },
        )
      ).status,
    ).toBe(200);
    await api.call('DELETE', `/v1/agents/${id}`, 'admin', undefined, { 'if-match': await tag(id) });
    expect(uploads.uploadsOf(ORG).map((u) => u.id)).not.toContain(third);
  });

  it('only marks an agent with calls deleted, and leaves its numbers without an agent (Q13)', async () => {
    const created = await api.call('POST', '/v1/agents', 'admin', AGENT);
    const id = created.body.id;
    await asOrg(database, ORG, 'core', (db) =>
      db
        .insertInto('core.phone_numbers')
        .values({
          id: 'pn_agents_1',
          org_id: ORG,
          e164: '+15145550111',
          carrier: 'twilio',
          carrier_number_id: 'PN1',
          agent_id: id,
          credential_id: 'env:twilio',
        } as never)
        .execute(),
    );
    await asOrg(database, ORG, 'calls', (db) =>
      db
        .insertInto('calls.calls')
        .values({
          id: 'call_agents_1',
          org_id: ORG,
          agent_id: id,
          direction: 'inbound',
          status: 'completed',
          from_number: '+15145550122',
          to_number: '+15145550111',
          engine: 'gpt-live',
        } as never)
        .execute(),
    );
    const res = await api.call('DELETE', `/v1/agents/${id}`, 'admin', undefined, { 'if-match': await tag(id) });
    expect(res.status).toBe(204);
    expect((await api.call('GET', `/v1/agents/${id}`, 'admin')).status).toBe(404);
    expect((await api.call('GET', '/v1/agents', 'admin')).body.items).toEqual([]);
    const rows = await asOrg(database, ORG, 'core', async (db) => ({
      agent: await db.selectFrom('core.agents').select('deleted_at').where('id', '=', id).executeTakeFirst(),
      number: await db
        .selectFrom('core.phone_numbers')
        .select('agent_id')
        .where('id', '=', 'pn_agents_1')
        .executeTakeFirst(),
    }));
    expect(rows.agent?.deleted_at).toEqual(NOW);
    expect(rows.number?.agent_id).toBeNull();
  });
});

describe('greetings.convert', () => {
  async function agentWith(upload: string): Promise<string> {
    const res = await api.call('POST', '/v1/agents', 'admin', {
      ...AGENT,
      greeting: { text: 'Hi', upload_id: upload },
    });
    return res.body.id;
  }

  it('stores one clip per format of the engines that play clips, in the upload’s folder', async () => {
    adapters = lookup({ 'gpt-live': WAV_24K, ultravox: MP3_24K, elevenlabs: WAV_24K });
    api = testApi(database, clock, CALLERS, domainsFor(adapters), { adapters, jobs: api.services.jobs });
    const upload = await greetingUpload(ORG, s3);
    const agentId = await agentWith(upload);
    const result = await convertGreeting(
      api.services,
      { orgId: ORG, agentId, uploadId: upload },
      memoryLogger().logger,
    );
    const keys = [greetingClipKey(ORG, upload, WAV_24K), greetingClipKey(ORG, upload, MP3_24K)];
    expect(keys[0]).toBe(`orgs/${ORG}/files/${upload}/clip-24000-1.wav`);
    expect(result).toEqual({ outcome: 'converted', stored: keys, failed: [] });
    expect(converter.taken.map((t) => t.target)).toEqual([WAV_24K, MP3_24K]);
    expect(converter.taken[0]?.limits).toEqual({ timeoutMs: 60_000, memoryMb: 512, maxDurationMs: 60_000 });
    for (const key of keys) expect(await r2.head(key)).not.toBeNull();
  });

  it('does nothing for an agent that no longer holds the upload', async () => {
    const upload = await greetingUpload();
    const agentId = await agentWith(upload);
    await asOrg(database, ORG, 'core', (db) =>
      db.updateTable('core.agents').set({ greeting_upload_id: null }).where('id', '=', agentId).execute(),
    );
    const result = await convertGreeting(
      api.services,
      { orgId: ORG, agentId, uploadId: upload },
      memoryLogger().logger,
    );
    expect(result).toEqual({ outcome: 'stale' });
    expect(converter.taken).toEqual([]);
  });

  it('does nothing in another organization’s name', async () => {
    const upload = await greetingUpload();
    const agentId = await agentWith(upload);
    const result = await convertGreeting(
      api.services,
      { orgId: OTHER, agentId, uploadId: upload },
      memoryLogger().logger,
    );
    expect(result).toEqual({ outcome: 'stale' });
  });

  it('gives a greeting up after two kills, without another attempt (7.7 "Limits")', async () => {
    const upload = await greetingUpload();
    const agentId = await agentWith(upload);
    converter.killNext('timer');
    converter.killNext('container');
    const result = await convertGreeting(
      api.services,
      { orgId: ORG, agentId, uploadId: upload },
      memoryLogger().logger,
    );
    expect(result).toEqual({ outcome: 'converted', stored: [], failed: [greetingClipKey(ORG, upload, WAV_24K)] });
    expect(converter.taken).toHaveLength(2);
  });

  it('writes clips through failover, so a store that fails the write counts toward its breaker', async () => {
    const upload = await greetingUpload();
    const agentId = await agentWith(upload);
    r2.failNext('unavailable', { method: 'put' });
    await expect(
      convertGreeting(api.services, { orgId: ORG, agentId, uploadId: upload }, memoryLogger().logger),
    ).rejects.toThrow('injected unavailable');
    expect(failover.samples.map((s) => ({ dependency: s.dependency, adapter: s.adapter, ok: s.ok }))).toEqual([
      { dependency: 'storage', adapter: 'r2', ok: false },
    ]);
    await convertGreeting(api.services, { orgId: ORG, agentId, uploadId: upload }, memoryLogger().logger);
    expect(failover.samples.at(-1)).toMatchObject({ dependency: 'storage', adapter: 'r2', ok: true });
  });

  it('tries a killed conversion again within the run once', async () => {
    const upload = await greetingUpload();
    const agentId = await agentWith(upload);
    converter.killNext('watchdog');
    const result = await convertGreeting(
      api.services,
      { orgId: ORG, agentId, uploadId: upload },
      memoryLogger().logger,
    );
    expect(result).toMatchObject({ stored: [greetingClipKey(ORG, upload, WAV_24K)] });
  });

  it('fails the attempt, to be retried, while the parser is unreachable or the file in no store', async () => {
    const upload = await greetingUpload();
    const agentId = await agentWith(upload);
    converter.makeUnreachable();
    await expect(
      convertGreeting(api.services, { orgId: ORG, agentId, uploadId: upload }, memoryLogger().logger),
    ).rejects.toThrow();
    converter.recover();
    await r2.delete(uploadFinalKey(ORG, upload));
    await expect(
      convertGreeting(api.services, { orgId: ORG, agentId, uploadId: upload }, memoryLogger().logger),
    ).rejects.toThrow('in no store');
  });

  it('logs a file that is not what it claimed and completes', async () => {
    const upload = uploads.seedUpload(ORG, {
      kind: 'greeting',
      fileName: 'x.wav',
      status: 'ready',
      checkedType: 'wav',
      size: 10,
    });
    await storeUpload(database, ORG, upload.id);
    await r2.put(uploadFinalKey(ORG, upload.id), new Blob([new Uint8Array(10)]).stream());
    const agentId = await agentWith(upload.id);
    const log = memoryLogger();
    const result = await convertGreeting(api.services, { orgId: ORG, agentId, uploadId: upload.id }, log.logger);
    expect(result).toMatchObject({ stored: [], failed: [greetingClipKey(ORG, upload.id, WAV_24K)] });
    expect(log.lines.map((line) => line.msg ?? line.message)).toContain('greeting could not be converted');
  });

  it('runs as a job through the server’s services', async () => {
    const upload = await greetingUpload();
    const agentId = await agentWith(upload);
    const services = { ...servicesFor(database, { adapters }), domains: domainsFor(adapters) };
    await convertGreetingJob.run({
      id: 'job_1',
      name: convertGreetingJob.name,
      data: { orgId: ORG, agentId, uploadId: upload },
      orgId: ORG,
      attempt: 1,
      signal: new AbortController().signal,
      logger: memoryLogger().logger,
      db: database.db,
      send: sendNothing(),
      services,
    } as never);
    expect(await r2.head(greetingClipKey(ORG, upload, WAV_24K))).not.toBeNull();
    expect(convertGreetingJob.policy).toBe('singleton');
  });
});

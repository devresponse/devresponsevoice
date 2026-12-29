// `calls.retention_purge` (12; briefs QUESTIONS.md Q14): recordings, turns and summaries purged by each
// organization's settings (calls.org_settings) or the defaults, and a recording a store could not
// delete kept for the next night.

import { FakeAdapterLookup, FakeBlobStore, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { purgeCallRetentionJob } from '../src/jobs.ts';
import { purgeExpiredCalls } from '../src/retention.ts';
import { asOrg, asPlatform, ManualClock, memoryLogger, seedCall, seedOrgWithAgent, servicesFor } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_ret_a';
const OTHER = 'org_ret_b';
const clock = new ManualClock();

let r2: FakeBlobStore;
let s3: FakeBlobStore;
let adapters: FakeAdapterLookup;

beforeAll(async () => {
  await seedOrgWithAgent(database, ORG, { timezone: 'America/Toronto' });
  await seedOrgWithAgent(database, OTHER, { timezone: 'UTC' });
  await asOrg(database, OTHER, 'calls', (db) =>
    db
      .insertInto('calls.org_settings')
      .values({ org_id: OTHER, recording_retention_days: 30, transcript_retention_days: 60 })
      .execute(),
  );
});

beforeEach(async () => {
  await asPlatform(database, 'calls', (db) => db.deleteFrom('calls.calls').execute());
  r2 = new FakeBlobStore({ id: 'r2' });
  s3 = new FakeBlobStore({ id: 's3' });
  adapters = new FakeAdapterLookup({
    bindings: [fakeBinding('storage', ['r2', 's3'])],
    adapters: { storage: { r2: () => r2, s3: () => s3 } },
  });
});

describe('calls.retention_purge', () => {
  it('purges recordings, turns and summaries by each organization’s settings', async () => {
    const key = (id: string) => `orgs/x/recordings/${id}.mp3`;
    // ORG keeps the defaults (no settings row): recordings 90 days, transcripts 1 year.
    for (const [id, orgId, startedAt] of [
      ['call_ret_old', ORG, '2025-11-01T00:00:00Z'],
      ['call_ret_mid', ORG, '2026-08-01T00:00:00Z'],
      ['call_ret_new', ORG, '2026-12-01T00:00:00Z'],
      ['call_ret_b40', OTHER, '2026-10-30T00:00:00Z'],
    ] as const) {
      await r2.put(key(id), new Blob([new Uint8Array([1])]).stream());
      await s3.put(key(id), new Blob([new Uint8Array([1])]).stream());
      await seedCall(database, { id, orgId, startedAt, recordingKey: key(id), summary: 'Summary' });
      await asOrg(database, orgId, 'calls', (db) =>
        db
          .insertInto('calls.turns')
          .values({ org_id: orgId, call_id: id, seq: 1, speaker: 'agent', text: 'Hi', at_ms: 0 })
          .execute(),
      );
    }
    const counts = await purgeExpiredCalls(servicesFor(database, { now: clock.now, adapters }));
    expect(counts).toEqual({ recordings: 3, recordingsKept: 0, turns: 1, summaries: 1, engineEvents: 0 });
    const calls = await asPlatform(database, 'calls', (db) =>
      db.selectFrom('calls.calls').select(['id', 'recording_key', 'summary']).orderBy('id').execute(),
    );
    expect(calls).toEqual([
      { id: 'call_ret_b40', recording_key: null, summary: 'Summary' },
      { id: 'call_ret_mid', recording_key: null, summary: 'Summary' },
      { id: 'call_ret_new', recording_key: key('call_ret_new'), summary: 'Summary' },
      { id: 'call_ret_old', recording_key: null, summary: null },
    ]);
    const turns = await asPlatform(database, 'calls', (db) =>
      db.selectFrom('calls.turns').select('call_id').orderBy('call_id').execute(),
    );
    expect(turns.map((turn) => turn.call_id)).toEqual(['call_ret_b40', 'call_ret_mid', 'call_ret_new']);
    expect(await r2.head(key('call_ret_old'))).toBeNull();
    expect(await s3.head(key('call_ret_mid'))).toBeNull();
    expect(await r2.head(key('call_ret_new'))).not.toBeNull();
    expect(purgeCallRetentionJob.schedules).toEqual([{ cron: '17 3 * * *', tz: 'UTC', data: {} }]);
  });

  it('keeps a recording a store could not delete, and logs it for the operator', async () => {
    await r2.put('orgs/x/recordings/k.mp3', new Blob([new Uint8Array([1])]).stream());
    await seedCall(database, {
      id: 'call_ret_old',
      orgId: ORG,
      startedAt: '2025-11-01T00:00:00Z',
      recordingKey: 'orgs/x/recordings/k.mp3',
    });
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
    const counts = await purgeExpiredCalls(
      servicesFor(database, { now: clock.now, adapters: failing, logger: log.logger }),
    );
    expect(counts).toMatchObject({ recordings: 0, recordingsKept: 1 });
    const row = await asOrg(database, ORG, 'calls', (db) =>
      db.selectFrom('calls.calls').select('recording_key').where('id', '=', 'call_ret_old').executeTakeFirstOrThrow(),
    );
    expect(row.recording_key).toBe('orgs/x/recordings/k.mp3');
    expect(log.lines.map((line) => line.msg ?? line.message)).toContain(
      'retention purge left recordings a store could not delete: they are tried again tomorrow',
    );
  });

  it('deletes the engine events of ended calls, whatever their age, and keeps a live call’s (review 13)', async () => {
    await seedCall(database, { id: 'call_ret_ended', orgId: ORG, startedAt: '2026-12-06T00:00:00Z' });
    await seedCall(database, { id: 'call_ret_live', orgId: ORG, startedAt: '2026-12-06T00:00:00Z', endedAt: null });
    for (const id of ['call_ret_ended', 'call_ret_live']) {
      await asOrg(database, ORG, 'calls', (db) =>
        db
          .insertInto('calls.engine_events')
          .values(
            [1, 2].map((seq) => ({
              org_id: ORG,
              call_id: id,
              event_id: `ev_${seq}`,
              seq: String(seq),
              event: JSON.stringify({ id: `ev_${seq}`, type: 'said', who: 'caller', text: 'Hi', final: true, at: 0 }),
            })),
          )
          .execute(),
      );
    }
    const counts = await purgeExpiredCalls(servicesFor(database, { now: clock.now, adapters }));
    expect(counts.engineEvents).toBe(2);
    const left = await asPlatform(database, 'calls', (db) =>
      db.selectFrom('calls.engine_events').select(['call_id', 'event_id']).orderBy('event_id').execute(),
    );
    expect(left).toEqual([
      { call_id: 'call_ret_live', event_id: 'ev_1' },
      { call_id: 'call_ret_live', event_id: 'ev_2' },
    ]);
  });
});

// `calls.delete_recording` against real pg-boss (packages/jobs README, "Sending in your transaction";
// org API QUESTIONS.md Q25): queued with the delete, so a rolled-back delete leaves the call and no
// job, and run again while a store fails.

import type { OrgId } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeBlobStore, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { sendNothing, useTestDatabase } from '@devresponse/voice-db/testing';
import { type JobSender, type Jobs, startJobs } from '@devresponse/voice-jobs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { deleteCall, RecordingDeletionError } from '../src/calls.ts';
import { deleteRecordingJob } from '../src/jobs.ts';
import { recordingDeletionQueue } from '../src/routes.ts';
import { asOrg, asPlatform, ManualClock, memoryLogger, seedCall, seedOrgWithAgent, servicesFor } from './helpers.ts';

const database = useTestDatabase();
const ORG: OrgId = 'org_jobsend_a';
const clock = new ManualClock();
const key = `orgs/${ORG}/recordings/call_jobsend_1.mp3`;

let edge: Jobs;
let sentIds: string[];
let r2: FakeBlobStore;
let s3: FakeBlobStore;

function services() {
  const send: JobSender = async (definition, data, options) => {
    const id = await edge.send(definition, data, options);
    if (id !== null) sentIds.push(id);
    return id;
  };
  const adapters = new FakeAdapterLookup({
    bindings: [fakeBinding('storage', ['r2', 's3'])],
    adapters: { storage: { r2: () => r2, s3: () => s3 } },
  });
  return servicesFor(database, { now: clock.now, send, adapters });
}

class RolledBack extends Error {}

beforeAll(async () => {
  await seedOrgWithAgent(database, ORG, { name: 'Jobs Acme' });
  edge = await startJobs({
    db: database.db,
    connectionString: database.url,
    definitions: [deleteRecordingJob],
    work: false,
    logger: memoryLogger().logger,
    stopTimeoutMs: 2_000,
  });
});

afterAll(async () => {
  await edge?.stop();
});

beforeEach(async () => {
  await asPlatform(database, 'calls', (db) => db.deleteFrom('calls.calls').execute());
  sentIds = [];
  r2 = new FakeBlobStore({ id: 'r2' });
  s3 = new FakeBlobStore({ id: 's3' });
});

describe('calls.delete_recording (Q25)', () => {
  it('is queued with the delete, so a rolled-back delete leaves the call and no job', async () => {
    await seedCall(database, {
      id: 'call_jobsend_1',
      orgId: ORG,
      startedAt: clock.now().toISOString(),
      recordingKey: key,
    });
    const s = services();
    const queue = recordingDeletionQueue(s);
    await expect(
      deleteCall(s, ORG, 'call_jobsend_1', async (tx, data) => {
        await queue(tx, data);
        throw new RolledBack('rolled back after the send');
      }),
    ).rejects.toThrow(RolledBack);
    expect(await edge.get(sentIds[0] as string)).toBeNull();
    const kept = await asOrg(database, ORG, 'calls', (db) =>
      db.selectFrom('calls.calls').select('id').where('id', '=', 'call_jobsend_1').execute(),
    );
    expect(kept).toHaveLength(1);

    await deleteCall(s, ORG, 'call_jobsend_1', queue);
    expect(await edge.get(sentIds[1] as string)).toMatchObject({ name: 'calls.delete_recording', orgId: ORG });
  });

  it('throws while a store fails the delete, so pg-boss runs it again, and then deletes it everywhere', async () => {
    await r2.put(key, new Blob([new Uint8Array([1])]).stream());
    await s3.put(key, new Blob([new Uint8Array([1])]).stream());
    s3.failNext('unavailable', { method: 'delete' });
    const run = () =>
      deleteRecordingJob.run({
        id: 'job_1',
        name: deleteRecordingJob.name,
        data: { orgId: ORG, callId: 'call_jobsend_1', key },
        orgId: ORG,
        attempt: 1,
        signal: new AbortController().signal,
        logger: memoryLogger().logger,
        db: database.db,
        send: sendNothing(),
        services: services(),
      } as never);
    await expect(run()).rejects.toThrow(RecordingDeletionError);
    expect(await r2.head(key)).toBeNull();
    expect(await s3.head(key)).not.toBeNull();
    await run();
    expect(await s3.head(key)).toBeNull();
    // A store that no longer has the object counts as deleted.
    await run();
    expect(deleteRecordingJob.retry.limit).toBeGreaterThan(0);
  });
});

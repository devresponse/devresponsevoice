// Jobs sent in the caller's transaction (packages/jobs README, "Sending in your transaction"), against
// real pg-boss: a greeting's conversion and a deleted call's recording deletion exist only if the
// transaction that queued them commits. And the recording deletion runs again while a store fails
// (QUESTIONS.md Q25).

import type { OrgId } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeBlobStore, FakeUploadService, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { type JobSender, type Jobs, startJobs } from '@devresponse/voice-jobs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { greetingQueue } from '../src/agent-routes.ts';
import { createAgent } from '../src/agents.ts';
import { recordingDeletionQueue } from '../src/call-routes.ts';
import { deleteCall, RecordingDeletionError } from '../src/calls.ts';
import { convertGreetingJob, deleteRecordingJob } from '../src/jobs.ts';
import { ManualClock, memoryLogger, servicesFor } from './helpers.ts';

const database = useTestDatabase();
const ORG: OrgId = 'org_jobsend_a';
const clock = new ManualClock();

let edge: Jobs;
let sentIds: string[];
let uploads: FakeUploadService;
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
  return servicesFor(database, { now: clock.now, send, adapters, domains: { uploads } });
}

class RolledBack extends Error {}

beforeAll(async () => {
  edge = await startJobs({
    db: database.db,
    connectionString: database.url,
    definitions: [convertGreetingJob, deleteRecordingJob],
    work: false,
    logger: memoryLogger().logger,
    stopTimeoutMs: 2_000,
  });
});

afterAll(async () => {
  await edge?.stop();
});

beforeEach(async () => {
  await withPlatform(database.db, async (tx) => {
    await platformDb(tx).deleteFrom('calls').where('org_id', '=', ORG).execute();
    await platformDb(tx).deleteFrom('agents').where('org_id', '=', ORG).execute();
    await platformDb(tx).deleteFrom('orgs').where('id', '=', ORG).execute();
  });
  await database.seedOrg(ORG, { name: 'Jobs Acme' });
  sentIds = [];
  uploads = new FakeUploadService({ now: clock.now });
  r2 = new FakeBlobStore({ id: 'r2' });
  s3 = new FakeBlobStore({ id: 's3' });
});

function greetingUpload(): string {
  return uploads.seedUpload(ORG, {
    kind: 'greeting',
    fileName: 'hello.wav',
    status: 'ready',
    checkedType: 'wav',
    size: 4_000,
  }).id;
}

describe('greetings.convert, sent in the agent’s transaction', () => {
  it('leaves no job when the agent change rolls back, and one when it commits', async () => {
    const s = services();
    const fields = (upload: string) => ({
      name: 'Desk',
      languages: ['en-CA'],
      greeting: { text: 'Hello', upload_id: upload },
    });
    await expect(
      withOrg(s.db, ORG, async (tx) => {
        await createAgent(s, tx, fields(greetingUpload()), greetingQueue(s));
        throw new RolledBack('rolled back after the send');
      }),
    ).rejects.toThrow(RolledBack);
    expect(sentIds).toHaveLength(1);
    expect(await edge.get(sentIds[0] as string)).toBeNull();

    // The fake upload service isn't transactional, so the committed change attaches a second upload.
    const upload = greetingUpload();
    const agent = await withOrg(s.db, ORG, (tx) => createAgent(s, tx, fields(upload), greetingQueue(s)));
    expect(sentIds).toHaveLength(2);
    const job = await edge.get(sentIds[1] as string);
    expect(job).toMatchObject({ name: 'greetings.convert', orgId: ORG });
    expect(agent.greeting_upload_id).toBe(upload);
  });
});

describe('calls.delete_recording (Q25)', () => {
  const key = `orgs/${ORG}/recordings/call_jobsend_1.mp3`;

  async function seedCall(): Promise<void> {
    const s = services();
    const agent = await withOrg(s.db, ORG, (tx) =>
      createAgent(s, tx, { name: 'Desk', languages: ['en-CA'] }, greetingQueue(s)),
    );
    await withOrg(s.db, ORG, (tx) =>
      orgDb(tx)
        .insertInto('calls')
        .values({
          id: 'call_jobsend_1',
          org_id: ORG,
          agent_id: agent.id,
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
          recording_key: key,
        })
        .execute(),
    );
  }

  it('is queued with the delete, so a rolled-back delete leaves the call and no job', async () => {
    await seedCall();
    const s = services();
    const queue = recordingDeletionQueue(s);
    await expect(
      deleteCall(s, ORG, 'call_jobsend_1', async (tx, data) => {
        await queue(tx, data);
        throw new RolledBack('rolled back after the send');
      }),
    ).rejects.toThrow(RolledBack);
    expect(await edge.get(sentIds[0] as string)).toBeNull();
    const kept = await withOrg(s.db, ORG, (tx) =>
      orgDb(tx).selectFrom('calls').select('id').where('id', '=', 'call_jobsend_1').execute(),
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
        send: async () => null,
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

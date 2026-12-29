// Jobs sent in the caller's transaction (packages/jobs README, "Sending in your transaction"), against
// real pg-boss: a greeting's conversion exists only if the transaction that queued it commits. The
// recording deletion's tests moved with it to modules/calls/history.

import type { OrgId } from '@devresponse/voice-contracts';
import { FakeUploadService } from '@devresponse/voice-contracts/fakes';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { type JobSender, type Jobs, startJobs } from '@devresponse/voice-jobs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { greetingQueue } from '../src/agent-routes.ts';
import { createAgent } from '../src/agents.ts';
import { convertGreetingJob } from '../src/jobs.ts';
import { asPlatform, ManualClock, memoryLogger, servicesFor, storeUpload } from './helpers.ts';

const database = useTestDatabase();
const ORG: OrgId = 'org_jobsend_a';
const clock = new ManualClock();

let edge: Jobs;
let sentIds: string[];
let uploads: FakeUploadService;

function services() {
  const send: JobSender = async (definition, data, options) => {
    const id = await edge.send(definition, data, options);
    if (id !== null) sentIds.push(id);
    return id;
  };
  return servicesFor(database, { now: clock.now, send, domains: { uploads } });
}

class RolledBack extends Error {}

beforeAll(async () => {
  edge = await startJobs({
    db: database.db,
    connectionString: database.url,
    definitions: [convertGreetingJob],
    work: false,
    logger: memoryLogger().logger,
    stopTimeoutMs: 2_000,
  });
});

afterAll(async () => {
  await edge?.stop();
});

beforeEach(async () => {
  await asPlatform(database, 'core', async (db) => {
    await db.deleteFrom('core.agents').where('org_id', '=', ORG).execute();
    await db.deleteFrom('core.uploads').where('org_id', '=', ORG).execute();
    await db.deleteFrom('core.orgs').where('id', '=', ORG).execute();
  });
  await database.seedOrg(ORG, { name: 'Jobs Acme' });
  sentIds = [];
  uploads = new FakeUploadService({ now: clock.now });
});

async function greetingUpload(): Promise<string> {
  const id = uploads.seedUpload(ORG, {
    kind: 'greeting',
    fileName: 'hello.wav',
    status: 'ready',
    checkedType: 'wav',
    size: 4_000,
  }).id;
  await storeUpload(database, ORG, id);
  return id;
}

describe('greetings.convert, sent in the agent’s transaction', () => {
  it('leaves no job when the agent change rolls back, and one when it commits', async () => {
    const s = services();
    const fields = (upload: string) => ({
      name: 'Desk',
      languages: ['en-CA'],
      greeting: { text: 'Hello', upload_id: upload },
    });
    const first = await greetingUpload();
    await expect(
      withOrg(s.db, ORG, async (tx) => {
        await createAgent(s, tx, fields(first), greetingQueue(s));
        throw new RolledBack('rolled back after the send');
      }),
    ).rejects.toThrow(RolledBack);
    expect(sentIds).toHaveLength(1);
    expect(await edge.get(sentIds[0] as string)).toBeNull();

    // The fake upload service isn't transactional, so the committed change attaches a second upload.
    const upload = await greetingUpload();
    const agent = await withOrg(s.db, ORG, (tx) => createAgent(s, tx, fields(upload), greetingQueue(s)));
    expect(sentIds).toHaveLength(2);
    const job = await edge.get(sentIds[1] as string);
    expect(job).toMatchObject({ name: 'greetings.convert', orgId: ORG });
    expect(agent.greeting_upload_id).toBe(upload);
  });
});

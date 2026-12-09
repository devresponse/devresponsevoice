// W1-SAFE's jobs (AGENTS.md rule 4; docs/briefs/W1-SAFE.md). Job data carries IDs only.
// - `safety_net.map_sync`: every minute, for every Twilio account holding Voice's trunks or numbers:
//   asks for a deployment where needed, points the account's trunks at its safety net and pushes the
//   map's changes (pass.ts; briefs Q24, Q25).
// - `safety_net.deploy`: deploys or updates the safety net in one account (accounts.ts), at most one
//   at a time per account.

import { jobServices } from '@devresponse/voice-api-kit';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { deployAccount } from './accounts.ts';
import { depsFrom } from './deps.ts';
import { mapSyncPass } from './pass.ts';

export const deployJob = defineJob({
  name: 'safety_net.deploy',
  data: z.strictObject({ credentialId: z.string().min(1) }),
  policy: 'stately',
  retry: { limit: 5, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 900,
  async run(job) {
    await deployAccount(depsFrom(jobServices(job), job.signal), job.data.credentialId);
  },
});

export const mapSyncJob = defineJob({
  name: 'safety_net.map_sync',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 0 },
  timeoutSeconds: 300,
  schedules: [{ cron: '* * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    await mapSyncPass(depsFrom(jobServices(job), job.signal), async (credentialId) => {
      await job.send(deployJob, { credentialId }, { singletonKey: credentialId });
    });
  },
});

export const jobs = [mapSyncJob, deployJob];

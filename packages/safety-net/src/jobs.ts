// W1-SAFE's jobs (AGENTS.md rule 4; docs/briefs/W1-SAFE.md). Job data carries IDs only.
// - `safety_net.map_sync`: every minute, for every Twilio account holding Voice's trunks or numbers:
//   asks for a deployment where needed, points the account's trunks at its safety net and pushes the
//   map's changes (pass.ts; briefs Q24, Q25).
// - `safety_net.deploy`: deploys or updates the safety net in one account (accounts.ts), at most one
//   at a time per account.
// - `safety_net.import`: every minute, turns each account's voicemails into messages, counts the calls
//   the safety net took and checks old calls for a lost recording (import.ts; briefs Q26, Q27).
// - `safety_net.purge`: nightly at 03:37 UTC, deletes voicemail recordings past each organization's
//   recording retention (purge.ts).

import { jobServices } from '@devresponse/voice-api-kit';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { deployAccount } from './accounts.ts';
import { depsFrom } from './deps.ts';
import { importPass } from './import.ts';
import { mapSyncPass } from './pass.ts';
import { purgeVoicemailRecordings } from './purge.ts';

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

export const importJob = defineJob({
  name: 'safety_net.import',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 0 },
  timeoutSeconds: 300,
  schedules: [{ cron: '* * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    await importPass(depsFrom(jobServices(job), job.signal));
  },
});

export const purgeJob = defineJob({
  name: 'safety_net.purge',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 1_800,
  schedules: [{ cron: '37 3 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    await purgeVoicemailRecordings(depsFrom(jobServices(job), job.signal));
  },
});

export const jobs = [mapSyncJob, deployJob, importJob, purgeJob];

// The sms module's jobs (AGENTS.md rule 4): `sms.send`, one per queued text (deliver.ts), and
// `sms.retention`, nightly at 04:37 UTC, the purge of texts past each organization's retention
// (retention.ts).

import { jobServices } from '@devresponse/voice-api-kit';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { sendJob } from './deliver.ts';
import { purgeTexts } from './retention.ts';

export const retentionJob = defineJob({
  name: 'sms.retention',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 1_800,
  schedules: [{ cron: '37 4 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    await purgeTexts(job.db, { now: jobServices(job).now(), logger: job.logger, signal: job.signal });
  },
});

export { sendJob };

export const jobs = [sendJob, retentionJob];

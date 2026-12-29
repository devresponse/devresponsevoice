// This package's jobs (AGENTS.md rule 4). Job data carries IDs only.
// - `calls.voicemail_email`: one safety-net voicemail's staff email (voicemail-email.ts; IN-10).
// - `calls.messages_retention`: nightly at 03:27 UTC, deletes messages and clears proof words older
//   than each organization's transcript retention (retention.ts; QUESTIONS.md Q14).
// Both were `appointments.*` jobs before messages moved to the calls module.

import { jobServices } from '@devresponse/voice-api-kit';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { purgeExpiredContent } from './retention.ts';
import { voicemailEmailJob } from './voicemail-email.ts';

export { voicemailEmailJob };

export const retentionJob = defineJob({
  name: 'calls.messages_retention',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 1_800,
  schedules: [{ cron: '27 3 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    await purgeExpiredContent(job.db, jobServices(job).now(), job.logger);
  },
});

export const jobs = [voicemailEmailJob, retentionJob];

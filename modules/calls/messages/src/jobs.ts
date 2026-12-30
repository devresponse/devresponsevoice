// This package's jobs (AGENTS.md rule 4). Job data carries IDs only.
// - `calls.voicemail_email`: one safety-net voicemail's staff email (voicemail-email.ts; IN-10).
// - `calls.messages_retention`: nightly at 03:27 UTC, deletes messages and clears proof words older
//   than each organization's transcript retention (retention.ts; QUESTIONS.md Q14).
// - `calls.code_message_send`: sends one code by text or call; `calls.code_message_email`: one link by email;
//   and `calls.code_messages_purge`, nightly at 03:31 UTC, deletes those older than 30 days (code-messages.ts; contracts Q280).
// The first two were `appointments.*` jobs before messages moved to the calls module.

import { jobServices } from '@devresponse/voice-api-kit';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { codeMessageEmailJob, codeMessageSendJob, purgeCodeMessages } from './code-messages.ts';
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

export const codeMessagesPurgeJob = defineJob({
  name: 'calls.code_messages_purge',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 600,
  schedules: [{ cron: '31 3 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    await purgeCodeMessages(jobServices(job));
  },
});

export const jobs = [voicemailEmailJob, retentionJob, codeMessageSendJob, codeMessageEmailJob, codeMessagesPurgeJob];

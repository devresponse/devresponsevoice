// W1-APPT's jobs (AGENTS.md rule 4). Job data carries IDs only.
// - `appointments.staff_email`: one call's staff email (staff-emails.ts; 10.4 "Staff emails").
// - `appointments.voicemail_email`: one safety-net voicemail's staff email (staff-emails.ts; IN-10).
// - `appointments.retention`: nightly at 03:27 UTC, deletes messages and clears proof words older
//   than each organization's transcript retention (retention.ts; QUESTIONS.md Q14).

import { jobServices } from '@devresponse/voice-api-kit';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { purgeExpiredContent } from './retention.ts';
import { staffEmailJob, voicemailEmailJob } from './staff-emails.ts';

export { staffEmailJob, voicemailEmailJob };

export const retentionJob = defineJob({
  name: 'appointments.retention',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 1_800,
  schedules: [{ cron: '27 3 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    await purgeExpiredContent(job.db, jobServices(job).now(), job.logger);
  },
});

export const jobs = [staffEmailJob, voicemailEmailJob, retentionJob];

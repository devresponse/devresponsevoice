// W2-TASK's jobs (AGENTS.md rule 4). Job data carries IDs only.
// - `call_tasks.purge`: nightly at 03:43 UTC, deletes closed tasks past each organization's
//   transcript retention (purge.ts; briefs QUESTIONS.md Q43).

import { jobServices } from '@devresponse/voice-api-kit';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { purgeClosedTasks } from './purge.ts';

export const purgeJob = defineJob({
  name: 'call_tasks.purge',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 1_800,
  schedules: [{ cron: '43 3 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    await purgeClosedTasks(jobServices(job));
  },
});

export const jobs = [purgeJob];

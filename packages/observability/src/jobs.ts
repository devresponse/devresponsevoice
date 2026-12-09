// W1-OPS's jobs (AGENTS.md rule 4; packages/jobs README). Job data carries IDs only.
// - `observability.roll_up`: hourly at :23, rolls the metric store's minute rows older than
//   METRIC_STORE.MINUTES_KEPT_MS into hours and deletes hour rows past 13 months (store.ts; docs/briefs
//   QUESTIONS.md Q30).

import { jobServices } from '@devresponse/voice-api-kit';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { rollUpMetricStore } from './store.ts';

export const rollUpJob = defineJob({
  name: 'observability.roll_up',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 2, delaySeconds: 300, backoff: true, maxDelaySeconds: 1_800 },
  timeoutSeconds: 900,
  schedules: [{ cron: '23 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const found = jobServices(job);
    const done = await rollUpMetricStore(job.db, found.now());
    if (done.rolledUp > 0 || done.deleted > 0) found.logger.info('observability.rolled_up', done);
  },
});

export const jobs = [rollUpJob];

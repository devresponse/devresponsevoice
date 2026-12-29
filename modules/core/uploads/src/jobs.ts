// The uploads package's job (design 10.9: "Uploads never finished, and uploads finished but never
// attached, are deleted after 24 hours"; contracts Q179; AGENTS.md rule 4).
// - `uploads.cleanup`: every 15 minutes, platform-wide, deletes the uploads whose 24 hours are up and
//   that aren't attached, rows before objects (service.ts). Its data is empty: no IDs to carry.

import { jobServices } from '@devresponse/voice-api-kit';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { uploadsOf } from './context.ts';

export const cleanupUploads = defineJob({
  name: 'uploads.cleanup',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 600,
  schedules: [{ cron: '*/15 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const result = await uploadsOf(jobServices(job)).cleanupExpired({ signal: job.signal });
    job.logger.info('upload cleanup finished', { deleted: result.deleted, failed_objects: result.failedObjects });
  },
});

export const jobs = [cleanupUploads];

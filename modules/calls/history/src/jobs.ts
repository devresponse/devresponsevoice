// The call history's jobs (AGENTS.md rule 4; packages/jobs README): the deletion of a deleted call's
// recording (10.4; QUESTIONS.md Q25 of the org API) and the nightly purge of call content past each
// organization's retention (12).

import { jobServices } from '@devresponse/voice-api-kit';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { deleteRecording } from './calls.ts';
import { purgeExpiredCalls } from './retention.ts';

/**
 * Deletes a deleted call's recording in every store (calls.ts, `deleteRecording`). Sent in the
 * transaction that deletes the call, so it exists only once the row is gone. A run that a store fails
 * throws and is tried again, for about a day; a job that still fails then is a dead letter
 * (`job.dead`) and the runbook says what to do.
 */
export const deleteRecordingJob = defineJob({
  name: 'calls.delete_recording',
  data: z.strictObject({ orgId: z.string().min(1), callId: z.string().min(1), key: z.string().min(1).max(512) }),
  policy: 'standard',
  timeoutSeconds: 300,
  // 60 s doubling, at most 1 hour apart: 30 retries cover about a day.
  retry: { limit: 30, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  async run(job) {
    await deleteRecording(jobServices(job), job.data);
    job.logger.info('recording of a deleted call deleted', { call: job.data.callId });
  },
});

/**
 * The nightly purge of recordings, turns and summaries (12; retention.ts), at 03:17 UTC as the
 * retention purge before the split, one run at a time. A failed run is tried again later in the night;
 * anything it left is picked up the next night anyway.
 */
export const purgeCallRetentionJob = defineJob({
  name: 'calls.retention_purge',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 3_600,
  retry: { limit: 2, delaySeconds: 900, backoff: false },
  schedules: [{ cron: '17 3 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const counts = await purgeExpiredCalls(jobServices(job));
    job.logger.info('call retention purge done', { ...counts });
  },
});

export const jobs = [deleteRecordingJob, purgeCallRetentionJob];

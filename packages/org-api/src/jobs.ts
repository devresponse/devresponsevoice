// W1-API's jobs (AGENTS.md rule 4; packages/jobs README): the kit organization sync every 5 minutes
// (6.4; KIT_SYNC.ORG_SYNC_INTERVAL_MS), the conversion of an agent's recorded greeting (10.9 step 5), the
// deletion of a deleted call's recording (10.4; QUESTIONS.md Q25) and the nightly retention purge (12).

import { jobServices } from '@devresponse/voice-api-kit';
import { KIT_SYNC } from '@devresponse/voice-contracts';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { deleteRecording } from './calls.ts';
import { convertGreeting } from './greetings.ts';
import { kitClientFor } from './kit.ts';
import { syncOrganizations } from './org-sync.ts';
import { purgeExpired } from './retention.ts';

/** KIT_SYNC.ORG_SYNC_INTERVAL_MS as a cron step, in minutes. */
const SYNC_EVERY_MINUTES = KIT_SYNC.ORG_SYNC_INTERVAL_MS / 60_000;

export const syncOrgsJob = defineJob({
  name: 'orgs.sync',
  data: z.strictObject({}),
  policy: 'exclusive',
  // A run that can't finish within one interval is cut, and the next one starts fresh.
  timeoutSeconds: (KIT_SYNC.ORG_SYNC_INTERVAL_MS / 1000) * 0.8,
  // A failed read is never retried here: the next run, 5 minutes later, reads again.
  retry: { limit: 0 },
  schedules: [{ cron: `*/${SYNC_EVERY_MINUTES} * * * *`, tz: 'UTC', data: {} }],
  async run(job) {
    const services = jobServices(job);
    const outcomes = await syncOrganizations({
      db: services.db,
      kit: kitClientFor(services),
      logger: job.logger,
      now: services.now,
    });
    const counts: Record<string, number> = {};
    for (const outcome of outcomes.values()) counts[outcome] = (counts[outcome] ?? 0) + 1;
    job.logger.info('organization sync done', { organizations: outcomes.size, ...counts });
  },
});

/**
 * Converts an agent's recorded greeting to the engines' clip formats (greetings.ts). Sent in the
 * transaction that attaches the upload, keyed by the upload, so a resend while one waits is dropped.
 * A run that finds the agent no longer holds the upload does nothing.
 */
export const convertGreetingJob = defineJob({
  name: 'greetings.convert',
  data: z.strictObject({ orgId: z.string().min(1), agentId: z.string().min(1), uploadId: z.string().min(1) }),
  policy: 'singleton',
  // Each format may take the parser's 60 s twice (two kills), and there are few formats.
  timeoutSeconds: 600,
  retry: { limit: 5, delaySeconds: 30, backoff: true },
  async run(job) {
    const result = await convertGreeting(jobServices(job), job.data, job.logger);
    job.logger.info('greeting conversion done', {
      outcome: result.outcome,
      ...(result.outcome === 'converted' ? { stored: result.stored.length, failed: result.failed.length } : {}),
    });
  },
});

/**
 * The nightly retention purge (12; retention.ts), at 03:17 UTC, one run at a time. A failed run is
 * tried again later in the night; anything it left is picked up the next night anyway.
 */
export const purgeRetentionJob = defineJob({
  name: 'retention.purge',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 3_600,
  retry: { limit: 2, delaySeconds: 900, backoff: false },
  schedules: [{ cron: '17 3 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const counts = await purgeExpired(jobServices(job));
    job.logger.info('retention purge done', { ...counts });
  },
});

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

export const jobs = [syncOrgsJob, convertGreetingJob, deleteRecordingJob, purgeRetentionJob];

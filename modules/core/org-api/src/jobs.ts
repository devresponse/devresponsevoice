// W1-API's jobs (AGENTS.md rule 4; packages/jobs README): the kit organization sync every 5 minutes
// (6.4; KIT_SYNC.ORG_SYNC_INTERVAL_MS), the conversion of an agent's recorded greeting (10.9 step 5), the
// deletion of a deleted call's recording (10.4; QUESTIONS.md Q25), the nightly retention purge (12), the
// organization purge (7.7) and the keeper of the organizations' trunks, every minute (7.5 "Trunks").

import { jobServices } from '@devresponse/voice-api-kit';
import { KIT_SYNC } from '@devresponse/voice-contracts';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { deleteRecording } from './calls.ts';
import { convertGreeting } from './greetings.ts';
import { kitClientFor } from './kit.ts';
import { duePurges, purgeOrg, runningPurges, startPurge } from './org-purge.ts';
import { syncOrganizations } from './org-sync.ts';
import { keepOrgTrunks } from './org-trunks.ts';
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

/**
 * Purges one organization (org-purge.ts; 7.7), keyed by the organization so one purge of it waits or
 * runs at a time. Sent with the `deletions` row that starts it, and by every sweep while it runs. Each
 * step is safe to run twice, so a failed attempt is tried again, for about a day; one that still fails
 * is a dead letter (`job.dead`), and the next night's sweep queues it again.
 */
export const purgeOrgJob = defineJob({
  name: 'orgs.purge',
  data: z.strictObject({ orgId: z.string().min(1), deletionId: z.string().min(1) }),
  policy: 'exclusive',
  timeoutSeconds: 3_600,
  retry: { limit: 30, delaySeconds: 60, backoff: true, maxDelaySeconds: 3_600 },
  async run(job) {
    const outcome = await purgeOrg(jobServices(job), job.data);
    job.logger.info('organization purge done', { org: job.data.orgId, deletion: job.data.deletionId, outcome });
  },
});

/**
 * The nightly sweep, at 03:47 UTC after the retention purge: starts the purge of every organization
 * whose retention since the kit deleted it has ended, and queues every `running` purge again, including
 * the ones a restore's replay wrote back (infra QUESTIONS.md Q2).
 */
export const sweepPurgesJob = defineJob({
  name: 'orgs.purge_sweep',
  data: z.strictObject({}),
  policy: 'exclusive',
  timeoutSeconds: 900,
  retry: { limit: 2, delaySeconds: 900, backoff: false },
  schedules: [{ cron: '47 3 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const s = jobServices(job);
    let started = 0;
    for (const orgId of await duePurges(s)) {
      const id = await startPurge(s, orgId, async (tx, task) => {
        await s.jobs.send(purgeOrgJob, task, { tx, singletonKey: task.orgId });
      });
      if (id !== null) started += 1;
    }
    const running = await runningPurges(s);
    for (const task of running) await s.jobs.send(purgeOrgJob, task, { singletonKey: task.orgId });
    job.logger.info('organization purge sweep done', { started, running: running.length });
  },
});

/**
 * The keeper of the organizations' trunks (org-trunks.ts; 7.5 "Trunks"; QUESTIONS.md Q34): every
 * minute, one pass at a time and at most one waiting, as the server keeps the operator's trunk
 * (`server.platform_trunk`), so passes never pile up while a carrier is slow to answer. A failed pass
 * isn't retried: the next minute's compares every trunk again.
 */
export const keepOrgTrunksJob = defineJob({
  name: 'orgs.keep_trunks',
  data: z.strictObject({}),
  policy: 'stately',
  retry: { limit: 0 },
  timeoutSeconds: 120,
  schedules: [{ cron: '* * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const pass = await keepOrgTrunks(jobServices(job));
    if (pass.changed.length === 0 && pass.failed.length === 0) return;
    job.logger.info('organization trunk pass done', {
      changed: pass.changed.length,
      unchanged: pass.unchanged.length,
      failed: pass.failed.length,
    });
  },
});

export const jobs = [
  syncOrgsJob,
  convertGreetingJob,
  deleteRecordingJob,
  purgeRetentionJob,
  sweepPurgesJob,
  purgeOrgJob,
  keepOrgTrunksJob,
];

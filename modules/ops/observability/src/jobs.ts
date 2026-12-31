// W1-OPS's jobs (AGENTS.md rule 4; packages/jobs README). Job data carries IDs only.
// - `observability.roll_up`: hourly at :23, rolls the metric store's minute rows older than
//   METRIC_STORE.MINUTES_KEPT_MS into hours and deletes hour rows past 13 months (store.ts; docs/briefs
//   QUESTIONS.md Q30), and probe results past PROBES_KEPT_MS.
// - `observability.purge_requests`: every 10 minutes, deletes the kept answers of Idempotency-Keys and the
//   rate limits' counts whose time is over (packages/api-kit shared-stores.ts).
// - `observability.api_checks`: every minute, `check()` on every Ready and Live adapter, recorded as
//   health samples (api-checks.ts; docs/briefs QUESTIONS.md Q33).
// - `observability.probe_call`: every 5 minutes, one synthetic probe call at a time (probes.ts;
//   docs/briefs QUESTIONS.md Q32). Off while its settings are unset or the carrier can't place one.
// - `observability.digest`: daily at 12:00 UTC, the digest by email (digest.ts). Off while
//   OBSERVABILITY_DIGEST_EMAILS is unset.

import { domain, jobServices, purgeSharedRequests } from '@devresponse/voice-api-kit';
import { SYNTHETIC_PROBES } from '@devresponse/voice-contracts';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { runApiChecks } from './api-checks.ts';
import { DIGEST, sendDigest } from './digest.ts';
import { env } from './env.ts';
import { probeTarget } from './probe-settings.ts';
import { runProbe } from './probes.ts';
import { rollUpMetricStore } from './store.ts';
import { platform } from './tables.ts';

/** Probe results are kept this long (GET /v1/ops/probes shows 24 hours; the digest a day). */
export const PROBES_KEPT_MS = 30 * 24 * 3_600_000;

const MINUTE_MS = 60_000;
if (SYNTHETIC_PROBES.API_CHECK_INTERVAL_MS !== MINUTE_MS || SYNTHETIC_PROBES.LIVE_PATH_INTERVAL_MS !== 5 * MINUTE_MS) {
  // The schedules below are cron expressions for these intervals: change both together.
  throw new Error('observability: SYNTHETIC_PROBES intervals no longer match the job schedules');
}

export const rollUpJob = defineJob({
  name: 'observability.roll_up',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 2, delaySeconds: 300, backoff: true, maxDelaySeconds: 1_800 },
  timeoutSeconds: 900,
  schedules: [{ cron: '23 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const found = jobServices(job);
    const now = found.now();
    const done = await rollUpMetricStore(job.db, now);
    const probes = await platform(job.db, (q) =>
      q
        .deleteFrom('ops.probes')
        .where('placed_at', '<', new Date(now.getTime() - PROBES_KEPT_MS))
        .executeTakeFirst(),
    );
    const probesDeleted = Number(probes.numDeletedRows);
    if (done.rolledUp > 0 || done.deleted > 0 || probesDeleted > 0) {
      found.logger.info('observability.rolled_up', { ...done, probesDeleted });
    }
  },
});

export const purgeRequestsJob = defineJob({
  name: 'observability.purge_requests',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 0 },
  timeoutSeconds: 300,
  schedules: [{ cron: '*/10 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const found = jobServices(job);
    const deleted = await purgeSharedRequests(job.db, found.now());
    if (deleted.answers > 0 || deleted.counts > 0) found.logger.info('observability.requests_purged', deleted);
  },
});

export const apiChecksJob = defineJob({
  name: 'observability.api_checks',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 0 },
  timeoutSeconds: 50,
  schedules: [{ cron: '* * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const found = jobServices(job);
    await runApiChecks({
      lookup: found.adapters,
      health: domain(found, 'health'),
      credentials: domain(found, 'credentials'),
      now: found.now,
      logger: found.logger,
    });
  },
});

export const probeCallJob = defineJob({
  name: 'observability.probe_call',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 0 },
  timeoutSeconds: 240,
  schedules: [{ cron: '*/5 * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const found = jobServices(job);
    const target = probeTarget(env.read());
    if (target === null) return; // Off: the digest says so.
    const result = await runProbe(
      {
        db: job.db,
        lookup: found.adapters,
        health: domain(found, 'health'),
        now: found.now,
        logger: found.logger,
        signal: job.signal,
      },
      target,
    );
    if (result !== null && !result.ok) {
      found.logger.warn('observability.probe_failed', {
        engine: result.engine,
        carrier: result.carrier,
        failure: result.failure,
      });
    }
  },
});

export const digestJob = defineJob({
  name: 'observability.digest',
  data: z.strictObject({}),
  policy: 'exclusive',
  // A retry resends only where the mail wasn't accepted: the mail's idempotency key is the day.
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 300,
  schedules: [{ cron: DIGEST.CRON, tz: 'UTC', data: {} }],
  async run(job) {
    await sendDigest({ services: jobServices(job), settings: env.read() });
  },
});

export const jobs = [rollUpJob, apiChecksJob, probeCallJob, digestJob];

// W1-API's jobs (AGENTS.md rule 4; packages/jobs README): the kit organization sync every 5 minutes
// (6.4; KIT_SYNC.ORG_SYNC_INTERVAL_MS).

import { jobServices } from '@devresponse/voice-api-kit';
import { KIT_SYNC } from '@devresponse/voice-contracts';
import { defineJob } from '@devresponse/voice-jobs';
import { z } from 'zod';
import { kitClientFor } from './kit.ts';
import { syncOrganizations } from './org-sync.ts';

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

export const jobs = [syncOrgsJob];

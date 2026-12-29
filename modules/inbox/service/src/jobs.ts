// This package's jobs (AGENTS.md rule 4). Job data carries IDs only.
// - `inbox.unsnooze`: every minute, reopens the conversations whose snooze has run out and emits
//   inbox.conversation.updated.v1 for each (unsnooze.ts).
// - `inbox.partitions`: daily, makes sure inbox.items has its monthly partitions for this month and
//   the next three, so the default partition stays empty (baseline, inbox.ensure_partitions).
// - `inbox.rebuild`: on demand, recomputes the conversation summaries of one organization (or all),
//   recorded in inbox.rebuilds (rebuild.ts; runbook.md "Rebuilding").

import { jobServices } from '@devresponse/voice-api-kit';
import { inModulePlatform, withPlatform } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import { sql } from 'kysely';
import { z } from 'zod';
import { rebuildSummaries } from './rebuild.ts';
import { unsnoozeDue } from './unsnooze.ts';

export const unsnoozeJob = defineJob({
  name: 'inbox.unsnooze',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 2, delaySeconds: 30, backoff: false },
  timeoutSeconds: 300,
  schedules: [{ cron: '* * * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const reopened = await unsnoozeDue(job.db, jobServices(job).now());
    if (reopened > 0) job.logger.info('inbox.unsnooze', { reopened });
  },
});

export const partitionsJob = defineJob({
  name: 'inbox.partitions',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 300,
  schedules: [{ cron: '17 2 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    const created = await withPlatform(job.db, (tx) =>
      inModulePlatform(tx, 'inbox', (trx) =>
        sql<{ n: number }>`select inbox.ensure_partitions(current_date, 3) as n`.execute(trx),
      ),
    );
    const n = created.rows[0]?.n ?? 0;
    if (n > 0) job.logger.info('inbox.partitions', { created: n });
  },
});

export const rebuildJob = defineJob({
  name: 'inbox.rebuild',
  data: z.strictObject({ orgId: z.string().min(1).nullable() }),
  policy: 'exclusive',
  retry: { limit: 1, delaySeconds: 600, backoff: false },
  timeoutSeconds: 3_600,
  async run(job) {
    const { id, counts } = await rebuildSummaries(job.db, job.data.orgId, jobServices(job).now());
    job.logger.info('inbox.rebuild', { rebuild_id: id, ...counts });
  },
});

export const jobs = [unsnoozeJob, partitionsJob, rebuildJob];

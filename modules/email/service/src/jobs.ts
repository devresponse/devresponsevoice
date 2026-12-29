// The email module's jobs (AGENTS.md rule 4): `email.send` (send.ts), and `email.retention`, nightly at
// 04:17 UTC (12 "Retention": "A nightly job purges what has expired"). Mail follows the organization's
// transcript retention (`calls.org_settings.transcript_retention_days`, read as the calls module;
// cross-module.ts), or 1 year by default. For each organization, in batches: the mails' objects are
// deleted in every store, then their rows, each emitted as `email.message.deleted.v1` so the inbox lets
// it go too; a thread left with no mail is deleted, and the others' counts follow.

import { jobServices, type Services } from '@devresponse/voice-api-kit';
import { RETENTION_DEFAULTS } from '@devresponse/voice-contracts';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { defineJob } from '@devresponse/voice-jobs';
import { sql } from 'kysely';
import { z } from 'zod';
import { transcriptRetentionDays } from './cross-module.ts';
import { emitDeleted } from './events.ts';
import { scoped } from './scope.ts';
import { sendJob } from './send.ts';
import { deleteMessageObjects } from './storage.ts';

export const RETENTION_BATCH = 200;
const DAY_MS = 86_400_000;

/** The oldest time an organization's mail is kept from: its transcript retention before `now`. */
export function retentionCutoff(now: Date, days: number | null): Date {
  if (days !== null) return new Date(now.getTime() - days * DAY_MS);
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - RETENTION_DEFAULTS.TRANSCRIPTS_YEARS);
  return cutoff;
}

/** Deletes one organization's mail older than its retention. Answers how many mails and threads went. */
export async function purgeOrgEmail(
  s: Services,
  orgId: string,
  options: { batch?: number; signal?: AbortSignal } = {},
): Promise<{ messages: number; threads: number }> {
  const batch = options.batch ?? RETENTION_BATCH;
  const now = s.now();
  const days = await withPlatform(s.db, (tx) => transcriptRetentionDays(tx, orgId));
  const cutoff = retentionCutoff(now, days);
  let messages = 0;
  let threads = 0;
  for (;;) {
    options.signal?.throwIfAborted();
    const old = await withOrg(s.db, orgId, (tx) =>
      scoped(tx, (trx) =>
        trx
          .selectFrom('email.messages')
          .select('id')
          .where('occurred_at', '<', cutoff)
          .orderBy('occurred_at')
          .orderBy('id')
          .limit(batch)
          .execute(),
      ),
    );
    if (old.length === 0) break;
    // The objects first: a row whose objects a store kept stays, so the next run tries again.
    for (const row of old) await deleteMessageObjects(s.adapters, orgId, row.id);
    const gone = await withOrg(s.db, orgId, (tx) =>
      scoped(tx, async (trx) => {
        const ids = old.map((row) => row.id);
        const rows = await trx
          .deleteFrom('email.messages as m')
          .using('email.threads as t')
          .whereRef('t.org_id', '=', 'm.org_id')
          .whereRef('t.id', '=', 'm.thread_id')
          .where('m.id', 'in', ids)
          .returning(['m.id', 'm.org_id', 'm.thread_id', 'm.occurred_at', 'm.version', 't.contact_id'])
          .execute();
        await emitDeleted(tx, rows);
        const touched = [...new Set(rows.map((row) => row.thread_id))];
        if (touched.length === 0) return { messages: 0, threads: 0 };
        const emptied = await trx
          .deleteFrom('email.threads as t')
          .where('t.id', 'in', touched)
          .where((eb) =>
            eb.not(
              eb.exists(
                eb
                  .selectFrom('email.messages as m')
                  .select('m.id')
                  .whereRef('m.org_id', '=', 't.org_id')
                  .whereRef('m.thread_id', '=', 't.id'),
              ),
            ),
          )
          .executeTakeFirst();
        await trx
          .updateTable('email.threads as t')
          .set({
            message_count: sql<number>`(select count(*)::int from email.messages m where m.org_id = t.org_id and m.thread_id = t.id)`,
          })
          .where('t.id', 'in', touched)
          .execute();
        return { messages: rows.length, threads: Number(emptied.numDeletedRows) };
      }),
    );
    messages += gone.messages;
    threads += gone.threads;
    if (old.length < batch) break;
  }
  return { messages, threads };
}

/** The nightly purge over every organization that has mail. */
export async function purgeEmail(
  s: Services,
  options: { batch?: number; signal?: AbortSignal } = {},
): Promise<{ messages: number; threads: number }> {
  const orgs = await withPlatform(s.db, (tx) =>
    scoped(tx, (trx) => trx.selectFrom('email.threads').select('org_id').distinct().orderBy('org_id').execute()),
  );
  const total = { messages: 0, threads: 0 };
  for (const { org_id } of orgs) {
    const done = await purgeOrgEmail(s, org_id, options);
    total.messages += done.messages;
    total.threads += done.threads;
  }
  s.logger.info('email retention done', total);
  return total;
}

export const retentionJob = defineJob({
  name: 'email.retention',
  data: z.strictObject({}),
  policy: 'exclusive',
  retry: { limit: 3, delaySeconds: 600, backoff: true, maxDelaySeconds: 3_600 },
  timeoutSeconds: 1_800,
  schedules: [{ cron: '17 4 * * *', tz: 'UTC', data: {} }],
  async run(job) {
    await purgeEmail(jobServices(job), { signal: job.signal });
  },
});

export const jobs = [sendJob, retentionJob];

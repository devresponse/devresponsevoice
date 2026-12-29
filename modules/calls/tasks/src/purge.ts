// The nightly purge of closed call tasks (briefs QUESTIONS.md Q43, decided by Yuri on 9 December
// 2026; design 12 "Retention"). A task that is `done`, `expired`, `not_callable` or `cancelled` is
// kept for its organization's transcript retention (`calls.org_settings.transcript_retention_days`, else
// RETENTION_DEFAULTS.TRANSCRIPTS_YEARS calendar years, as W1-API's purge counts them), counted from
// when it closed, then deleted. Open tasks (`held`, `scheduled`, `in_progress`) are never purged,
// whatever their age. A task has no close time of its own: `updated_at` is it, since a closed task
// never changes again (QUESTIONS.md Q7). It runs as the calls module's platform role. A callback
// request that names the task keeps its message; its `callback_task_id` is set to null by the foreign
// key (ON DELETE SET NULL), as the old message kept an ID that answered 404.

import { RETENTION_DEFAULTS } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { inModule, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';

const DAY_MS = 86_400_000;
/** Rows deleted per statement. */
export const PURGE_BATCH = 500;
/** The statuses a task never leaves (CallTaskStatusSchema). */
export const CLOSED_STATUSES = ['done', 'expired', 'not_callable', 'cancelled'] as const;

/** What the purge reads of `Services`. */
export interface PurgeServices {
  db: Kysely<VoiceDatabase>;
  now(): Date;
  logger: Logger;
}

/** Tasks closed before this time are past the organization's retention. */
async function cutoff(s: PurgeServices, days: number | null): Promise<Date> {
  const now = s.now();
  if (days !== null) return new Date(now.getTime() - days * DAY_MS);
  // The default is calendar years (12), as the database counts them, like W1-API's purge.
  const row = await withPlatform(s.db, (tx) =>
    inModule(tx, 'calls', (trx) =>
      sql<{
        at: Date;
      }>`select (${now}::timestamptz - make_interval(years => ${RETENTION_DEFAULTS.TRANSCRIPTS_YEARS})) as at`.execute(
        trx,
      ),
    ),
  );
  return row.rows[0]?.at ?? now;
}

/** Deletes every organization's closed tasks past its retention; answers how many went. */
export async function purgeClosedTasks(s: PurgeServices): Promise<{ tasks: number }> {
  let total = 0;
  // Every organization with tasks, with its setting when it has one (no row: the default).
  const orgs = await withPlatform(s.db, (tx) =>
    inModule(tx, 'calls', (trx) =>
      trx
        .selectFrom('calls.tasks as t')
        .leftJoin('calls.org_settings as o', 'o.org_id', 't.org_id')
        .select(['t.org_id as id', 'o.transcript_retention_days'])
        .distinct()
        .orderBy('t.org_id')
        .execute(),
    ),
  );
  for (const org of orgs) {
    const before = await cutoff(s, org.transcript_retention_days);
    // Keyset paging by ID, one short transaction per batch.
    let after = '';
    for (;;) {
      const ids = await withPlatform(s.db, (tx) =>
        inModule(tx, 'calls', async (trx) => {
          const batch = await trx
            .selectFrom('calls.tasks as t')
            .select('t.id')
            .where('t.org_id', '=', org.id)
            .where('t.status', 'in', CLOSED_STATUSES)
            .where('t.updated_at', '<', before)
            .where('t.id', '>', after)
            .orderBy('t.id')
            .limit(PURGE_BATCH)
            .forUpdate()
            .execute();
          const found = batch.map((row) => row.id);
          if (found.length > 0) {
            // The status is checked again under the lock, so nothing that changed since is deleted.
            await trx
              .deleteFrom('calls.tasks')
              .where('org_id', '=', org.id)
              .where('id', 'in', found)
              .where('status', 'in', CLOSED_STATUSES)
              .execute();
          }
          return found;
        }),
      );
      if (ids.length === 0) break;
      total += ids.length;
      after = ids[ids.length - 1] ?? after;
      if (ids.length < PURGE_BATCH) break;
    }
  }
  if (total > 0) s.logger.info('closed call tasks purged', { tasks: total });
  return { tasks: total };
}

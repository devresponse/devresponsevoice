// The nightly purge of closed call tasks (briefs QUESTIONS.md Q43, decided by Yuri on 9 December
// 2026; design 12 "Retention"). A task that is `done`, `expired`, `not_callable` or `cancelled` is
// kept for its organization's transcript retention (`orgs.transcript_retention_days`, else
// RETENTION_DEFAULTS.TRANSCRIPTS_YEARS calendar years, as W1-API's purge counts them), counted from
// when it closed, then deleted. Open tasks (`held`, `scheduled`, `in_progress`) are never purged,
// whatever their age. A task has no close time of its own: `updated_at` is it, since a closed task
// never changes again (QUESTIONS.md Q7). Messages keep `callback_task_id`, which has no foreign key,
// so it then names a task that answers 404; the message stays.

import { RETENTION_DEFAULTS } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import type { TaskTables } from './tables.ts';

const DAY_MS = 86_400_000;
/** Rows deleted per statement. */
export const PURGE_BATCH = 500;
/** The statuses a task never leaves (CallTaskStatusSchema). */
export const CLOSED_STATUSES = ['done', 'expired', 'not_callable', 'cancelled'] as const;

type Db = Kysely<TaskTables & VoiceDatabase>;

function tables(tx: Parameters<typeof platformDb>[0]): Db {
  return platformDb<TaskTables & VoiceDatabase>(tx) as unknown as Db;
}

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
    sql<{
      at: Date;
    }>`select (${now}::timestamptz - make_interval(years => ${RETENTION_DEFAULTS.TRANSCRIPTS_YEARS})) as at`.execute(
      platformDb(tx),
    ),
  );
  return row.rows[0]?.at ?? now;
}

/** Deletes every organization's closed tasks past its retention; answers how many went. */
export async function purgeClosedTasks(s: PurgeServices): Promise<{ tasks: number }> {
  let total = 0;
  const orgs = await withPlatform(s.db, (tx) =>
    tables(tx).selectFrom('orgs').select(['id', 'transcript_retention_days']).orderBy('id').execute(),
  );
  for (const org of orgs) {
    const before = await cutoff(s, org.transcript_retention_days);
    // Keyset paging by ID, one short transaction per batch.
    let after = '';
    for (;;) {
      const ids = await withPlatform(s.db, async (tx) => {
        const batch = await tables(tx)
          .selectFrom('call_tasks')
          .select('id')
          .where('org_id', '=', org.id)
          .where('status', 'in', CLOSED_STATUSES)
          .where('updated_at', '<', before)
          .where('id', '>', after)
          .orderBy('id')
          .limit(PURGE_BATCH)
          .forUpdate()
          .execute();
        const found = batch.map((row) => row.id);
        if (found.length > 0) {
          // The status is checked again under the lock, so nothing that changed since is deleted.
          await tables(tx)
            .deleteFrom('call_tasks')
            .where('org_id', '=', org.id)
            .where('id', 'in', found)
            .where('status', 'in', CLOSED_STATUSES)
            .execute();
        }
        return found;
      });
      if (ids.length === 0) break;
      total += ids.length;
      after = ids[ids.length - 1] ?? after;
      if (ids.length < PURGE_BATCH) break;
    }
  }
  if (total > 0) s.logger.info('closed call tasks purged', { tasks: total });
  return { tasks: total };
}

// The nightly retention purge (design 12 "Retention"; briefs QUESTIONS.md Q14). For each organization,
// by its own settings or the defaults (RETENTION_DEFAULTS):
// - recordings older than its recording retention: the object in every store, then `recording_key`
//   set to null; a recording a store failed to delete keeps its key, so the next night tries again;
// - turns and summaries older than its transcript retention (days, or 1 calendar year by default);
// and, for every organization at once, usage older than 7 calendar years.
// Ages count from the call's start. Everything runs with `withPlatform`, which may delete from the
// append-only `call_turns` and `usage` (`voice_platform_may_purge`). Other owners purge their own tables.

import type { Services } from '@devresponse/voice-api-kit';
import { RETENTION_DEFAULTS } from '@devresponse/voice-contracts';
import { platformDb, withPlatform } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { deleteEverywhere } from './calls.ts';

const DAY_MS = 86_400_000;
/** Rows handled per statement, so no transaction holds many locks for long. */
export const PURGE_BATCH = 500;

export interface PurgeCounts {
  recordings: number;
  recordingsKept: number;
  turns: number;
  summaries: number;
  usage: number;
}

/** Where an organization's call content expires: calls started before these times. */
async function cutoffs(
  s: Services,
  org: { recording_retention_days: number | null; transcript_retention_days: number | null },
) {
  const now = s.now();
  const recordings = new Date(
    now.getTime() - (org.recording_retention_days ?? RETENTION_DEFAULTS.RECORDINGS_DAYS) * DAY_MS,
  );
  let transcripts: Date;
  if (org.transcript_retention_days !== null) {
    transcripts = new Date(now.getTime() - org.transcript_retention_days * DAY_MS);
  } else {
    // The default is calendar years (12), as the database counts them.
    const row = await withPlatform(s.db, (tx) =>
      sql<{
        at: Date;
      }>`select (${now}::timestamptz - make_interval(years => ${RETENTION_DEFAULTS.TRANSCRIPTS_YEARS})) as at`.execute(
        platformDb(tx),
      ),
    );
    transcripts = row.rows[0]?.at ?? now;
  }
  return { recordings, transcripts };
}

async function purgeRecordings(s: Services, orgId: string, before: Date, counts: PurgeCounts): Promise<void> {
  // Keys a store failed on stay, and are skipped for the rest of this run.
  const kept = new Set<string>();
  for (;;) {
    const batch = await withPlatform(s.db, (tx) => {
      let query = platformDb(tx)
        .selectFrom('calls')
        .select(['id', 'recording_key'])
        .where('org_id', '=', orgId)
        .where('recording_key', 'is not', null)
        .where('started_at', '<', before)
        .orderBy('id')
        .limit(PURGE_BATCH);
      if (kept.size > 0) query = query.where('id', 'not in', [...kept]);
      return query.execute();
    });
    if (batch.length === 0) {
      counts.recordingsKept += kept.size;
      return;
    }
    const done: string[] = [];
    for (const call of batch) {
      const failed = await deleteEverywhere(s, call.recording_key as string);
      if (failed.length === 0) done.push(call.id);
      else kept.add(call.id);
    }
    if (done.length > 0) {
      await withPlatform(s.db, (tx) =>
        platformDb(tx)
          .updateTable('calls')
          .set({ recording_key: null })
          .where('org_id', '=', orgId)
          .where('id', 'in', done)
          .execute(),
      );
    }
    counts.recordings += done.length;
  }
}

async function purgeTranscripts(s: Services, orgId: string, before: Date, counts: PurgeCounts): Promise<void> {
  await withPlatform(s.db, async (tx) => {
    const db = platformDb(tx);
    const turns = await db
      .deleteFrom('call_turns')
      .where('org_id', '=', orgId)
      .where(
        'call_id',
        'in',
        db.selectFrom('calls').select('id').where('org_id', '=', orgId).where('started_at', '<', before),
      )
      .executeTakeFirst();
    const summaries = await db
      .updateTable('calls')
      .set({ summary: null })
      .where('org_id', '=', orgId)
      .where('summary', 'is not', null)
      .where('started_at', '<', before)
      .executeTakeFirst();
    counts.turns += Number(turns.numDeletedRows);
    counts.summaries += Number(summaries.numUpdatedRows);
  });
}

async function purgeUsage(s: Services, counts: PurgeCounts): Promise<void> {
  const now = s.now();
  const deleted = await withPlatform(s.db, (tx) =>
    platformDb(tx)
      .deleteFrom('usage')
      .where(
        sql<boolean>`at < ${now}::timestamptz - make_interval(years => ${RETENTION_DEFAULTS.USAGE_LEDGER_INVOICES_YEARS})`,
      )
      .executeTakeFirst(),
  );
  counts.usage += Number(deleted.numDeletedRows);
}

/** One run of the retention purge over every organization. */
export async function purgeExpired(s: Services): Promise<PurgeCounts> {
  const counts: PurgeCounts = { recordings: 0, recordingsKept: 0, turns: 0, summaries: 0, usage: 0 };
  const orgs = await withPlatform(s.db, (tx) =>
    platformDb(tx)
      .selectFrom('orgs')
      .select(['id', 'recording_retention_days', 'transcript_retention_days'])
      .orderBy('id')
      .execute(),
  );
  for (const org of orgs) {
    const { recordings, transcripts } = await cutoffs(s, org);
    await purgeRecordings(s, org.id, recordings, counts);
    await purgeTranscripts(s, org.id, transcripts, counts);
  }
  await purgeUsage(s, counts);
  if (counts.recordingsKept > 0) {
    s.logger.error('retention purge left recordings a store could not delete: they are tried again tomorrow', {
      kept: counts.recordingsKept,
    });
  }
  return counts;
}

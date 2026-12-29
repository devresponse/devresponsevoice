// The nightly purge of call content past its retention (design 12 "Retention"; briefs QUESTIONS.md
// Q14), `calls.retention_purge`. For each organization with calls, by its own settings
// (calls.org_settings) or the defaults (RETENTION_DEFAULTS):
// - recordings older than its recording retention: the object in every store, then `recording_key`
//   set to null; a recording a store failed to delete keeps its key, so the next night tries again;
// - turns and summaries older than its transcript retention (days, or 1 calendar year by default);
// - engine events (`calls.engine_events`) of every ended call, whatever its age: the finish deletes a
//   call's events, and call setup drops those that arrive later, but rows left by an older build, or
//   by a finish that ran before that check, would keep the caller's words past their retention
//   (review item 13).
// Ages count from the call's start. Everything runs with `withPlatform` as the calls module, whose
// platform role may delete from the append-only `calls.turns`. Usage past 7 years is the org API's
// `retention.purge`, on billing.usage; other owners purge their own tables.

import type { Services } from '@devresponse/voice-api-kit';
import { RETENTION_DEFAULTS } from '@devresponse/voice-contracts';
import { withPlatform } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { deleteEverywhere } from './calls.ts';
import { calls } from './db.ts';

const DAY_MS = 86_400_000;
/** Rows handled per statement, so no transaction holds many locks for long. */
export const PURGE_BATCH = 500;

export interface CallPurgeCounts {
  recordings: number;
  recordingsKept: number;
  turns: number;
  summaries: number;
  engineEvents: number;
}

interface OrgRetention {
  org_id: string;
  recording_retention_days: number | null;
  transcript_retention_days: number | null;
}

/** Where an organization's call content expires: calls started before these times. */
async function cutoffs(s: Services, org: OrgRetention) {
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
      calls(tx, (db) =>
        sql<{
          at: Date;
        }>`select (${now}::timestamptz - make_interval(years => ${RETENTION_DEFAULTS.TRANSCRIPTS_YEARS})) as at`.execute(
          db,
        ),
      ),
    );
    transcripts = row.rows[0]?.at ?? now;
  }
  return { recordings, transcripts };
}

async function purgeRecordings(s: Services, orgId: string, before: Date, counts: CallPurgeCounts): Promise<void> {
  // Keys a store failed on stay, and are skipped for the rest of this run.
  const kept = new Set<string>();
  for (;;) {
    const batch = await withPlatform(s.db, (tx) =>
      calls(tx, (db) => {
        let query = db
          .selectFrom('calls.calls')
          .select(['id', 'recording_key'])
          .where('org_id', '=', orgId)
          .where('recording_key', 'is not', null)
          .where('started_at', '<', before)
          .orderBy('id')
          .limit(PURGE_BATCH);
        if (kept.size > 0) query = query.where('id', 'not in', [...kept]);
        return query.execute();
      }),
    );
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
        calls(tx, (db) =>
          db
            .updateTable('calls.calls')
            .set({ recording_key: null })
            .where('org_id', '=', orgId)
            .where('id', 'in', done)
            .execute(),
        ),
      );
    }
    counts.recordings += done.length;
  }
}

async function purgeTranscripts(s: Services, orgId: string, before: Date, counts: CallPurgeCounts): Promise<void> {
  await withPlatform(s.db, (tx) =>
    calls(tx, async (db) => {
      const turns = await db
        .deleteFrom('calls.turns')
        .where('org_id', '=', orgId)
        .where(
          'call_id',
          'in',
          db.selectFrom('calls.calls').select('id').where('org_id', '=', orgId).where('started_at', '<', before),
        )
        .executeTakeFirst();
      const summaries = await db
        .updateTable('calls.calls')
        .set({ summary: null })
        .where('org_id', '=', orgId)
        .where('summary', 'is not', null)
        .where('started_at', '<', before)
        .executeTakeFirst();
      counts.turns += Number(turns.numDeletedRows);
      counts.summaries += Number(summaries.numUpdatedRows);
    }),
  );
}

/** Deletes the engine events of ended calls, PURGE_BATCH at a time. */
async function purgeEndedEngineEvents(s: Services, counts: CallPurgeCounts): Promise<void> {
  for (;;) {
    const deleted = await withPlatform(s.db, (tx) =>
      calls(tx, (db) =>
        sql<{ n: string }>`
        with batch as (
          select e.call_id, e.event_id from calls.engine_events e
            join calls.calls c on c.id = e.call_id and c.org_id = e.org_id
           where c.ended_at is not null
           limit ${PURGE_BATCH})
        delete from calls.engine_events e using batch
         where e.call_id = batch.call_id and e.event_id = batch.event_id`.execute(db),
      ),
    );
    const n = Number(deleted.numAffectedRows ?? 0n);
    counts.engineEvents += n;
    if (n < PURGE_BATCH) return;
  }
}

/** One run of the call content purge over every organization with calls. */
export async function purgeExpiredCalls(s: Services): Promise<CallPurgeCounts> {
  const counts: CallPurgeCounts = { recordings: 0, recordingsKept: 0, turns: 0, summaries: 0, engineEvents: 0 };
  // An organization with no calls has nothing to purge; one with no settings row keeps the defaults.
  const orgs: OrgRetention[] = await withPlatform(s.db, (tx) =>
    calls(tx, (db) =>
      db
        .selectFrom(db.selectFrom('calls.calls').select('org_id').distinct().as('c'))
        .leftJoin('calls.org_settings as o', 'o.org_id', 'c.org_id')
        .select(['c.org_id', 'o.recording_retention_days', 'o.transcript_retention_days'])
        .orderBy('c.org_id')
        .execute(),
    ),
  );
  for (const org of orgs) {
    const { recordings, transcripts } = await cutoffs(s, org);
    await purgeRecordings(s, org.org_id, recordings, counts);
    await purgeTranscripts(s, org.org_id, transcripts, counts);
  }
  await purgeEndedEngineEvents(s, counts);
  if (counts.recordingsKept > 0) {
    s.logger.error('retention purge left recordings a store could not delete: they are tried again tomorrow', {
      kept: counts.recordingsKept,
    });
  }
  return counts;
}

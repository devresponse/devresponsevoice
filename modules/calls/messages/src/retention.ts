// This package's part of the nightly retention purge (design 12 "Retention"; briefs QUESTIONS.md
// Q14; QUESTIONS.md Q14 here). Design 12 sets no period for messages or the proof words, so they go
// when the organization's transcripts do: older than `transcript_retention_days`, or 1 calendar year
// by default (RETENTION_DEFAULTS), counted from when they were taken.
// - messages: deleted, with the caller's name, number and words;
// - the proof words confirm_subject kept (`call_verifications.proof`): set to null.
// Appointments stay until the organization deletes them or the organization purge does. Runs as the
// platform, in batches, so no transaction holds many locks for long.

import { RETENTION_DEFAULTS } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import type { AppointmentTables } from './tables.ts';

type Db = AppointmentTables & VoiceDatabase;

const DAY_MS = 86_400_000;
/** Rows handled per statement. */
export const RETENTION_BATCH = 500;

export interface RetentionCounts {
  messages: number;
  proofs: number;
}

/** Where an organization's transcripts expire: content taken before this time goes. */
async function transcriptCutoff(db: Kysely<VoiceDatabase>, now: Date, days: number | null): Promise<Date> {
  if (days !== null) return new Date(now.getTime() - days * DAY_MS);
  // The default is calendar years (12), as the database counts them.
  const row = await withPlatform(db, (tx) =>
    sql<{
      at: Date;
    }>`select (${now}::timestamptz - make_interval(years => ${RETENTION_DEFAULTS.TRANSCRIPTS_YEARS})) as at`.execute(
      platformDb(tx),
    ),
  );
  return row.rows[0]?.at ?? now;
}

/** One run over every organization. */
export async function purgeExpiredContent(
  db: Kysely<VoiceDatabase>,
  now: Date,
  logger: Logger,
): Promise<RetentionCounts> {
  const counts: RetentionCounts = { messages: 0, proofs: 0 };
  const orgs = await withPlatform(db, (tx) =>
    platformDb(tx).selectFrom('orgs').select(['id', 'transcript_retention_days']).orderBy('id').execute(),
  );
  for (const org of orgs) {
    const before = await transcriptCutoff(db, now, org.transcript_retention_days);
    for (;;) {
      const deleted = await withPlatform(db, (tx) =>
        platformDb<Db>(tx)
          .deleteFrom('messages')
          .where(
            'id',
            'in',
            platformDb<Db>(tx)
              .selectFrom('messages')
              .select('id')
              .where('org_id', '=', org.id)
              .where('created_at', '<', before)
              .limit(RETENTION_BATCH),
          )
          .executeTakeFirst(),
      );
      const n = Number(deleted.numDeletedRows);
      counts.messages += n;
      if (n < RETENTION_BATCH) break;
    }
    for (;;) {
      const cleared = await withPlatform(db, (tx) =>
        platformDb<Db>(tx)
          .updateTable('call_verifications')
          .set({ proof: null })
          .where(({ eb, refTuple, selectFrom }) =>
            eb(
              refTuple('org_id', 'call_id'),
              'in',
              selectFrom('call_verifications')
                .select(['org_id', 'call_id'])
                .where('org_id', '=', org.id)
                .where('proof', 'is not', null)
                .where('created_at', '<', before)
                .limit(RETENTION_BATCH)
                .$asTuple('org_id', 'call_id'),
            ),
          )
          .executeTakeFirst(),
      );
      const n = Number(cleared.numUpdatedRows);
      counts.proofs += n;
      if (n < RETENTION_BATCH) break;
    }
  }
  if (counts.messages + counts.proofs > 0) logger.info('appointments retention purge', { ...counts });
  return counts;
}

// This package's part of the nightly retention purge (design 12 "Retention"; briefs QUESTIONS.md
// Q14; QUESTIONS.md Q14 here). Design 12 sets no period for messages or the proof words, so they go
// when the organization's transcripts do: older than `calls.org_settings.transcript_retention_days`,
// or 1 calendar year by default (RETENTION_DEFAULTS), counted from when they were taken.
// - messages taken on calls (`calls.callback_requests`): deleted, with the caller's name, number and
//   words;
// - safety-net voicemails (`calls.voicemails`, source `safety_net`) with no recording kept: deleted.
//   One whose recording is still kept stays until the recording's own retention removes it (the
//   recording purge is the calls module's, not this package's);
// - chat hand-offs (`chat.handoff_requests`): deleted, as the chat module's platform role
//   (chat-handoffs.ts), as the old `messages` table's chat rows were;
// - the proof words confirm_subject kept (`calls.verifications.proof`): set to null.
// Runs as the calls module's platform role, in batches, so no transaction holds many locks for long.

import { RETENTION_DEFAULTS } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import {
  type AllTables,
  inModule,
  type PlatformTransaction,
  platformDb,
  type VoiceDatabase,
  withPlatform,
} from '@devresponse/voice-db';
import { type Kysely, sql, type Transaction } from 'kysely';
import { purgeChatHandoffs } from './chat-handoffs.ts';

/** Runs `work` as the calls module's platform role. */
function asCalls<T>(ptx: PlatformTransaction, work: (db: Transaction<AllTables>) => Promise<T>): Promise<T> {
  return inModule(ptx, 'calls', work);
}

const DAY_MS = 86_400_000;
/** Rows handled per statement. */
export const RETENTION_BATCH = 500;

export interface RetentionCounts {
  /** Messages taken on calls, safety-net voicemails and chat hand-offs, together. */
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
    asCalls(tx, (trx) =>
      trx
        .selectFrom('core.orgs')
        .leftJoin('calls.org_settings', 'calls.org_settings.org_id', 'core.orgs.id')
        .select(['core.orgs.id as id', 'calls.org_settings.transcript_retention_days as transcript_retention_days'])
        .orderBy('core.orgs.id')
        .execute(),
    ),
  );
  for (const org of orgs) {
    const before = await transcriptCutoff(db, now, org.transcript_retention_days);
    counts.messages += await inBatches(() =>
      withPlatform(db, (tx) =>
        asCalls(tx, async (trx) => {
          const deleted = await trx
            .deleteFrom('calls.callback_requests')
            .where(
              'id',
              'in',
              trx
                .selectFrom('calls.callback_requests')
                .select('id')
                .where('org_id', '=', org.id)
                .where('created_at', '<', before)
                .limit(RETENTION_BATCH),
            )
            .executeTakeFirst();
          return Number(deleted.numDeletedRows);
        }),
      ),
    );
    counts.messages += await inBatches(() =>
      withPlatform(db, (tx) =>
        asCalls(tx, async (trx) => {
          const deleted = await trx
            .deleteFrom('calls.voicemails')
            .where(
              'id',
              'in',
              trx
                .selectFrom('calls.voicemails')
                .select('id')
                .where('org_id', '=', org.id)
                .where('source', '=', 'safety_net')
                .where('recording_key', 'is', null)
                .where('created_at', '<', before)
                .limit(RETENTION_BATCH),
            )
            .executeTakeFirst();
          return Number(deleted.numDeletedRows);
        }),
      ),
    );
    counts.messages += await inBatches(() =>
      withPlatform(db, (tx) => purgeChatHandoffs(tx, org.id, before, RETENTION_BATCH)),
    );
    counts.proofs += await inBatches(() =>
      withPlatform(db, (tx) =>
        asCalls(tx, async (trx) => {
          const cleared = await trx
            .updateTable('calls.verifications')
            .set({ proof: null })
            .where(({ eb, refTuple, selectFrom }) =>
              eb(
                refTuple('org_id', 'call_id'),
                'in',
                selectFrom('calls.verifications')
                  .select(['org_id', 'call_id'])
                  .where('org_id', '=', org.id)
                  .where('proof', 'is not', null)
                  .where('created_at', '<', before)
                  .limit(RETENTION_BATCH)
                  .$asTuple('org_id', 'call_id'),
              ),
            )
            .executeTakeFirst();
          return Number(cleared.numUpdatedRows);
        }),
      ),
    );
  }
  if (counts.messages + counts.proofs > 0) logger.info('calls messages retention purge', { ...counts });
  return counts;
}

/** Runs one batch after another until a batch handles fewer than RETENTION_BATCH rows; the total. */
async function inBatches(batch: () => Promise<number>): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await batch();
    total += n;
    if (n < RETENTION_BATCH) return total;
  }
}

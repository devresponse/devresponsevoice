// The nightly purge of expired do-not-call entries (design 12 "A nightly job purges what has
// expired"; L-2; contracts Q161; briefs QUESTIONS.md Q39). Lookups already ignore an entry from its
// `expires_at` on, so the purge only keeps the table small. Consent records are never purged here
// (briefs QUESTIONS.md Q42): only the organization purge deletes them.
//
// The same pass counts the rows stored under a kid no longer in `DO_NOT_CALL_HMAC_KEYS`, which no
// lookup can find, and logs one error line with a fixed message, which W1-OPS's rules page on.

import type { Logger } from '@devresponse/voice-core';
import { inModule, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';

/** Rows deleted per transaction, so no transaction holds many locks or runs long. */
export const PURGE_BATCH = 1_000;

/**
 * The error line's fixed message when rows can't be found by any key (runbook.md, "A number on the
 * list isn't found"). A rule matches it word for word: never change it without W1-OPS.
 */
export const UNKNOWN_KEY_ALERT = 'do-not-call rows are stored under a key no longer in DO_NOT_CALL_HMAC_KEYS';

export interface PurgeResult {
  /** Expired `do_not_call` rows deleted, every organization together. */
  expired: number;
  /** `do_not_call` rows whose kid isn't in the keys. */
  unknownKeyEntries: number;
  /** `dncl_scrubs` rows whose kid isn't in the keys. */
  unknownKeyScrubs: number;
}

/**
 * Deletes every organization's `do_not_call` rows whose `expires_at` is at or before `now`, as the
 * platform, in batches; then counts the rows no key can find and logs the error line when there are
 * any. `kids` are the kids of `DO_NOT_CALL_HMAC_KEYS`.
 */
export async function purgeDoNotCall(
  db: Kysely<VoiceDatabase>,
  options: { now: Date; kids: readonly string[]; logger: Logger; signal?: AbortSignal },
): Promise<PurgeResult> {
  let expired = 0;
  for (;;) {
    options.signal?.throwIfAborted();
    const deleted = await withPlatform(db, (tx) =>
      inModule(tx, 'calls', (trx) =>
        trx
          .deleteFrom('calls.do_not_call')
          .where(({ eb, refTuple, selectFrom }) =>
            eb(
              refTuple('org_id', 'e164_hmac'),
              'in',
              selectFrom('calls.do_not_call')
                .select(['org_id', 'e164_hmac'])
                .where('expires_at', '<=', options.now)
                .limit(PURGE_BATCH)
                .$asTuple('org_id', 'e164_hmac'),
            ),
          )
          .executeTakeFirst(),
      ),
    );
    const n = Number(deleted.numDeletedRows);
    expired += n;
    if (n < PURGE_BATCH) break;
  }
  const counts = await withPlatform(db, (tx) =>
    inModule(tx, 'calls', async (trx) => {
      const kids = [...options.kids];
      const count = async (table: 'calls.do_not_call' | 'calls.dncl_scrubs'): Promise<number> => {
        const row = await trx
          .selectFrom(table)
          .select(sql<string>`count(*)`.as('n'))
          .where(sql<boolean>`key_id <> all (${kids}::text[])`)
          .executeTakeFirstOrThrow();
        return Number(row.n);
      };
      return { entries: await count('calls.do_not_call'), scrubs: await count('calls.dncl_scrubs') };
    }),
  );
  if (counts.entries > 0 || counts.scrubs > 0) {
    options.logger.error(UNKNOWN_KEY_ALERT, { entries: counts.entries, scrubs: counts.scrubs });
  }
  options.logger.info('do-not-call purge done', { expired });
  return { expired, unknownKeyEntries: counts.entries, unknownKeyScrubs: counts.scrubs };
}

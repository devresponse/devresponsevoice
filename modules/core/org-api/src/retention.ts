// The nightly retention purge of usage (design 12 "Retention"; briefs QUESTIONS.md Q14): usage older
// than 7 calendar years, for every organization at once. `billing.usage` is the billing module's, so
// the delete runs in a platform transaction as billing's platform role, which may delete from that
// append-only table (`voice.platform_may_purge`; `purgeOldUsage`, README.md "Other modules' tables").
// The calls part (recordings, turns and summaries) moved with the call history to
// modules/calls/history (`calls.retention_purge`); other owners purge their own tables.

import type { Services } from '@devresponse/voice-api-kit';
import { RETENTION_DEFAULTS } from '@devresponse/voice-contracts';
import { inModule, withPlatform } from '@devresponse/voice-db';
import { sql } from 'kysely';

export interface PurgeCounts {
  usage: number;
}

/** Deletes `billing.usage` rows older than the ledger's retention, as the billing module. */
async function purgeOldUsage(s: Services): Promise<number> {
  const now = s.now();
  const deleted = await withPlatform(s.db, (tx) =>
    inModule(tx, 'billing', (db) =>
      db
        .deleteFrom('billing.usage')
        .where(
          sql<boolean>`at < ${now}::timestamptz - make_interval(years => ${RETENTION_DEFAULTS.USAGE_LEDGER_INVOICES_YEARS})`,
        )
        .executeTakeFirst(),
    ),
  );
  return Number(deleted.numDeletedRows);
}

/** One run of the retention purge. */
export async function purgeExpired(s: Services): Promise<PurgeCounts> {
  return { usage: await purgeOldUsage(s) };
}

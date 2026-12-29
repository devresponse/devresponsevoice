// The retention purge of texts (7.7; db/README.md "sms"): a text goes once it is older than its
// organization's transcript retention (calls.org_settings.transcript_retention_days, read through
// cross-module.ts), or 1 calendar year as the database counts it when the organization keeps the
// default, as the purge of call transcripts does. Each deleted text is emitted as
// `sms.message.deleted.v1`, so the inbox lets it go too. Threads stay: they hold the contact link and
// the STOP state, and the next text reuses them. Pictures sent with a text (sms.media) go with it.

import { RETENTION_DEFAULTS } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { transcriptRetentionDays } from './cross-module.ts';
import { emitDeleted } from './events.ts';
import { scoped } from './scope.ts';

export const RETENTION_BATCH = 500;

/** Purges one organization's texts past its retention, in batches. Answers how many went. */
export async function purgeOrgTexts(
  db: Kysely<VoiceDatabase>,
  orgId: string,
  options: { now: Date; batch?: number; signal?: AbortSignal },
): Promise<number> {
  const batch = options.batch ?? RETENTION_BATCH;
  let deleted = 0;
  for (;;) {
    options.signal?.throwIfAborted();
    const gone = await withOrg(db, orgId, async (tx) => {
      const days = await transcriptRetentionDays(tx, orgId);
      return scoped(tx, async (trx) => {
        const cutoff =
          days === null
            ? sql<Date>`${options.now}::timestamptz - make_interval(years => ${RETENTION_DEFAULTS.TRANSCRIPTS_YEARS})`
            : sql<Date>`${options.now}::timestamptz - make_interval(days => ${days})`;
        const rows = await trx
          .deleteFrom('sms.messages')
          .where('id', 'in', (eb) =>
            eb
              .selectFrom('sms.messages')
              .select('id')
              .where('org_id', '=', orgId)
              .where('occurred_at', '<', cutoff)
              .orderBy('occurred_at')
              .limit(batch),
          )
          .returning(['id', 'org_id', 'thread_id', 'occurred_at', 'version'])
          .execute();
        for (const row of rows) await emitDeleted(tx, row);
        return rows.length;
      });
    });
    deleted += gone;
    if (gone < batch) break;
  }
  return deleted;
}

/** Purges every organization's texts past its retention. */
export async function purgeTexts(
  db: Kysely<VoiceDatabase>,
  options: { now: Date; logger: Logger; batch?: number; signal?: AbortSignal },
): Promise<{ orgs: number; texts: number }> {
  const orgs = await withPlatform(db, (tx) =>
    scoped(tx, (trx) => trx.selectFrom('sms.messages').select('org_id').distinct().orderBy('org_id').execute()),
  );
  let texts = 0;
  for (const { org_id } of orgs) texts += await purgeOrgTexts(db, org_id, options);
  const result = { orgs: orgs.length, texts };
  options.logger.info('sms retention done', result);
  return result;
}

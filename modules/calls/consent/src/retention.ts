// The nightly purge of consent records no longer in use (design 12 "Retention": "consents as long as
// they're in use plus 3 years"; briefs QUESTIONS.md Q42, decided by Yuri on 9 December 2026). A record
// is in use until it is withdrawn, replaced by a newer record for the same number and purpose, or
// expires (records have no expiry yet), and is purged RETENTION_DEFAULTS.CONSENTS_AFTER_LAST_USE_YEARS
// calendar years after that. Do-not-call entries are not touched: they keep their own 1-year rule.
//
// Concretely (QUESTIONS.md Q4), a record on a number and channel is still in use while:
// - ConsentService.status still reads it for some purpose: for a record of one purpose, no later record
//   for that purpose or for `any`; for a withdrawal for `any`, some outbound purpose with no later
//   record for it or for `any`. "Later" is the service's own order: a later `at`, then a withdrawal
//   over a grant at the same `at`, then the first appended (`seq`);
// - or it is what ConsentService.optedOut reads on its channel: the newest grant, or the newest
//   withdrawal for `any`. Deleting either could turn an opt-out on or off, so each stays until a newer
//   one of its kind exists.
// It stopped being in use at the time of the record that ended it: for each purpose (and for the
// optedOut rule) the earliest later record that ends it, and the latest of those.
//
// It runs as the core module's platform role, which alone may delete from the append-only
// `core.consents` (`voice.platform_may_purge('core.consents')` in the core baseline): the purge touches
// only core's table, so each batch is one `inModule(tx, 'core')` call in a platform transaction (a
// cross-module call of kind (b) of this calls package). One organization at a time: every statement
// filters on the organization, and a record is only ever ended by a record of the same organization,
// address and channel. Only the voice and sms records the ConsentService writes are looked at.

import { OutboundPurposeSchema, RETENTION_DEFAULTS } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { inModule, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { addCalendarYears } from './service.ts';

/** Records looked at per statement, in `seq` order. */
export const CONSENT_PURGE_BATCH = 500;

/** The channels the ConsentService writes; another module's records (email) are its own to purge. */
const CHANNELS = ['voice', 'sms'];

/** Every outbound purpose: what a withdrawal for `any` covers. */
const PURPOSES: readonly string[] = OutboundPurposeSchema.options;

/** `r2` comes after `r` in the service's order (status, history): later `at`, withdrawal first, then first appended. */
const LATER = sql`(r2.at > r.at
  or (r2.at = r.at and r2.status = 'withdrawn' and r.status = 'granted')
  or (r2.at = r.at and r2.status = r.status and r2.seq < r.seq))`;

/**
 * When the record stopped being in use, or null while it is still in use (module comment). Read as
 * one SQL expression over the row `r`.
 */
const ENDED_AT = sql<Date | null>`(
  with by_status as (
    select case when bool_and(l.m is not null) then max(l.m) end as ended
    from unnest(case when r.purpose = 'any' then ${sql.val(PURPOSES)}::text[] else array[r.purpose] end) as x(p),
    lateral (
      select min(r2.at) as m from core.consents r2
      where r2.org_id = r.org_id and r2.address = r.address and r2.channel = r.channel
        and r2.purpose in (x.p, 'any') and ${LATER}
    ) l
  ),
  by_opt_out as (
    select case
      when r.status = 'granted' then (
        select coalesce(min(r2.at), 'infinity'::timestamptz) from core.consents r2
        where r2.org_id = r.org_id and r2.address = r.address and r2.channel = r.channel
          and r2.status = 'granted' and (r2.at > r.at or (r2.at = r.at and r2.seq > r.seq)))
      when r.purpose = 'any' then (
        select coalesce(min(r2.at), 'infinity'::timestamptz) from core.consents r2
        where r2.org_id = r.org_id and r2.address = r.address and r2.channel = r.channel
          and r2.purpose = 'any' and r2.status = 'withdrawn' and (r2.at > r.at or (r2.at = r.at and r2.seq > r.seq)))
      else '-infinity'::timestamptz
    end as ended
  )
  select case
    when s.ended is null or o.ended = 'infinity'::timestamptz then null
    else greatest(s.ended, o.ended)
  end
  from by_status s, by_opt_out o
)`;

export interface ConsentPurgeResult {
  /** Consent records deleted, every organization together. */
  deleted: number;
}

/**
 * Deletes, organization by organization, every consent record that stopped being in use at or before
 * `now` less 3 calendar years in UTC, in keyset batches by `seq`. A record whose ender a batch before
 * deleted is judged against the records left, which can only end it later, never sooner.
 */
export async function purgeConsentRecords(
  db: Kysely<VoiceDatabase>,
  options: { now: Date; logger: Logger; signal?: AbortSignal },
): Promise<ConsentPurgeResult> {
  const cutoff = addCalendarYears(options.now, -RETENTION_DEFAULTS.CONSENTS_AFTER_LAST_USE_YEARS);
  const orgs = await withPlatform(db, (tx) =>
    inModule(tx, 'core', (trx) =>
      trx
        .selectFrom('core.consents')
        .select('org_id')
        .where('channel', 'in', CHANNELS)
        .distinct()
        .orderBy('org_id')
        .execute(),
    ),
  );
  let deleted = 0;
  for (const { org_id: orgId } of orgs) {
    let after = '0';
    for (;;) {
      options.signal?.throwIfAborted();
      const batch = await withPlatform(db, (tx) =>
        inModule(tx, 'core', async (trx) => {
          const rows = await trx
            .selectFrom('core.consents as r')
            .select([sql<string>`r.seq::text`.as('seq'), 'r.id', ENDED_AT.as('ended_at')])
            .where('r.org_id', '=', orgId)
            .where('r.channel', 'in', CHANNELS)
            .where(sql<boolean>`r.seq > ${after}::bigint`)
            .orderBy('r.seq')
            .limit(CONSENT_PURGE_BATCH)
            .execute();
          const due = rows
            .filter((row) => row.ended_at !== null && new Date(row.ended_at).getTime() <= cutoff.getTime())
            .map((row) => row.id);
          if (due.length > 0) {
            await trx.deleteFrom('core.consents').where('org_id', '=', orgId).where('id', 'in', due).execute();
          }
          return { scanned: rows.length, last: rows.at(-1)?.seq ?? after, deleted: due.length };
        }),
      );
      deleted += batch.deleted;
      after = batch.last;
      if (batch.scanned < CONSENT_PURGE_BATCH) break;
    }
  }
  options.logger.info('consent record purge done', { deleted });
  return { deleted };
}

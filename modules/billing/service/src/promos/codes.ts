// Finding a promo code and holding it (docs/design/billing-design.md, section 4). Campaigns and codes are
// platform tables, so this runs as the platform, under the lock on the campaign: two organizations can't
// both take a code's last use.
//
// - A hold is a redemption that is `reserved`. It counts as a use while its order is open, and for a few
//   minutes before there is one. So nothing has to give a use back: an order that is closed or runs out
//   stops counting by itself.
// - An organization has one hold per campaign, which its next checkout takes over.
// - A wrong, ended, stopped or used-up code, and one of another organization, all answer the same.

import { randomInt } from 'node:crypto';
import { ApiProblem } from '@devresponse/voice-api-kit';
import { BILLING_PROMOS, DomainError, type OrgId } from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { type BillingTransaction, scoped } from '../tables.ts';
import type { CampaignRow, CodeRow, PromoTerms, RedemptionRow } from './terms.ts';

const HOUR_MS = 3_600_000;
/** No letter or digit that looks like another. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** 31^12 codes: nobody guesses one at ten tries an hour. */
const LETTERS = 12;

/** What somebody typed as a code is stored: capitals and digits, however it was grouped. */
export const normalCode = (typed: string): string => typed.toUpperCase().replace(/[\s-]+/g, '');

export const isCode = (code: string): boolean => /^[A-Z0-9]{6,32}$/.test(code);

export const newCode = (): string =>
  Array.from({ length: LETTERS }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

const unusable = (): DomainError => new DomainError('invalid_input', "This code can't be used.");

/** Counts one try of a code, and refuses the one past the limit. In a transaction of its own, so it stays. */
export async function countAttempt(db: Kysely<VoiceDatabase>, orgId: OrgId, by: string, now: Date): Promise<void> {
  const since = new Date(now.getTime() - HOUR_MS);
  const refused = await withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      // One at a time, or many tries sent together would all see the count before them.
      for (const who of [`org:${orgId}`, `person:${by}`]) {
        await sql`select pg_advisory_xact_lock(hashtextextended(${`billing.promo_attempts:${who}`}, 0))`.execute(trx);
      }
      const count = await trx
        .selectFrom('billing.promo_attempts')
        .select((eb) => [
          eb.fn.countAll<string>().filterWhere('org_id', '=', orgId).as('org'),
          eb.fn.countAll<string>().filterWhere('tried_by', '=', by).as('person'),
        ])
        .where('created_at', '>', since)
        .where((eb) => eb.or([eb('org_id', '=', orgId), eb('tried_by', '=', by)]))
        .executeTakeFirstOrThrow();
      if (
        Number(count.org) >= BILLING_PROMOS.ATTEMPTS_PER_HOUR ||
        Number(count.person) >= BILLING_PROMOS.ATTEMPTS_PER_PERSON_PER_HOUR
      ) {
        return true;
      }
      await trx.insertInto('billing.promo_attempts').values({ org_id: orgId, tried_by: by, created_at: now }).execute();
      return false;
    }),
  );
  if (!refused) return;
  throw new ApiProblem('rate_limited', {
    detail: 'Too many codes were tried in the last hour. Try again later.',
    headers: { 'retry-after': '600' },
  });
}

/** Deletes the tries nothing counts any more (the `billing.promo_attempts` job). Answers how many. */
export async function forgetAttempts(db: Kysely<VoiceDatabase>, now: Date): Promise<number> {
  const before = new Date(now.getTime() - BILLING_PROMOS.ATTEMPTS_KEPT_MS);
  const result = await withPlatform(db, (tx) =>
    scoped(tx, (trx) => trx.deleteFrom('billing.promo_attempts').where('created_at', '<', before).executeTakeFirst()),
  );
  return Number(result.numDeletedRows);
}

/** The redemptions `r` that count as a use at `now`. */
export const countsAt = (now: Date) => sql<boolean>`(r.status = 'used' or (r.reserved_until > ${now} and (
  r.order_id is null or exists (
    select 1 from billing.orders o where o.id = r.order_id and o.org_id = r.org_id and o.status in ('open', 'review')))))`;

interface Found {
  campaign: CampaignRow;
  code: CodeRow;
  /** What the organization holds of the campaign already. */
  mine: RedemptionRow | null;
}

async function find(db: BillingTransaction, orgId: OrgId, typed: string, now: Date, lock: boolean): Promise<Found> {
  const asked = normalCode(typed);
  if (!isCode(asked)) throw unusable();
  const code = await db.selectFrom('billing.promo_codes').selectAll().where('code', '=', asked).executeTakeFirst();
  if (code === undefined || code.disabled_at !== null || (code.org_id !== null && code.org_id !== orgId)) {
    throw unusable();
  }
  const query = db.selectFrom('billing.promo_campaigns').selectAll().where('id', '=', code.campaign_id);
  const campaign = await (lock ? query.forUpdate() : query).executeTakeFirstOrThrow();
  const { starts_at, ends_at, stopped_at } = campaign;
  if (stopped_at !== null || starts_at > now || (ends_at !== null && ends_at <= now)) throw unusable();

  const rows = await db
    .selectFrom('billing.promo_redemptions as r')
    .selectAll('r')
    .where('r.campaign_id', '=', campaign.id)
    .where('r.org_id', '=', orgId)
    .where(countsAt(now))
    .orderBy('r.created_at', 'desc')
    .execute();
  const mine = rows.find((row) => row.status === 'reserved') ?? null;
  if (rows.filter((row) => row !== mine).length >= campaign.uses_per_org) {
    throw new DomainError('conflict', 'This organization has used this code already.');
  }
  const uses = await db
    .selectFrom('billing.promo_redemptions as r')
    .select((eb) => [
      eb.fn.countAll<string>().as('campaign'),
      eb.fn.countAll<string>().filterWhere('r.code_id', '=', code.id).as('code'),
    ])
    .where('r.campaign_id', '=', campaign.id)
    .where('r.id', '<>', mine?.id ?? '')
    .where(countsAt(now))
    .executeTakeFirstOrThrow();
  if (campaign.max_uses !== null && Number(uses.campaign) >= campaign.max_uses) throw unusable();
  if (code.max_uses !== null && Number(uses.code) >= code.max_uses) throw unusable();

  const { currency } = campaign;
  if (currency !== null) {
    const account = await db
      .selectFrom('billing.accounts')
      .select('currency')
      .where('org_id', '=', orgId)
      .executeTakeFirst();
    if (account !== undefined && account.currency !== currency) throw unusable();
  }
  if (campaign.new_only) {
    const paid = await db
      .selectFrom('billing.subscriptions')
      .select('id')
      .where('org_id', '=', orgId)
      .limit(1)
      .executeTakeFirst();
    if (paid !== undefined) {
      throw new DomainError('conflict', 'This code is for organizations that never had a paid plan.');
    }
  }
  return { campaign, code, mine };
}

/** What the code gives this organization, without holding it. Throws when it can't be used. */
export function readCode(
  db: Kysely<VoiceDatabase>,
  orgId: OrgId,
  typed: string,
  now: Date,
): Promise<{ campaign: CampaignRow }> {
  return withPlatform(db, (tx) => scoped(tx, (trx) => find(trx, orgId, typed, now, false)));
}

/** Holds the code for the organization, unless `refuse` says why it can't have this one. */
export async function holdCode(
  db: Kysely<VoiceDatabase>,
  orgId: OrgId,
  hold: { code: string; by: string; now: Date; refuse: (terms: PromoTerms) => void },
): Promise<RedemptionRow> {
  const { by, now } = hold;
  const until = new Date(now.getTime() + BILLING_PROMOS.HELD_MS);
  return withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      const { campaign, code, mine } = await find(trx, orgId, hold.code, now, true);
      hold.refuse(campaign);
      if (mine !== null) {
        // The order it was held for stays open until the new one is made, and may still be paid.
        return trx
          .updateTable('billing.promo_redemptions')
          .set({
            code_id: code.id,
            order_id: null,
            reserved_until: mine.reserved_until > until ? mine.reserved_until : until,
            redeemed_by: by,
          })
          .where('org_id', '=', orgId)
          .where('id', '=', mine.id)
          .returningAll()
          .executeTakeFirstOrThrow();
      }
      const { name, kind, percent_off, amount_off_minor, currency, payments, plan_keys, periods } = campaign;
      const { credits_milli, days, plan_key, months } = campaign;
      return trx
        .insertInto('billing.promo_redemptions')
        .values({
          id: newPrefixedId('promo', now.getTime()),
          org_id: orgId,
          campaign_id: campaign.id,
          code_id: code.id,
          status: 'reserved',
          reserved_until: until,
          redeemed_by: by,
          name,
          kind,
          percent_off,
          amount_off_minor,
          currency,
          payments,
          plan_keys,
          periods,
          credits_milli,
          days,
          plan_key,
          months,
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    }),
  );
}

export function selectRedemption(db: BillingTransaction, orgId: OrgId, id: string): Promise<RedemptionRow> {
  return db
    .selectFrom('billing.promo_redemptions')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}

/** Holds the code for the order as long as its page takes a payment, and an hour for the news of one. */
export async function holdForOrder(
  db: BillingTransaction,
  redemptionId: string,
  order: { id: string; org_id: OrgId; expires_at: Date | null },
): Promise<void> {
  if (order.expires_at === null) throw new Error(`the order ${order.id} has no page`);
  await db
    .updateTable('billing.promo_redemptions')
    .set({ order_id: order.id, reserved_until: new Date(order.expires_at.getTime() + HOUR_MS) })
    .where('org_id', '=', order.org_id)
    .where('id', '=', redemptionId)
    .where('status', '=', 'reserved')
    .execute();
}

/** Marks it used. False when it was already. A hold that ran out before the news of a payment came counts too. */
export async function useCode(
  db: BillingTransaction,
  orgId: OrgId,
  redemptionId: string,
  use: { now: Date; orderId: string | null },
): Promise<boolean> {
  const row = await db
    .updateTable('billing.promo_redemptions')
    .set({ status: 'used', used_at: use.now, order_id: use.orderId })
    .where('org_id', '=', orgId)
    .where('id', '=', redemptionId)
    .where('status', '=', 'reserved')
    .returning('id')
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Lets go of a hold that led to nothing. One that an earlier order had goes back to that order while its
 * page can still be paid; one that has an order stays.
 */
export async function letGo(db: BillingTransaction, orgId: OrgId, redemptionId: string, now: Date): Promise<void> {
  const earlier = await db
    .selectFrom('billing.orders')
    .select('id')
    .where('org_id', '=', orgId)
    .where('promo_redemption_id', '=', redemptionId)
    .where('status', 'in', ['open', 'review'])
    .limit(1)
    .executeTakeFirst();
  await db
    .updateTable('billing.promo_redemptions')
    .set(earlier === undefined ? { reserved_until: now } : { order_id: earlier.id })
    .where('org_id', '=', orgId)
    .where('id', '=', redemptionId)
    .where('status', '=', 'reserved')
    .where('order_id', 'is', null)
    .execute();
}

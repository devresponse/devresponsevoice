// Credits an operator gives an organization (docs/design/billing-design.md, section 11, question 11;
// QUESTIONS.md Q21). One operator gives up to BILLING_CREDITS.GIFT_ALONE_CREDITS alone. What was given
// alone in the window counts together, trials and codes too, so a large gift can't be given as several
// small ones. A gift past that is a request: its credits come once another operator approves it. Every
// step runs under the lock on the organization's account.

import { BILLING_CREDITS, DomainError, MILLI_PER_CREDIT, type OrgTransaction } from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, type Selectable, sql } from 'kysely';
import { grantCredits } from './credits/ledger.ts';
import type { BillingLimitsService } from './service.ts';
import { type BillingDatabase, type BillingTransaction, scoped } from './tables.ts';
import { credits } from './views.ts';

type GiftRow = Selectable<BillingDatabase['billing.credit_gifts']>;
export type GiftStatus = 'given' | 'waiting' | 'declined';

const DAY_MS = 86_400_000;

export function giftView(row: GiftRow, orgName: string) {
  return {
    id: row.id,
    org_id: row.org_id,
    org_name: orgName,
    credits: credits(Number(row.milli)),
    reason: row.reason,
    ends_at: row.ends_at?.toISOString() ?? null,
    status: row.status as GiftStatus,
    requested_by: row.requested_by,
    decided_by: row.decided_by,
    decided_at: row.decided_at?.toISOString() ?? null,
    created_at: row.created_at.toISOString(),
  };
}

/** What the organization got in the window without a second operator, in thousandths of a credit. */
async function givenAlone(db: BillingTransaction, orgId: string, now: Date): Promise<number> {
  const since = new Date(now.getTime() - BILLING_CREDITS.GIFT_WINDOW_DAYS * DAY_MS);
  const gifts = await db
    .selectFrom('billing.credit_gifts')
    .select((eb) => eb.fn.sum<string | null>('milli').as('sum'))
    .where('org_id', '=', orgId)
    .where('status', '=', 'given')
    .where('decided_by', 'is', null)
    .where('decided_at', '>', since)
    .executeTakeFirst();
  const trials = await db
    .selectFrom('billing.trials')
    .select((eb) => eb.fn.sum<string | null>('credits_milli').as('sum'))
    .where('org_id', '=', orgId)
    .where('given_reason', 'is not', null)
    .where('started_at', '>', since)
    .executeTakeFirst();
  const codes = await db
    .selectFrom('billing.promo_redemptions')
    .select((eb) => eb.fn.sum<string | null>('credits_milli').as('sum'))
    .where('org_id', '=', orgId)
    .where('kind', '=', 'credits')
    .where('status', '=', 'used')
    .where('used_at', '>', since)
    .executeTakeFirst();
  return [gifts, trials, codes].reduce((all, row) => all + Number(row?.sum ?? 0), 0);
}

/** Whether `milli` more needs a second operator. Under the lock on the organization's account. */
export async function needsSecondOperator(
  db: BillingTransaction,
  orgId: string,
  milli: number,
  now: Date,
): Promise<boolean> {
  return (await givenAlone(db, orgId, now)) + milli > BILLING_CREDITS.GIFT_ALONE_CREDITS * MILLI_PER_CREDIT;
}

export async function giveCredits(
  limits: BillingLimitsService,
  tx: OrgTransaction,
  gift: { credits: number; reason: string; endsAt: Date | null; by: string },
) {
  const { orgName, now } = await limits.snapshot(tx, { lock: true });
  if (gift.endsAt !== null && gift.endsAt <= now) {
    throw new DomainError('invalid_input', 'ends_at is in the past: the credits would have ended already.');
  }
  const milli = gift.credits * MILLI_PER_CREDIT;
  return scoped(tx, async (db) => {
    const waits = await needsSecondOperator(db, tx.orgId, milli, now);
    const row = await db
      .insertInto('billing.credit_gifts')
      .values({
        id: newPrefixedId('gift', now.getTime()),
        org_id: tx.orgId,
        milli,
        reason: gift.reason,
        ends_at: gift.endsAt,
        status: waits ? 'waiting' : 'given',
        requested_by: gift.by,
        decided_at: waits ? null : now,
        created_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    if (!waits) await grantGift(db, row, now);
    return giftView(row, orgName);
  });
}

export async function decideGift(
  limits: BillingLimitsService,
  tx: OrgTransaction,
  input: { giftId: string; approve: boolean; by: string },
) {
  const { orgName, now } = await limits.snapshot(tx, { lock: true });
  return scoped(tx, async (db) => {
    const gift = await db
      .selectFrom('billing.credit_gifts')
      .selectAll()
      .where('org_id', '=', tx.orgId)
      .where('id', '=', input.giftId)
      .executeTakeFirst();
    if (gift === undefined) throw new DomainError('not_found', `This organization has no gift ${input.giftId}.`);
    if (gift.status !== 'waiting') {
      throw new DomainError('conflict', `This gift doesn't wait for a decision: it is ${gift.status} already.`);
    }
    if (input.approve && gift.requested_by === input.by) {
      throw new DomainError('not_allowed', 'Another operator approves a gift than the one who asked for it.');
    }
    if (input.approve && gift.ends_at !== null && gift.ends_at <= now) {
      throw new DomainError('conflict', 'The credits would have ended already. Decline this gift and make a new one.');
    }
    const row = await db
      .updateTable('billing.credit_gifts')
      .set({ status: input.approve ? 'given' : 'declined', decided_by: input.by, decided_at: now })
      .where('org_id', '=', tx.orgId)
      .where('id', '=', gift.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    if (input.approve) await grantGift(db, row, now);
    return giftView(row, orgName);
  });
}

async function grantGift(db: BillingTransaction, gift: GiftRow, now: Date): Promise<void> {
  await grantCredits(db, {
    orgId: gift.org_id,
    kind: 'gift',
    milli: Number(gift.milli),
    startsAt: now,
    expiresAt: gift.ends_at,
    sourceKey: `gift:${gift.id}`,
    note: gift.reason,
    now,
  });
}

/** Gifts of every organization, newest first (as the platform). */
export async function giftsPage(
  db: Kysely<VoiceDatabase>,
  options: {
    limit: number;
    after?: { at: string; id: string } | undefined;
    status?: GiftStatus | undefined;
    orgId?: string | undefined;
  },
) {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) => {
      let query = trx
        .selectFrom('billing.credit_gifts as g')
        .innerJoin('core.orgs as o', 'o.id', 'g.org_id')
        .selectAll('g')
        .select(['o.name as org_name', sql<string>`g.created_at::text`.as('placed_at')])
        .orderBy('g.created_at', 'desc')
        .orderBy('g.id', 'desc')
        .limit(options.limit + 1);
      if (options.status !== undefined) query = query.where('g.status', '=', options.status);
      if (options.orgId !== undefined) query = query.where('g.org_id', '=', options.orgId);
      if (options.after !== undefined) {
        const { at, id } = options.after;
        query = query.where(sql<boolean>`(g.created_at, g.id) < (${at}::timestamptz, ${id})`);
      }
      return query.execute();
    }),
  );
  const page = rows.slice(0, options.limit);
  const last = page.at(-1);
  return {
    items: page.map(({ org_name, placed_at: _, ...row }) => giftView(row, org_name)),
    next: rows.length > options.limit && last !== undefined ? { at: last.placed_at, id: last.id } : null,
  };
}

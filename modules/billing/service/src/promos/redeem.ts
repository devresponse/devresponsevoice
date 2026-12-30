// What a promo code gives, and using one that stands by itself: bonus credits, a longer trial, or a tier
// at no charge for some months (docs/design/billing-design.md, section 4). A discount goes with a
// purchase instead (payments/orders.ts).

import { DomainError, type Money, type OrgId, type OrgTransaction } from '@devresponse/voice-contracts';
import { type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { ensureCatalog } from '../catalog/apply.ts';
import { grantCredits } from '../credits/ledger.ts';
import { addMonths } from '../months.ts';
import { liveSubscription, settleMonth, startFreeMonths } from '../payments/subscriptions.ts';
import type { BillingLimitsService } from '../service.ts';
import { scoped } from '../tables.ts';
import { BUSINESS_LEFT, startTrial, trialState } from '../trials.ts';
import { countAttempt, holdCode, letGo, readCode, useCode } from './codes.ts';
import { type CampaignRow, covers, lessDiscount, type RedemptionRow, saleDiscount } from './terms.ts';

const DAY_MS = 86_400_000;

export interface PromoDeps {
  db: Kysely<VoiceDatabase>;
  limits: BillingLimitsService;
}

/** What the code gives, and what the first payment of `item` would be with it. Holds nothing. */
export async function checkCode(
  { db, limits }: PromoDeps,
  orgId: OrgId,
  ask: { code: string; item?: string | undefined; by: string },
): Promise<{ campaign: CampaignRow; firstPayment: Money | null }> {
  await countAttempt(db, orgId, ask.by, limits.now());
  const { campaign } = await readCode(db, orgId, ask.code, limits.now());
  if (campaign.kind !== 'discount' || ask.item === undefined) return { campaign, firstPayment: null };
  const price = limits.catalog.price(ask.item);
  if (price === undefined || !price.onSale || !covers(campaign, price)) {
    throw new DomainError('invalid_input', "This code doesn't go with what you chose.");
  }
  const { amountMinor, currency } = price;
  const discount = saleDiscount(campaign, campaign.id, campaign.payments);
  return { campaign, firstPayment: lessDiscount({ amountMinor, currency }, discount) };
}

/** Uses a code that stands by itself, and answers `read` of the account in the same transaction. */
export async function redeemCode<T>(
  deps: PromoDeps,
  orgId: OrgId,
  use: { code: string; by: string },
  read: (tx: OrgTransaction) => Promise<T>,
): Promise<{ redemption: RedemptionRow; answer: T }> {
  const { db, limits } = deps;
  await ensureCatalog(db, limits.catalog, limits.now());
  await countAttempt(db, orgId, use.by, limits.now());
  await withOrg(db, orgId, (tx) => mayRedeem(limits, tx));
  const redemption = await holdCode(db, orgId, {
    ...use,
    now: limits.now(),
    refuse: ({ kind }) => {
      if (kind !== 'discount') return;
      throw new DomainError('invalid_input', 'This code takes money off a plan. Enter it when you choose one.');
    },
  });
  try {
    return { redemption, answer: await give(deps, orgId, redemption, use.by, read) };
  } catch (error) {
    await withOrg(db, orgId, (tx) => scoped(tx, (trx) => letGo(trx, orgId, redemption.id, limits.now())));
    throw error;
  }
}

async function mayRedeem(limits: BillingLimitsService, tx: OrgTransaction): Promise<void> {
  const { account, effect, now } = await limits.snapshot(tx);
  if (effect.suspended) throw new DomainError('not_allowed', 'This organization is suspended.');
  const { heldUntil, businessLeft } = await scoped(tx, (db) => trialState(db, tx.orgId, account, now));
  if (businessLeft) throw new DomainError('conflict', BUSINESS_LEFT);
  if (heldUntil !== null) {
    throw new DomainError('conflict', "Codes can be used when this business's claim is final.");
  }
}

function give<T>(
  deps: PromoDeps,
  orgId: OrgId,
  row: RedemptionRow,
  by: string,
  read: (tx: OrgTransaction) => Promise<T>,
): Promise<T> {
  switch (row.kind) {
    case 'credits':
      return giveBonus(deps, orgId, row, read);
    case 'trial':
      return startTrial(deps, orgId, { by, promo: { redemptionId: row.id, days: Number(row.days) } }, read);
    case 'plan':
      return giveMonths(deps, orgId, row, read);
    default:
      throw new Error(`a promo of the kind ${row.kind} gives nothing by itself`);
  }
}

async function use(tx: OrgTransaction, row: RedemptionRow, now: Date): Promise<void> {
  const isNew = await scoped(tx, (db) => useCode(db, tx.orgId, row.id, { now, orderId: null }));
  if (!isNew) throw new DomainError('conflict', 'This organization has used this code already.');
}

function giveBonus<T>(
  { db, limits }: PromoDeps,
  orgId: OrgId,
  row: RedemptionRow,
  read: (tx: OrgTransaction) => Promise<T>,
): Promise<T> {
  return withOrg(db, orgId, async (tx) => {
    const { now } = await limits.snapshot(tx, { lock: true });
    await use(tx, row, now);
    await scoped(tx, (trx) =>
      grantCredits(trx, {
        orgId,
        kind: 'promo',
        milli: Number(row.credits_milli),
        startsAt: now,
        expiresAt: new Date(now.getTime() + Number(row.days) * DAY_MS),
        sourceKey: `promo:${row.id}`,
        note: row.name,
        now,
      }),
    );
    return read(tx);
  });
}

function giveMonths<T>(
  { db, limits }: PromoDeps,
  orgId: OrgId,
  row: RedemptionRow,
  read: (tx: OrgTransaction) => Promise<T>,
): Promise<T> {
  const plan = limits.catalog.onSale(row.plan_key ?? '');
  if (plan === undefined) throw new DomainError('conflict', "The plan this code gives isn't offered any more.");
  return withOrg(db, orgId, async (tx) => {
    const before = await limits.snapshot(tx, { lock: true });
    const { account, now } = before;
    const paid = await scoped(tx, (trx) => liveSubscription(trx, orgId));
    if (paid !== undefined || (account.state !== 'free' && account.state !== 'trial')) {
      throw new DomainError('conflict', 'This organization has a plan already, so this code has nothing to give now.');
    }
    await use(tx, row, now);
    const period = { start: now, end: addMonths(now, Number(row.months)) };
    await scoped(tx, (trx) => startFreeMonths(trx, before, orgId, { plan, period }));
    await settleMonth(limits, tx, before, 'plan_started');
    return read(tx);
  });
}

// Renewing a plan ourselves, at a provider that renews nothing (docs/design/billing-design.md, section 6).
// The subscription is then ours alone: `provider_subscription_id` is null, and when the paid period ends
// this charges the card on file for the next one.
//
// Each try is an order of the kind `renewal`, written before the provider hears of it, so a lost answer is
// looked for and never charged again. What a paid or a refused one changes is the same as for a renewal by
// the provider (settle.ts). A refused card is tried again on set days (BILLING_PAYMENTS.OWN_TRY_DAYS) and
// soon after somebody opened the page for it, until the subscription ends for good.

import {
  BILLING_PAYMENTS,
  type ChargeRecord,
  DomainError,
  isVendorError,
  type OrgId,
} from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { ensureCatalog } from '../catalog/apply.ts';
import { priceTerms } from '../catalog/catalog.ts';
import { addMonths, PERIOD_SLACK_MS } from '../months.ts';
import type { LimitsSnapshot } from '../service.ts';
import { type BillingTransaction, scoped } from '../tables.ts';
import { lookAtCardOrder } from './changes.ts';
import { knownCustomer, savedCustomer } from './customers.ts';
import { holdingProvider, type OpenProvider, type PaymentDeps } from './deps.ts';
import { insertOrder, type OrderRow } from './orders.ts';
import { orderDescription, renewalFailed, settleCharge } from './settle.ts';
import {
  changeSubscription,
  chargeOf,
  isGivenUp,
  isLeft,
  nextTerms,
  type SubscriptionRow,
  subscriptionById,
} from './subscriptions.ts';
import { salesTax } from './tax.ts';

const DAY_MS = 86_400_000;

/** Whether our own jobs renew it. */
export const isOurs = (row: Pick<SubscriptionRow, 'provider_subscription_id'>): boolean =>
  row.provider_subscription_id === null;

/**
 * The period to pay for next, in whole months from `anchor`, so a plan of the 31st is back on the 31st
 * after a short month. It follows the paid one, except that periods which have passed whole, as while the
 * organization was suspended, are left out.
 */
export function nextPeriod(
  row: Pick<SubscriptionRow, 'period_end'>,
  anchor: Date,
  period: 'month' | 'year',
  now: Date,
): { start: Date; end: Date } {
  const step = period === 'year' ? 12 : 1;
  const paidUntil = row.period_end;
  const months =
    (paidUntil.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + paidUntil.getUTCMonth() - anchor.getUTCMonth();
  // Counted from the paid period's end when the account's months run another way.
  const drift = Math.abs(addMonths(anchor, months).getTime() - paidUntil.getTime());
  const [from, begun] = months >= 0 && drift <= PERIOD_SLACK_MS ? [anchor, months] : [paidUntil, 0];
  let skipped = 0;
  while (addMonths(from, begun + (skipped + 1) * step) <= now) skipped += 1;
  return {
    start: skipped === 0 ? paidUntil : addMonths(from, begun + skipped * step),
    end: addMonths(from, begun + (skipped + 1) * step),
  };
}

/** When a card that was refused is tried again; null once the last try is over. */
export function nextTry(lateSince: Date, now: Date): Date | null {
  const day = BILLING_PAYMENTS.OWN_TRY_DAYS.find((days) => lateSince.getTime() + days * DAY_MS > now.getTime());
  return day === undefined ? null : new Date(lateSince.getTime() + day * DAY_MS);
}

/** The try that isn't over: being made, or refused and not given up yet. */
export function openRenewal(db: BillingTransaction, orgId: OrgId): Promise<OrderRow | undefined> {
  return db
    .selectFrom('billing.orders')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('kind', '=', 'renewal')
    .where('status', 'in', ['open', 'failed'])
    .executeTakeFirst();
}

/** Gives up a try that isn't paid, before the subscription ends. One that turns out paid renews it first. */
export async function dropRenewal(deps: PaymentDeps, row: SubscriptionRow): Promise<void> {
  const order = await withOrg(deps.db, row.org_id, (tx) => scoped(tx, (db) => openRenewal(db, row.org_id)));
  if (order === undefined) return;
  if ((await settleTry(deps, order, { drop: true })) === 'waits') {
    throw new DomainError('conflict', 'This plan is being renewed now. Try again in a few minutes.');
  }
}

/**
 * Finds what became of a try, at the provider that made it: the plan may have left that one since. When it
 * is one we leave and it doesn't answer, a refused try is given up here, and one nobody knows about after
 * a day. Paid after all, it needs an operator.
 */
async function settleTry(deps: PaymentDeps, order: OrderRow, options: { drop: boolean }): Promise<'settled' | 'waits'> {
  const provider = holdingProvider(deps.adapters, order);
  try {
    if (provider === null) throw new Error(`no provider here has the renewal ${order.id}`);
    return await lookAtCardOrder(deps, provider, order, options);
  } catch (error) {
    if (provider !== null && !isVendorError(error)) throw error;
    if (!(await isLeft(deps, order))) throw error;
  }
  if (order.status === 'open' && deps.now().getTime() < order.created_at.getTime() + DAY_MS) return 'waits';
  await withOrg(deps.db, order.org_id, (tx) =>
    scoped(tx, (db) =>
      db
        .updateTable('billing.orders')
        .set({ status: 'canceled', reason: 'provider_left', next_look_at: null })
        .where('org_id', '=', order.org_id)
        .where('id', '=', order.id)
        .where('status', 'in', ['open', 'failed'])
        .execute(),
    ),
  );
  return 'settled';
}

type Next = 'nothing' | { settle: OrderRow } | { charge: OrderRow; description: string };

/** Charges the card for the next period when it is due. `waits`: what became of a try isn't known yet. */
export async function renew(
  deps: PaymentDeps,
  provider: OpenProvider,
  orgId: OrgId,
  id: string,
): Promise<'done' | 'waits'> {
  await ensureCatalog(deps.db, deps.limits.catalog, deps.now());
  // An earlier try is settled first. It may have been paid after all: then nothing is due any more.
  for (let round = 0; round < 3; round += 1) {
    const next = await withOrg(deps.db, orgId, async (tx): Promise<Next> => {
      const before = await deps.limits.snapshot(tx, { lock: true });
      return scoped(tx, (db) => decide(db, deps, provider, orgId, id, before));
    });
    if (next === 'nothing') return 'done';
    if ('charge' in next) return charge(deps, provider, next.charge, next.description);
    const { settle } = next;
    if ((await settleTry(deps, settle, { drop: settle.status === 'failed' })) === 'waits') return 'waits';
  }
  return 'waits';
}

async function decide(
  db: BillingTransaction,
  deps: PaymentDeps,
  provider: OpenProvider,
  orgId: OrgId,
  id: string,
  { account, effect, now }: LimitsSnapshot,
): Promise<Next> {
  const row = await subscriptionById(db, orgId, id);
  if (row === undefined || row.status === 'ended' || !isOurs(row)) return 'nothing';
  // It moved to another provider a moment ago, where the next look renews it.
  if (row.provider !== provider.id || row.mode !== provider.mode) return 'nothing';
  if (row.period_end > now) {
    await changeSubscription(db, row, { next_look_at: row.period_end });
    return 'nothing';
  }
  const earlier = await openRenewal(db, orgId);
  if (earlier !== undefined) return { settle: earlier };
  // A canceled one ends by itself, and so does one that nobody has paid for so long. A suspended organization
  // pays nothing until it is back.
  if (row.cancel_at_end || isGivenUp(row, now) || row.paused_at !== null || effect.suspended) return 'nothing';
  const { catalog } = deps.limits;
  const terms = nextTerms(row);
  const { amount } = await chargeOf(db, catalog, row, terms);
  const price = await priceTerms(db, catalog, terms.priceId);
  const order = await insertOrder(db, {
    orgId,
    kind: 'renewal',
    itemId: price.id,
    amount,
    by: null,
    provider,
    now,
    subscriptionId: row.id,
    period: nextPeriod(row, account.cycleAnchor, price.period, now),
  });
  return { charge: order, description: await orderDescription(db, deps, order) };
}

async function charge(
  deps: PaymentDeps,
  provider: OpenProvider,
  order: OrderRow,
  description: string,
): Promise<'done' | 'waits'> {
  const orgId = order.org_id;
  const amount = { amountMinor: Number(order.amount_minor), currency: order.currency };
  if (amount.amountMinor === 0) {
    await settleCharge(deps, provider, nothingDue(order, deps.now()));
    return 'done';
  }
  const made = await provider.charge({
    orderId: order.id,
    orgId,
    customerId: await customerOf(deps, provider, orgId),
    description,
    amount,
    tax: await salesTax(deps, provider, orgId, amount),
    startedBy: 'renewal',
  });
  await settleCharge(deps, provider, made);
  return made.status === 'waiting' ? 'waits' : 'done';
}

/**
 * The provider refuses the renewal itself, not the card: the customer is gone there, or it can't work out the
 * tax. It is asked again each hour, and an operator is told each time. After a day the payment counts as
 * late, as for a refused card: nobody stays on a tier that nothing is paid for.
 */
export async function renewalImpossible(deps: PaymentDeps, orgId: OrgId, id: string): Promise<void> {
  const isDue = await withOrg(deps.db, orgId, async (tx) => {
    const before = await deps.limits.snapshot(tx, { lock: true });
    const row = await scoped(tx, (db) => subscriptionById(db, orgId, id));
    if (row === undefined || row.status === 'ended' || row.cancel_at_end || row.paused_at !== null) return false;
    if (row.period_end > before.now) return false;
    const stopped = row.period_end.getTime() + BILLING_PAYMENTS.RENEWAL_STOPPED_MS <= before.now.getTime();
    if (stopped) await renewalFailed(deps, tx, before, row);
    return true;
  });
  if (isDue) deps.logger.error("a renewal can't be charged", { alert: 'billing', org_id: orgId, subscription_id: id });
}

/** The owner opened the page for the card while a payment is late: the card is tried once they had time to change it. */
export async function tryNewCard(deps: PaymentDeps, orgId: OrgId, id: string): Promise<void> {
  await withOrg(deps.db, orgId, async (tx) => {
    const { now } = await deps.limits.snapshot(tx, { lock: true });
    await scoped(tx, async (db) => {
      const row = await subscriptionById(db, orgId, id);
      if (row === undefined || !isOurs(row) || row.status !== 'late') return;
      const last = await openRenewal(db, orgId);
      const soon = now.getTime() + BILLING_PAYMENTS.OWN_TRY_AFTER_CARD_MS;
      const at = Math.max(soon, (last?.created_at.getTime() ?? 0) + BILLING_PAYMENTS.OWN_TRY_APART_MS);
      if (row.next_look_at !== null && row.next_look_at.getTime() <= at) return;
      await changeSubscription(db, row, { next_look_at: new Date(at) });
    });
  });
}

/** The customer whose card is charged. A receipt nobody can be found for doesn't stop the plan. */
async function customerOf(deps: PaymentDeps, provider: OpenProvider, orgId: OrgId): Promise<string> {
  try {
    return await savedCustomer(deps, provider, orgId, null);
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    const known = await knownCustomer(deps, provider, orgId);
    if (known === null) throw error;
    return known;
  }
}

/** A promo code took all of it off, and no card takes a payment of nothing: the period is paid all the same. */
function nothingDue(order: OrderRow, now: Date): ChargeRecord {
  const nothing = { amountMinor: 0, currency: order.currency };
  return {
    kind: 'charge',
    id: order.id,
    orgId: order.org_id,
    orderId: order.id,
    subscriptionId: null,
    customerId: null,
    status: 'paid',
    amount: nothing,
    tax: nothing,
    paymentId: null,
    failure: null,
    retryAt: null,
    payUrl: null,
    number: null,
    receiptUrl: null,
    period: null,
    createdAt: now,
    paidAt: now,
  };
}

// Moving to another tier, and canceling (docs/design/billing-design.md, section 5):
// - A higher tier starts at once, for the full difference in price and in credits, and the renewal date
//   stays. On a yearly plan the difference is for the months left, the current one included.
// - A lower tier, or the same one paid by the other period, starts with the next renewal, and the owner
//   can undo it until then: choosing the present price again drops what waits, a cancellation too.
//
// An upgrade is an order that charges the card on file. Refused, it can be paid by hand on the provider's
// page for a day and is given up then. One whose answer never came is looked for and never charged again:
// the person was told that it didn't work.

import { ApiProblem } from '@devresponse/voice-api-kit';
import { DomainError, type Money, type OrgId, type OrgTransaction } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { ensureCatalog } from '../catalog/apply.ts';
import { type Catalog, type PriceTerms, priceTerms } from '../catalog/catalog.ts';
import { addMonths } from '../months.ts';
import type { LimitsSnapshot } from '../service.ts';
import { type BillingTransaction, scoped } from '../tables.ts';
import { savedCustomer } from './customers.ts';
import { askProvider, type OpenProvider, type PaymentDeps, reachableProvider } from './deps.ts';
import { changeOrder, insertOrder, type OrderRow, selectOrder } from './orders.ts';
import { orderDescription, settleCharge } from './settle.ts';
import {
  changeAccount,
  changeSubscription,
  endSubscription,
  liveSubscription,
  NEW_TERMS,
  type SubscriptionRow,
  sendTermsSoon,
  settleMonth,
} from './subscriptions.ts';
import { salesTax } from './tax.ts';

/** How far a provider's clock may be from ours when we look for a charge by its time. */
const CLOCK_SLACK_MS = 5 * 60_000;
/** A charge the provider has heard nothing of after this long, or has only begun, was never made. */
const UNANSWERED_MS = 15 * 60_000;

// What a change would do -------------------------------------------------------------------------------

/** What moving to a price does. `now` is what an upgrade charges, before sales tax. */
export type PlanChange =
  /** The present price: undoes what waits for the renewal. */
  | { when: 'stays'; price: PriceTerms }
  | { when: 'now'; price: PriceTerms; from: PriceTerms; next: PriceTerms | null; amount: Money }
  | { when: 'renewal'; price: PriceTerms };

/** The months of a paid period that are left, the current one included. */
export function monthsLeft(row: Pick<SubscriptionRow, 'period_start' | 'period_end'>, now: Date): number {
  let begun = 1;
  while (addMonths(row.period_start, begun) <= now) begun += 1;
  let all = begun;
  while (addMonths(row.period_start, all) < row.period_end) all += 1;
  return all - begun + 1;
}

export async function planChange(
  db: BillingTransaction,
  catalog: Catalog,
  row: SubscriptionRow,
  wanted: string,
  now: Date,
): Promise<PlanChange> {
  const from = await priceTerms(db, catalog, row.price_id);
  if (wanted === from.id) return { when: 'stays', price: from };
  const price = catalog.prices.find((one) => one.id === wanted && one.onSale && one.currency === from.currency);
  if (price === undefined || price.plan === null || from.plan === null) {
    throw new DomainError('invalid_input', "This isn't on sale: pass the id of a tier's price of /v1/billing/plans.");
  }
  if (catalog.rank(price.plan.key) <= catalog.rank(from.plan.key)) return { when: 'renewal', price };
  // At once, by the period that is paid already; the other period starts with the renewal.
  const { key, version } = price.plan;
  const mine =
    price.period === from.period
      ? price
      : catalog.prices.find(
          (one) =>
            one.onSale &&
            one.currency === from.currency &&
            one.period === from.period &&
            one.plan?.key === key &&
            one.plan.version === version,
        );
  if (mine === undefined) return { when: 'renewal', price };
  const full = Math.max(0, mine.amountMinor - from.amountMinor);
  const amountMinor = from.period === 'year' ? Math.round((full * monthsLeft(row, now)) / 12) : full;
  return {
    when: 'now',
    price: mine,
    from,
    next: mine === price ? null : price,
    amount: { amountMinor, currency: from.currency },
  };
}

/** The subscription a person may change now, or why not. */
export async function changeable(
  db: BillingTransaction,
  orgId: OrgId,
  snapshot: LimitsSnapshot,
): Promise<SubscriptionRow> {
  if (snapshot.effect.suspended) throw new DomainError('not_allowed', 'This organization is suspended.');
  const row = await liveSubscription(db, orgId);
  if (row === undefined) {
    throw new DomainError('conflict', 'This organization has no paid plan to change. Buy one with the checkout.');
  }
  if (row.status === 'late') {
    throw new DomainError(
      'conflict',
      "The last payment of this plan didn't go through. Pay it or change the card first.",
    );
  }
  if (row.period_end <= snapshot.now) {
    throw new DomainError('conflict', 'This plan is being renewed now. Try again in a few minutes.');
  }
  return row;
}

/** What the change to this price would do and cost, without doing it. */
export async function previewChange(deps: PaymentDeps, orgId: OrgId, wanted: string) {
  await ensureCatalog(deps.db, deps.limits.catalog, deps.now());
  return withOrg(deps.db, orgId, async (tx) => {
    const snapshot = await deps.limits.snapshot(tx);
    return scoped(tx, async (db) => {
      const row = await changeable(db, orgId, snapshot);
      const change = await planChange(db, deps.limits.catalog, row, wanted, snapshot.now);
      return { change, startsAt: change.when === 'renewal' ? row.period_end : null };
    });
  });
}

// Changing ---------------------------------------------------------------------------------------------

type Changed = { order: OrderRow; provider: OpenProvider } | { subscriptionId: string };

/** An order that charged the card on file, and where to pay it by hand when the card was refused. */
export interface Paid {
  order: OrderRow;
  url: string | null;
}

/** Moves the organization to the price. Answers the upgrade's order, and where to pay when the card was refused. */
export async function changePlan(
  deps: PaymentDeps,
  orgId: OrgId,
  input: { price: string; by: string },
): Promise<{ order: OrderRow | null; url: string | null }> {
  await ensureCatalog(deps.db, deps.limits.catalog, deps.now());
  await dropChanges(deps, orgId);
  const changed = await withOrg(deps.db, orgId, async (tx): Promise<Changed> => {
    const before = await deps.limits.snapshot(tx, { lock: true });
    const { row, change } = await scoped(tx, async (db) => {
      const row = await changeable(db, orgId, before);
      return { row, change: await planChange(db, deps.limits.catalog, row, input.price, before.now) };
    });
    if (change.when === 'now' && change.amount.amountMinor > 0) {
      const provider = reachableProvider(deps.adapters, row);
      return scoped(tx, async (db) => {
        const waiting = await openChanges(db, orgId);
        if (waiting.length > 0) throw new DomainError('conflict', 'Somebody else is changing this plan now.');
        const order = await insertOrder(db, {
          orgId,
          kind: 'upgrade',
          itemId: change.price.id,
          amount: change.amount,
          by: input.by,
          provider,
          now: before.now,
          subscriptionId: row.id,
          fromPriceId: change.from.id,
          thenPriceId: change.next?.id ?? null,
        });
        return { order, provider };
      });
    }
    await scoped(tx, async (db) => {
      await changeSubscription(db, row, {
        ...(change.when === 'now' ? { price_id: change.price.id } : {}),
        next_price_id:
          change.when === 'renewal' ? change.price.id : change.when === 'now' ? (change.next?.id ?? null) : null,
        cancel_at_end: false,
        ...NEW_TERMS,
      });
      const { plan } = change.price;
      await changeAccount(db, orgId, {
        state: 'active',
        ...(change.when === 'now' && plan !== null
          ? { plan_key: plan.key, plan_version: plan.version, price_id: change.price.id }
          : {}),
      });
    });
    await settleMonth(deps.limits, tx, before, 'plan_changed');
    return { subscriptionId: row.id };
  });
  if ('subscriptionId' in changed) {
    await sendTermsSoon(deps, orgId, changed.subscriptionId);
    return { order: null, url: null };
  }
  return chargeChange(deps, changed.provider, changed.order, input.by);
}

/** Charges the card on file for a change of the plan that starts now. */
export function chargeChange(deps: PaymentDeps, provider: OpenProvider, order: OrderRow, by: string): Promise<Paid> {
  const orgId = order.org_id;
  return askProvider(deps.logger, async () => {
    const customerId = await savedCustomer(deps, provider, orgId, by);
    const description = await withOrg(deps.db, orgId, (tx) => scoped(tx, (db) => orderDescription(db, deps, order)));
    const amount = { amountMinor: Number(order.amount_minor), currency: order.currency };
    const charge = await provider.charge({
      orderId: order.id,
      orgId,
      customerId,
      description,
      amount,
      tax: await salesTax(deps, provider, orgId, amount),
      startedBy: 'customer',
    });
    await settleCharge(deps, provider, charge);
    const after = await withOrg(deps.db, orgId, (tx) => scoped(tx, (db) => selectOrder(db, orgId, order.id)));
    return { order: after ?? order, url: charge.status === 'paid' ? null : charge.payUrl };
  });
}

/** The orders for an upgrade or for extra numbers that aren't paid yet. */
export function openChanges(db: BillingTransaction, orgId: OrgId): Promise<OrderRow[]> {
  return db
    .selectFrom('billing.orders')
    .selectAll()
    .where('org_id', '=', orgId)
    .where('kind', 'in', ['upgrade', 'extra_number'])
    .where('status', 'in', ['open', 'failed'])
    .execute();
}

/** Settles or gives up earlier changes that weren't paid, so only the newest choice can be. */
export async function dropChanges(deps: PaymentDeps, orgId: OrgId): Promise<void> {
  const waiting = await withOrg(deps.db, orgId, (tx) => scoped(tx, (db) => openChanges(db, orgId)));
  for (const order of waiting) {
    await askProvider(deps.logger, async () => {
      if ((await lookAtCardOrder(deps, reachableProvider(deps.adapters, order), order, { drop: true })) === 'waits') {
        throw new DomainError('conflict', 'Another change of this plan is being paid. Try again in a few minutes.');
      }
    });
  }
}

/**
 * Finds what became of an order that charges the card on file: an upgrade, extra numbers, an automatic
 * top-up, or a renewal of ours. With `drop`, or once its time is over, an unpaid one is given up, and so is
 * one that was begun and never made: whoever still wants it makes a new order. `waits`: the provider may
 * still be busy with it.
 */
export async function lookAtCardOrder(
  deps: PaymentDeps,
  provider: OpenProvider,
  order: OrderRow,
  options: { drop?: boolean } = {},
): Promise<'settled' | 'waits'> {
  const now = deps.now();
  let chargeId = order.charge_id;
  if (chargeId === null) {
    const from = new Date(order.created_at.getTime() - CLOCK_SLACK_MS);
    const to = new Date(order.created_at.getTime() + UNANSWERED_MS + CLOCK_SLACK_MS);
    chargeId = (await provider.charges(from, to)).find((charge) => charge.orderId === order.id)?.id ?? null;
    if (chargeId === null) {
      if (now.getTime() < order.created_at.getTime() + UNANSWERED_MS) return 'waits';
      await withOrg(deps.db, order.org_id, (tx) =>
        scoped(tx, (db) =>
          db
            .updateTable('billing.orders')
            .set({ status: 'canceled', reason: 'never_charged', next_look_at: null })
            .where('org_id', '=', order.org_id)
            .where('id', '=', order.id)
            .where('status', '=', 'open')
            .where('charge_id', 'is', null)
            .execute(),
        ),
      );
      return 'settled';
    }
  }
  const charge = await provider.read({ kind: 'charge', id: chargeId });
  if (charge?.kind === 'charge') await settleCharge(deps, provider, charge);
  const row = await withOrg(deps.db, order.org_id, (tx) => scoped(tx, (db) => selectOrder(db, order.org_id, order.id)));
  if (row === undefined || (row.status !== 'open' && row.status !== 'failed')) return 'settled';
  const unmade =
    charge?.kind === 'charge' &&
    charge.status === 'draft' &&
    row.status === 'open' &&
    now.getTime() >= row.created_at.getTime() + UNANSWERED_MS;
  const isOver = unmade || (row.expires_at !== null && row.expires_at <= now);
  if (options.drop !== true && !isOver) return 'waits';
  const reason =
    options.drop === true || row.reason === 'replaced' ? 'replaced' : unmade ? 'never_charged' : 'not_paid';
  await withOrg(deps.db, order.org_id, (tx) => scoped(tx, (db) => changeOrder(db, row, { reason })));
  if (charge === null) {
    // Somebody deleted it there, so nobody can pay it any more.
    await withOrg(deps.db, order.org_id, (tx) =>
      scoped(tx, (db) => changeOrder(db, row, { status: 'canceled', reason, next_look_at: null })),
    );
    return 'settled';
  }
  // Paid a moment ago after all: then it is carried out instead.
  await settleCharge(deps, provider, await provider.giveUp(chargeId));
  return 'settled';
}

// Canceling ----------------------------------------------------------------------------------------------

/**
 * Cancels the plan: it runs until the paid period ends, and choosing its price again undoes that. One
 * whose payment is late has nothing left that was paid for, so it ends now.
 */
export async function cancelPlan(deps: PaymentDeps, orgId: OrgId): Promise<void> {
  const row = await withOrg(deps.db, orgId, (tx) => scoped(tx, (db) => liveSubscription(db, orgId)));
  if (row === undefined) throw new DomainError('conflict', 'This organization has no paid plan to cancel.');
  if (row.status === 'late') {
    await askProvider(deps.logger, () => endSubscription(deps, row, { reason: 'canceled', refund: null, by: null }));
    return;
  }
  try {
    await dropChanges(deps, orgId);
  } catch (error) {
    // An upgrade that can't be given up now, or whose answer isn't there yet, keeps nobody from canceling:
    // the job gives it up, and one that turns out paid goes to an operator.
    if (!(error instanceof DomainError) && !(error instanceof ApiProblem)) throw error;
    await withOrg(deps.db, orgId, (tx) =>
      scoped(tx, async (db) => {
        const now = deps.now();
        for (const order of await openChanges(db, orgId)) {
          await changeOrder(db, order, { reason: 'replaced', expires_at: now, next_look_at: now });
        }
      }),
    );
  }
  const id = await withOrg(deps.db, orgId, (tx) => cancelAtEnd(deps, tx));
  if (id !== null) await sendTermsSoon(deps, orgId, id);
}

async function cancelAtEnd(deps: PaymentDeps, tx: OrgTransaction): Promise<string | null> {
  const before = await deps.limits.snapshot(tx, { lock: true });
  const id = await scoped(tx, async (db) => {
    const row = await liveSubscription(db, tx.orgId);
    if (row === undefined || row.cancel_at_end) return null;
    if (row.status === 'late') {
      throw new DomainError('conflict', "This plan's payment has just failed. Cancel once more to end it now.");
    }
    await changeSubscription(db, row, {
      cancel_at_end: true,
      next_price_id: null,
      next_extra_numbers: null,
      ...NEW_TERMS,
    });
    await changeAccount(db, tx.orgId, { state: 'canceled' });
    return row.id;
  });
  if (id !== null) await settleMonth(deps.limits, tx, before, 'plan_canceled');
  return id;
}

// Phone numbers beside the ones a tier includes (docs/design/billing-design.md, section 2). They belong to
// the subscription: more of them are charged now, for the months left of the paid period, and renew with
// the tier. Fewer start with the next payment, and that can be undone until then. Buying one here makes
// room for a number; the number itself is chosen under Phone numbers.

import { BILLING_PAYMENTS, DomainError, type Money, type OrgId } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { ensureCatalog } from '../catalog/apply.ts';
import { type Catalog, type PriceTerms, priceTerms } from '../catalog/catalog.ts';
import { type BillingTransaction, scoped } from '../tables.ts';
import { changeable, chargeChange, dropChanges, monthsLeft, openChanges, type Paid } from './changes.ts';
import { type PaymentDeps, reachableProvider } from './deps.ts';
import { insertOrder } from './orders.ts';
import { changeSubscription, NEW_TERMS, type SubscriptionRow, sendTermsSoon } from './subscriptions.ts';

/** What having `quantity` of them does. `now` is what the added ones charge, before sales tax. */
export type NumbersChange = {
  quantity: number;
  /** What each one costs with every payment of the plan. */
  each: Money;
  number: PriceTerms;
} & ({ when: 'stays' } | { when: 'renewal' } | { when: 'now'; added: number; amount: Money });

async function numbersChange(
  db: BillingTransaction,
  catalog: Catalog,
  row: SubscriptionRow,
  quantity: number,
  now: Date,
): Promise<NumbersChange> {
  if (row.cancel_at_end) {
    throw new DomainError('conflict', 'This plan is canceled. Choose it again first, then change its phone numbers.');
  }
  const plan = await priceTerms(db, catalog, row.price_id);
  const number =
    row.extra_price_id === null
      ? catalog.extraNumber(plan.currency)
      : await priceTerms(db, catalog, row.extra_price_id);
  if (number === undefined) throw new DomainError('conflict', "Extra phone numbers aren't on sale now.");
  const { currency } = number;
  const yearly = plan.period === 'year';
  const same = { quantity, number, each: { amountMinor: number.amountMinor * (yearly ? 12 : 1), currency } };
  const added = quantity - row.extra_numbers;
  if (added === 0) return { ...same, when: 'stays' };
  if (added < 0) return { ...same, when: 'renewal' };
  if (quantity > BILLING_PAYMENTS.EXTRA_NUMBERS_MAX) {
    throw new DomainError(
      'invalid_input',
      `A plan can have up to ${BILLING_PAYMENTS.EXTRA_NUMBERS_MAX} extra phone numbers. Ask DevResponse for more.`,
    );
  }
  const months = yearly ? monthsLeft(row, now) : 1;
  return { ...same, when: 'now', added, amount: { amountMinor: number.amountMinor * added * months, currency } };
}

/** What having this many extra numbers would do and cost, without doing it. */
export async function previewNumbers(deps: PaymentDeps, orgId: OrgId, quantity: number) {
  await ensureCatalog(deps.db, deps.limits.catalog, deps.now());
  return withOrg(deps.db, orgId, async (tx) => {
    const snapshot = await deps.limits.snapshot(tx);
    return scoped(tx, async (db) => {
      const row = await changeable(db, orgId, snapshot);
      const change = await numbersChange(db, deps.limits.catalog, row, quantity, snapshot.now);
      return { change, startsAt: change.when === 'renewal' ? row.period_end : null };
    });
  });
}

/** Sets how many the plan has. Answers the order of the added ones, and where to pay when the card was refused. */
export async function setNumbers(
  deps: PaymentDeps,
  orgId: OrgId,
  input: { quantity: number; by: string },
): Promise<Paid | null> {
  await ensureCatalog(deps.db, deps.limits.catalog, deps.now());
  await dropChanges(deps, orgId);
  const changed = await withOrg(deps.db, orgId, async (tx) => {
    const { now, ...before } = await deps.limits.snapshot(tx, { lock: true });
    return scoped(tx, async (db) => {
      const row = await changeable(db, orgId, { now, ...before });
      const change = await numbersChange(db, deps.limits.catalog, row, input.quantity, now);
      if (change.when !== 'now') {
        const next = change.when === 'renewal' ? change.quantity : null;
        if (next === row.next_extra_numbers) return { subscriptionId: null };
        await changeSubscription(db, row, { next_extra_numbers: next, ...NEW_TERMS });
        return { subscriptionId: row.id };
      }
      const provider = reachableProvider(deps.adapters, row);
      if ((await openChanges(db, orgId)).length > 0) {
        throw new DomainError('conflict', 'Somebody else is changing this plan now.');
      }
      const order = await insertOrder(db, {
        orgId,
        kind: 'extra_number',
        itemId: change.number.id,
        quantity: change.added,
        amount: change.amount,
        by: input.by,
        provider,
        now,
        subscriptionId: row.id,
        fromPriceId: row.price_id,
      });
      return { order, provider };
    });
  });
  if (changed.order === undefined) {
    if (changed.subscriptionId !== null) await sendTermsSoon(deps, orgId, changed.subscriptionId);
    return null;
  }
  return chargeChange(deps, changed.provider, changed.order, input.by);
}

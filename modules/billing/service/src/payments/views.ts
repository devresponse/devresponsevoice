// How the routes show what an organization pays for its tier (api-kit catalog, v1/billing.ts).

import type { AdapterLookup, Money, OrgTransaction } from '@devresponse/voice-contracts';
import type { Catalog, PriceTerms } from '../catalog/catalog.ts';
import { planTerms, priceTerms } from '../catalog/catalog.ts';
import { discountView } from '../promos/views.ts';
import { type BillingTransaction, scoped } from '../tables.ts';
import { planRef, priceView } from '../views.ts';
import type { PlanChange } from './changes.ts';
import type { NumbersChange } from './extra-numbers.ts';
import { openInvoice } from './invoices.ts';
import { askedToMove } from './moves.ts';
import { isOurs } from './renewals.ts';
import { chargeOf, discountOn, liveSubscription, nextTerms } from './subscriptions.ts';

async function tierOf(db: BillingTransaction, catalog: Catalog, price: PriceTerms) {
  if (price.plan === null) throw new Error(`${price.id} buys no tier`);
  return planRef(await planTerms(db, catalog, price.plan.key, price.plan.version));
}

/** The organization's subscription; null when it pays for no tier. */
export function subscriptionView(tx: OrgTransaction, catalog: Catalog, adapters: AdapterLookup) {
  return scoped(tx, async (db) => {
    const row = await liveSubscription(db, tx.orgId);
    if (row === undefined) return null;
    const price = await priceTerms(db, catalog, row.price_id);
    const goesOn = !row.cancel_at_end;
    const late = row.status === 'late';
    const amount = goesOn ? (await chargeOf(db, catalog, row, nextTerms(row))).amount : null;
    const promo = await discountOn(db, row);
    const next = row.next_price_id === null ? null : await priceTerms(db, catalog, row.next_price_id);
    const end = row.period_end.toISOString();
    return {
      price: priceView(price),
      plan: await tierOf(db, catalog, price),
      renews_at: goesOn && !late ? end : null,
      ends_at: goesOn ? null : end,
      next_amount: amount === null ? null : moneyView(amount),
      extra_numbers: row.extra_numbers,
      next_extra_numbers: goesOn ? row.next_extra_numbers : null,
      discount: promo === null ? null : { ...discountView(promo), payments_left: row.discount_payments },
      next: next === null ? null : { price: priceView(next), plan: await tierOf(db, catalog, next), starts_at: end },
      late:
        !late || row.late_since === null
          ? null
          : {
              since: row.late_since.toISOString(),
              pay_url: (await openInvoice(db, tx.orgId, row.id))?.pay_url ?? null,
              next_try_at: isOurs(row) ? (row.next_look_at?.toISOString() ?? null) : null,
            },
      new_card_by: (await askedToMove(db, adapters, row)) === null ? null : end,
    };
  });
}

export async function changeView(
  tx: OrgTransaction,
  catalog: Catalog,
  { change, startsAt }: { change: PlanChange; startsAt: Date | null },
) {
  // An upgrade to another period starts at once by the paid one: the page shows the price asked for.
  const price = change.when === 'now' ? (change.next ?? change.price) : change.price;
  return {
    price: priceView(price),
    plan: await scoped(tx, (db) => tierOf(db, catalog, price)),
    when: change.when,
    starts_at: startsAt?.toISOString() ?? null,
    amount: {
      amount_minor: change.when === 'now' ? change.amount.amountMinor : 0,
      currency: price.currency,
    },
  };
}

const moneyView = (money: Money) => ({ amount_minor: money.amountMinor, currency: money.currency });

export function numbersView({ change, startsAt }: { change: NumbersChange; startsAt: Date | null }) {
  const { quantity, when, each } = change;
  const amount = change.when === 'now' ? change.amount : { amountMinor: 0, currency: each.currency };
  return {
    quantity,
    when,
    starts_at: startsAt?.toISOString() ?? null,
    amount: moneyView(amount),
    each: moneyView(each),
  };
}

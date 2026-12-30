// What we sell, as a provider's page, renewal and receipt name it, and what it costs.

import type { Money, SoldItem, SoldLine } from '@devresponse/voice-contracts';
import type { Catalog, PackTerms, PriceTerms } from '../catalog/catalog.ts';
import { planTerms, priceTerms } from '../catalog/catalog.ts';
import { DEFAULT_CURRENCY } from '../months.ts';
import type { BillingTransaction } from '../tables.ts';
import { credits } from '../views.ts';

/** What a purchase is called: a tier's name, or a number of credits. */
export async function priceName(db: BillingTransaction, catalog: Catalog, price: PriceTerms): Promise<string> {
  return price.plan === null
    ? 'Extra phone number'
    : (await planTerms(db, catalog, price.plan.key, price.plan.version)).name;
}

export const packName = (pack: PackTerms): string => `${credits(pack.creditsMilli).toLocaleString('en-CA')} AI credits`;

const money = (item: { amountMinor: number; currency: string }): Money => ({
  amountMinor: item.amountMinor,
  currency: item.currency,
});

export function soldPack(pack: PackTerms): SoldItem {
  return { id: pack.id, name: packName(pack), interval: null, amount: money(pack) };
}

/** What a subscription is for: a tier's price, and the extra numbers with the price they were sold at. */
export interface SubscriptionTerms {
  priceId: string;
  extraNumbers: number;
  /** Today's when left out. */
  extraPriceId?: string | null;
}

/**
 * What a subscription charges each period: the tier, and the extra phone numbers. A provider's
 * subscription has one length of period, so on a yearly plan an extra number is sold by the year too, at
 * twelve times its month.
 */
export async function subscriptionLines(
  db: BillingTransaction,
  catalog: Catalog,
  sold: SubscriptionTerms,
): Promise<SoldLine[]> {
  const price = await priceTerms(db, catalog, sold.priceId);
  const name = await priceName(db, catalog, price);
  const lines: SoldLine[] = [
    { item: { id: price.id, name, interval: price.period, amount: money(price) }, quantity: 1 },
  ];
  if (sold.extraNumbers > 0) {
    const { extraPriceId: id } = sold;
    const number = id == null ? catalog.extraNumber(price.currency) : await priceTerms(db, catalog, id);
    if (number === undefined) throw new Error(`the catalog sells no extra phone number in ${price.currency}`);
    lines.push({ item: await extraNumberItem(db, catalog, number, price), quantity: sold.extraNumbers });
  }
  return lines;
}

/** One extra phone number beside a tier at this price, for each of its periods. */
async function extraNumberItem(
  db: BillingTransaction,
  catalog: Catalog,
  number: PriceTerms,
  price: PriceTerms,
): Promise<SoldItem> {
  const yearly = price.period === 'year';
  return {
    id: yearly ? `${number.id}:year` : number.id,
    name: await priceName(db, catalog, number),
    interval: price.period,
    amount: { amountMinor: number.amountMinor * (yearly ? 12 : 1), currency: number.currency },
  };
}

/** What the lines cost together. */
export function linesAmount(lines: readonly SoldLine[]): Money {
  return {
    amountMinor: lines.reduce((sum, { item, quantity }) => sum + item.amount.amountMinor * quantity, 0),
    currency: lines[0]?.item.amount.currency ?? DEFAULT_CURRENCY,
  };
}

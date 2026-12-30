// What a promo code's discount takes off, and of which prices (docs/design/billing-design.md, section 4).
// A redemption keeps the terms it was promised (billing.promo_redemptions), so what an operator does to
// the campaign later changes nothing for who has the discount already.

import type { BillingPeriod, Money, SaleDiscount } from '@devresponse/voice-contracts';
import type { Selectable } from 'kysely';
import type { PriceTerms } from '../catalog/catalog.ts';
import type { BillingDatabase } from '../tables.ts';

export type CampaignRow = Selectable<BillingDatabase['billing.promo_campaigns']>;
export type CodeRow = Selectable<BillingDatabase['billing.promo_codes']>;
export type RedemptionRow = Selectable<BillingDatabase['billing.promo_redemptions']>;
export type PromoKind = 'discount' | 'credits' | 'trial' | 'plan';

/** The columns a campaign and a redemption share. */
export type PromoTerms = Pick<
  CampaignRow,
  | 'name'
  | 'kind'
  | 'percent_off'
  | 'amount_off_minor'
  | 'currency'
  | 'payments'
  | 'plan_keys'
  | 'periods'
  | 'credits_milli'
  | 'days'
  | 'plan_key'
  | 'months'
>;

type DiscountTerms = Pick<PromoTerms, 'payments' | 'plan_keys' | 'periods'>;

/** Whether the discount goes with this price: one counted in months never does with a yearly one. */
export function covers(terms: DiscountTerms, price: Pick<PriceTerms, 'plan' | 'period'>): boolean {
  if (price.plan === null) return false;
  if (terms.payments !== null && price.period === 'year') return false;
  return (
    (terms.plan_keys === null || terms.plan_keys.includes(price.plan.key)) &&
    (terms.periods === null || (terms.periods as BillingPeriod[]).includes(price.period))
  );
}

/** The discount as a provider takes it, for the next `payments` of the subscription; null for all of them. */
export function saleDiscount(
  terms: Pick<PromoTerms, 'name' | 'percent_off' | 'amount_off_minor' | 'currency'>,
  id: string,
  payments: number | null,
): SaleDiscount {
  const { percent_off, amount_off_minor, currency } = terms;
  if (percent_off !== null) return { id, name: terms.name, off: { percent: percent_off }, payments };
  if (amount_off_minor === null || currency === null) throw new Error(`the promo ${id} is no discount`);
  return { id, name: terms.name, off: { amount: { amountMinor: Number(amount_off_minor), currency } }, payments };
}

/** The amount less the discount, as every provider works it out. */
export function lessDiscount(amount: Money, discount: Pick<SaleDiscount, 'off'> | null): Money {
  if (discount === null) return amount;
  const { off } = discount;
  const minor = 'percent' in off ? Math.round((amount.amountMinor * off.percent) / 100) : off.amount.amountMinor;
  return { ...amount, amountMinor: Math.max(0, amount.amountMinor - minor) };
}

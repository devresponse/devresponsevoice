// How the routes show what a promo code gives (api-kit catalog, v1/billing.ts and ops/promos.ts).

import type { BillingPeriod, Money } from '@devresponse/voice-contracts';
import { credits } from '../views.ts';
import type { PromoKind, PromoTerms } from './terms.ts';

const money = (amount: Money) => ({ amount_minor: amount.amountMinor, currency: amount.currency });

export function discountView(terms: Pick<PromoTerms, 'name' | 'percent_off' | 'amount_off_minor' | 'currency'>) {
  const { name, percent_off, amount_off_minor, currency } = terms;
  return {
    name,
    percent_off,
    amount_off:
      amount_off_minor === null || currency === null ? null : { amount_minor: Number(amount_off_minor), currency },
  };
}

export function termsView(terms: PromoTerms) {
  return {
    kind: terms.kind as PromoKind,
    ...discountView(terms),
    payments: terms.payments,
    plans: terms.plan_keys,
    periods: terms.periods as BillingPeriod[] | null,
    credits: terms.credits_milli === null ? null : credits(Number(terms.credits_milli)),
    days: terms.days,
    plan: terms.plan_key,
    months: terms.months,
  };
}

export const offerView = (terms: PromoTerms, endsAt: Date | null, firstPayment: Money | null) => ({
  ...termsView(terms),
  ends_at: endsAt?.toISOString() ?? null,
  first_payment: firstPayment === null ? null : money(firstPayment),
});

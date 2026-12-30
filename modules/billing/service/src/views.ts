// How the module's routes show an account, its credits and its months (api-kit catalog, v1/billing.ts and
// ops/billing.ts). Amounts leave as numbers of credits; inside, they are whole thousandths.

import { etagOf } from '@devresponse/voice-api-kit';
import {
  type BillingPeriod,
  CREDIT_EVENTS,
  type CreditEvent,
  MILLI_PER_CREDIT,
  PLAN_FEATURES,
  type PlanLimits,
  type TrialOffer,
  unitsFor,
} from '@devresponse/voice-contracts';
import { type MonthUse, monthBrought, storedAllowances, tierLimits } from './account.ts';
import type { Catalog, PlanTerms, PriceTerms } from './catalog/catalog.ts';
import type { CreditBalance, CreditKind, CreditLot } from './credits/ledger.ts';
import type { LimitsSnapshot } from './service.ts';
import type { TrialState } from './trials.ts';

/** Thousandths as a number of credits: 12,500 is 12.5. */
export const credits = (milli: number): number => milli / MILLI_PER_CREDIT;

export const planRef = (terms: PlanTerms) => ({ key: terms.key, name: terms.name, version: terms.version });

const limitsView = (limits: PlanLimits | null) => (limits === null ? null : { ...limits });

/** A balance by kind, in the order the credits are used. */
export function balanceView(balance: CreditBalance) {
  const kinds = new Map<CreditKind, number>();
  for (const lot of balance.lots) kinds.set(lot.kind, (kinds.get(lot.kind) ?? 0) + lot.remaining);
  return {
    available: credits(balance.available),
    held: credits(balance.held),
    left: credits(balance.remaining),
    by_kind: [...kinds].map(([kind, milli]) => ({ kind, left: credits(milli) })),
  };
}

export function lotView(lot: CreditLot) {
  return {
    id: lot.id,
    kind: lot.kind,
    granted: credits(lot.granted),
    left: credits(lot.remaining),
    starts_at: lot.startsAt.toISOString(),
    ends_at: lot.expiresAt?.toISOString() ?? null,
    frozen: lot.frozenAt !== null,
    note: lot.note,
  };
}

export function usageView(month: MonthUse) {
  return {
    credits: credits(month.usedMilli),
    uncharged_credits: credits(month.absorbedMilli),
    call_seconds: month.callSeconds + month.ownKeySeconds,
    own_key_seconds: month.ownKeySeconds,
    outbound_seconds: month.outboundSeconds,
    transfers: month.transfers,
    texts_sent: month.textSegments + month.ownKeyTextSegments,
    texts_received: month.textSegmentsReceived,
    ai_chat_replies: month.aiChatReplies,
    ai_email_replies: month.aiEmailReplies,
    ai_text_replies: month.aiTextReplies,
    instant_answers: month.instantAnswers,
    emails_sent: month.emails,
    emails_received: month.emailsReceived,
  };
}

export const trialView = (trial: TrialOffer) => ({
  status: trial.status,
  available_from: trial.availableFrom?.toISOString() ?? null,
  ends_at: trial.endsAt?.toISOString() ?? null,
});

export function accountView<S, T>(
  snapshot: LimitsSnapshot,
  balance: CreditBalance,
  { trial, heldUntil }: TrialState,
  subscription: S,
  autoTopUp: T,
  asksRegion: boolean,
) {
  const { account, effect, month, terms } = snapshot;
  return {
    state: account.state,
    suspended: effect.suspended,
    time_zone: snapshot.timeZone,
    plan: planRef(terms),
    currency: account.currency,
    month_start: account.cycleStart.toISOString(),
    month_end: account.cycleEnd.toISOString(),
    month_credits: credits(monthBrought(month)),
    credits: balanceView(balance),
    usage: usageView(month),
    features: [...terms.features],
    limits: limitsView(tierLimits(account, terms)),
    call_limit_seconds: effect.callLimitSeconds,
    trial_ends_at: effect.trialEndsAt?.toISOString() ?? null,
    trial: trialView(trial),
    held_until: heldUntil?.toISOString() ?? null,
    grace_ends_at: effect.graceEndsAt?.toISOString() ?? null,
    paid_until: effect.paidUntil?.toISOString() ?? null,
    free_until: account.freeUntil?.toISOString() ?? null,
    subscription,
    auto_top_up: autoTopUp,
    tax_region: account.taxRegion,
    tax_region_needed: asksRegion && account.taxRegion === null,
  };
}

export function entitlementsView(snapshot: LimitsSnapshot, balance: CreditBalance, catalog: Catalog) {
  const { account, effect, terms } = snapshot;
  return {
    plan: planRef(terms),
    state: account.state,
    suspended: effect.suspended,
    features: PLAN_FEATURES.map((feature) => {
      const lowest = catalog.lowestWith(feature);
      return {
        feature,
        included: terms.features.includes(feature),
        plan: lowest === undefined ? null : { key: lowest.key, name: lowest.name },
      };
    }),
    limits: limitsView(tierLimits(account, terms)),
    call_limit_seconds: effect.callLimitSeconds,
    credits_left: balance.available > 0,
  };
}

// The tiers on offer ----------------------------------------------------------------------------------

export const priceView = (price: PriceTerms) => ({
  id: price.id,
  period: price.period as BillingPeriod,
  amount: { amount_minor: price.amountMinor, currency: price.currency },
});

const UNITS: Record<CreditEvent, 'second' | 'transfer' | 'segment' | 'reply'> = {
  voice_in: 'second',
  voice_out: 'second',
  voice_own_keys: 'second',
  transfer: 'transfer',
  text_sent: 'segment',
  text_received: 'segment',
  ai_chat_reply: 'reply',
  ai_email_reply: 'reply',
  ai_text_reply: 'reply',
};

/** What is on sale, with prices in the account's currency. */
export function plansView(
  catalog: Catalog,
  snapshot: Pick<LimitsSnapshot, 'terms' | 'account'>,
  paymentsOpen: boolean,
) {
  const { currency } = snapshot.account;
  const offered = catalog.prices.filter((price) => price.onSale && price.currency === currency);
  const extra = offered.find((price) => price.plan === null);
  const { trial } = catalog.file;
  return {
    currency,
    plans: catalog.plans
      .filter((plan) => plan.onSale)
      .map((plan) => ({
        ...planRef(plan),
        agreed: plan.agreed,
        current: plan.key === snapshot.terms.key,
        credits: plan.creditsMilli === null ? null : credits(plan.creditsMilli),
        features: [...plan.features],
        limits: limitsView(plan.limits),
        call_limit_seconds: plan.callLimitSeconds,
        prices: offered
          .filter((price) => price.plan?.key === plan.key && price.plan.version === plan.version)
          .map(priceView),
      })),
    packs: catalog.packs
      .filter((pack) => pack.onSale && pack.currency === currency)
      .map((pack) => ({
        id: pack.id,
        credits: credits(pack.creditsMilli),
        amount: { amount_minor: pack.amountMinor, currency: pack.currency },
      })),
    extra_number: extra === undefined ? null : priceView(extra),
    rates: CREDIT_EVENTS.map((event) => {
      const rate = catalog.rate(event);
      return { event, credits: credits(rate.milli), per: rate.per, unit: UNITS[event] };
    }),
    trial: { plan_key: trial.plan, credits: trial.credits, days: trial.days },
    payments_open: paymentsOpen,
  };
}

// The operator's account --------------------------------------------------------------------------------

/**
 * The account as /v1/ops/billing/accounts shows it (OpsBillingAccountSchema). Its `usage` is in seconds
 * of calls, from before credits: the month's credits as the inbound seconds they pay for.
 */
export function opsAccountView(
  orgId: string,
  snapshot: Omit<LimitsSnapshot, 'now'>,
  balance: CreditBalance,
  catalog: Catalog,
  hasSubscription: boolean,
) {
  const { account, effect, month, terms } = snapshot;
  const { currency, priceId } = account;
  // key@version
  const at = priceId?.lastIndexOf('@') ?? -1;
  return {
    org_id: orgId,
    org_name: snapshot.orgName,
    time_zone: snapshot.timeZone,
    state: account.state,
    suspended: effect.suspended,
    has_subscription: hasSubscription,
    plan_key: terms.key,
    plan_name: terms.name,
    plan_version: terms.version,
    price_key: priceId?.slice(0, at) ?? null,
    price_version: priceId === null ? null : Number(priceId.slice(at + 1)),
    currency,
    cycle_start: account.cycleStart.toISOString(),
    cycle_end: account.cycleEnd.toISOString(),
    month_credits: credits(monthBrought(month)),
    used_credits: credits(month.usedMilli),
    uncharged_credits: credits(month.absorbedMilli),
    credits: balanceView(balance),
    usage: {
      included_seconds: unitsFor(catalog.rate('voice_in'), monthBrought(month)),
      used_seconds: month.callSeconds,
      outbound_seconds: month.outboundSeconds,
      overage_amount: { amount_minor: 0, currency },
    },
    cap: null,
    call_limit_seconds: effect.callLimitSeconds,
    trial_ends_at: effect.trialEndsAt?.toISOString() ?? null,
    grace_ends_at: effect.graceEndsAt?.toISOString() ?? null,
    paid_until: effect.paidUntil?.toISOString() ?? null,
    allowances: account.managed === null ? null : storedAllowances(account.managed),
  };
}

/** Its ETag. A change of the managed plan is refused when the terms changed, not when a call used credits. */
export function opsAccountTag(view: ReturnType<typeof opsAccountView>): string {
  const { state, has_subscription, plan_key, plan_version, price_key, price_version } = view;
  const { call_limit_seconds, trial_ends_at, paid_until, allowances } = view;
  const plan = { state, has_subscription, plan_key, plan_version, price_key, price_version };
  return etagOf(view, { ...plan, call_limit_seconds, trial_ends_at, paid_until, allowances });
}

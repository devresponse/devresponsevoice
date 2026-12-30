// The payment provider (14.2): Polar live; Stripe, then Paddle, coded as fallbacks. Adapters:
// W4-POLAR, W4-STRIPE, W4-PADDLE. Our own ledger (14.4) is the record; the provider bills from it.
// A switch moves new checkouts at once and existing subscribers at renewal (14.2), so work on an
// existing subscriber uses the provider that holds it (AdapterLookup.adapter with the account's provider).

import { z } from 'zod';
import {
  type CallId,
  CurrencySchema,
  type LocalDate,
  type Money,
  MoneySchema,
  NonNegativeMoneyJsonSchema,
  type OrgId,
} from '../common.ts';

export const BillingProviderIdSchema = z.enum(['polar', 'stripe', 'paddle']);
export type BillingProviderId = z.infer<typeof BillingProviderIdSchema>;

/** 14.5; docs/design/billing-design.md, section 5. */
export const BillingAccountStateSchema = z.enum(['free', 'trial', 'managed', 'active', 'past_due', 'canceled']);
export type BillingAccountState = z.infer<typeof BillingAccountStateSchema>;

export const BillingIntervalSchema = z.enum(['month', 'year']);
export type BillingInterval = z.infer<typeof BillingIntervalSchema>;

// The catalog: `billing/catalog.json`, owned by W4-CAT (14.3). JSON, so snake_case. -----------------

/** Per-unit prices past the allowance (14.3), in the price's own currency. */
export const CatalogOverageSchema = z.strictObject({
  per_minute: NonNegativeMoneyJsonSchema,
  per_text_segment: NonNegativeMoneyJsonSchema,
  per_transfer: NonNegativeMoneyJsonSchema,
});
export type CatalogOverage = z.infer<typeof CatalogOverageSchema>;

/**
 * One version of a plan's price. A sold price never changes: editing one, overage included, adds a
 * version, and subscribers keep theirs until they move (BL-5, 14.3). Rating takes the unit prices
 * from the account's price version (14.4).
 */
export const CatalogPriceSchema = z
  .strictObject({
    /** Stable across versions, such as `starter-month-cad`. */
    key: z.string().min(1),
    version: z.number().int().positive(),
    interval: BillingIntervalSchema,
    currency: CurrencySchema,
    amount_minor: z.number().int().nonnegative(),
    /** Null where the plan refuses usage past the allowance (Free, 14.3). */
    overage: CatalogOverageSchema.nullable(),
    /**
     * The extra prices this price version sells (14.3 "Other prices"), by key and version: at most one
     * of each kind, in the price's own currency. Rating takes own-key minutes and extra numbers from
     * them, so a subscriber keeps their extras' versions with their plan price version, and 14.7's one
     * `price_id` is enough (BL-5, 14.4; QUESTIONS.md Q15).
     */
    extras: z.array(z.strictObject({ key: z.string().min(1), version: z.number().int().positive() })),
    retired: z.boolean(),
  })
  .superRefine((price, ctx) => {
    if (price.overage === null) return;
    for (const [name, money] of Object.entries(price.overage)) {
      if (money.currency !== price.currency) {
        ctx.addIssue({ code: 'custom', path: ['overage', name], message: "overage is in the price's own currency" });
      }
    }
  });
export type CatalogPrice = z.infer<typeof CatalogPriceSchema>;

export const CatalogPlanSchema = z
  .strictObject({
    /** Such as `free`, `starter`, `pro`, `enterprise`. */
    key: z.string().min(1),
    name: z.string().min(1),
    /** Allowances and prices set by the operator per organization (Enterprise; `managed` accounts, 14.5). */
    managed: z.boolean(),
    /** Per cycle (BL-6); null on a managed plan, whose allowances live on each account (14.7). */
    allowances: z
      .strictObject({
        voice_minutes: z.number().int().nonnegative(),
        text_segments: z.number().int().nonnegative(),
        transfers: z.number().int().nonnegative(),
        phone_numbers: z.number().int().nonnegative(),
      })
      .nullable(),
    outbound: z.enum(['off', 'callbacks_and_reminders', 'all']),
    /**
     * The longest one call may last (IN-6), in seconds: PLAN_CALL_LIMIT_SECONDS, 30 minutes, on every
     * plan unless the operator sets another (Yuri, 8 December 2026, review item 47; QUESTIONS.md Q196).
     * Null on a managed plan, whose limit lives on each account with its allowances (14.7).
     * BillingAccountEffect.callLimitSeconds gives the one that applies.
     */
    call_limit_seconds: z.number().int().positive().nullable(),
    prices: z.array(CatalogPriceSchema),
  })
  .superRefine((plan, ctx) => {
    if (plan.managed !== (plan.allowances === null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['allowances'],
        message: 'a managed plan has no allowances; any other plan has them',
      });
    }
    if (plan.managed !== (plan.call_limit_seconds === null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['call_limit_seconds'],
        message: 'a managed plan has no call limit, which each account carries; any other plan has one',
      });
    }
  });
export type CatalogPlan = z.infer<typeof CatalogPlanSchema>;

/** A versioned price outside the plans (14.3 "Other prices"), versioned like plan prices (BL-5). */
export const CatalogExtraSchema = z.strictObject({
  /** Stable across versions, such as `extra-number-month-cad`. */
  key: z.string().min(1),
  /** `own_key_minute`: the platform rate for minutes on the organization's own keys (BL-7). */
  kind: z.enum(['extra_phone_number_monthly', 'own_key_minute']),
  version: z.number().int().positive(),
  currency: CurrencySchema,
  amount_minor: z.number().int().nonnegative(),
  retired: z.boolean(),
});
export type CatalogExtra = z.infer<typeof CatalogExtraSchema>;

/** `billing/catalog.json` (14.3). Prices are data, not code (20.1 row 14). */
export const CatalogSchema = z
  .strictObject({
    /** Increases with every applied change. */
    version: z.number().int().positive(),
    plans: z.array(CatalogPlanSchema).min(1),
    extras: z.array(CatalogExtraSchema),
  })
  .superRefine((catalog, ctx) => {
    const planKeys = catalog.plans.map((plan) => plan.key);
    if (new Set(planKeys).size !== planKeys.length) {
      ctx.addIssue({ code: 'custom', path: ['plans'], message: 'plan keys are unique' });
    }
    const versions = [...catalog.plans.flatMap((plan) => plan.prices), ...catalog.extras].map(
      (price) => `${price.key}@${price.version}`,
    );
    if (new Set(versions).size !== versions.length) {
      ctx.addIssue({ code: 'custom', message: 'each price key and version appears once' });
    }
    catalog.plans.forEach((plan, p) => {
      plan.prices.forEach((price, i) => {
        const kinds = new Set<string>();
        price.extras.forEach((ref, e) => {
          const path = ['plans', p, 'prices', i, 'extras', e];
          const extra = catalog.extras.find((x) => x.key === ref.key && x.version === ref.version);
          if (extra === undefined) {
            ctx.addIssue({ code: 'custom', path, message: `no extra ${ref.key}@${ref.version} in the catalog` });
            return;
          }
          if (extra.currency !== price.currency) {
            ctx.addIssue({ code: 'custom', path, message: "an extra is in the price's own currency" });
          }
          if (kinds.has(extra.kind)) {
            ctx.addIssue({ code: 'custom', path, message: `a price sells one ${extra.kind} at most` });
          }
          kinds.add(extra.kind);
        });
      });
    });
  });
export type Catalog = z.infer<typeof CatalogSchema>;

/**
 * What `syncCatalog` did at the provider, or would do with `dryRun` (`drv ops billing plan` and
 * `apply`, 14.3). It lists every catalog item, unchanged ones included, with the provider's ID, so
 * W4-CAT can store each price version's provider ID (14.7 `billing_prices`).
 */
export interface CatalogDiff {
  provider: BillingProviderId;
  dryRun: boolean;
  changes: Array<{
    action: 'create' | 'update' | 'retire' | 'none';
    kind: 'product' | 'price' | 'meter';
    key: string;
    /** The price version; null for products and meters. */
    version: number | null;
    /** The provider's ID for it; null for a create on a dry run. */
    providerId: string | null;
    detail: string;
  }>;
}

// Accounts, usage and events ------------------------------------------------------------------------

/** An organization's billing account (14.7, `billing_accounts`). */
export interface BillingAccount {
  orgId: OrgId;
  state: BillingAccountState;
  provider: BillingProviderId;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  /** The provider's price ID for the account's price version. */
  priceId: string | null;
  currency: string;
  /** The allowance cycle: monthly from the subscription date, also on yearly plans (BL-6). */
  cycleStart: Date;
  cycleEnd: Date;
  /**
   * `canceled`: when the paid period ends, the `endsAt` of the provider's `subscription.canceled`
   * event, which `billing.reconcile` stores with the state (14.7 `billing_accounts`); null in every
   * other state, and null again once a later `subscription.updated` withdraws the cancellation
   * (`changePlan`). On a yearly plan it is up to a year after `cycleEnd`. W1-LIM answers it as
   * BillingAccountEffect.paidUntil, so a canceled account keeps its plan until then (QUESTIONS.md
   * Q235). No provider call reads it: the provider keeps its own period end.
   */
  paidUntil: Date | null;
  /** The overage cap for the cycle; null for none. */
  cap: Money | null;
}

/** The meters and charges usage is rated into (14.4, "What counts"). */
export type RatedLineKind = 'overage_minutes' | 'own_key_minutes' | 'text_segments' | 'transfers' | 'extra_numbers';

/** One `billing_ledger` line (14.4, 14.7). */
export interface RatedLine {
  /** Unique: `org:cycle:kind:source`. Providers take each key once (14.4). */
  key: string;
  orgId: OrgId;
  /** The cycle's start date. */
  cycle: LocalDate;
  kind: RatedLineKind;
  quantity: number;
  unitPrice: Money;
  amount: Money;
  callId: CallId | null;
  at: Date;
}

/** What the provider made of one reported line: `billing_ledger.provider reference` (14.7), for tracing (BL-9). */
export interface ReportedLine {
  key: string;
  /** The provider's meter event or charge ID; null where the provider gives none. */
  providerRef: string | null;
}

const BillingEventBase = {
  provider: BillingProviderIdSchema,
  providerEventId: z.string().min(1),
  occurredAt: z.coerce.date(),
  /** From the metadata we set at checkout; null when the provider didn't echo it. */
  orgId: z.string().min(1).nullable(),
  providerCustomerId: z.string().min(1).nullable(),
  providerSubscriptionId: z.string().min(1).nullable(),
};

/** The provider's own billing period, which on a yearly plan is a year: never the allowance cycle (BL-6). */
const ProviderPeriod = { periodStart: z.coerce.date(), periodEnd: z.coerce.date() };

/** An invoice's period; null for a charge that has none. */
const InvoicePeriod = { periodStart: z.coerce.date().nullable(), periodEnd: z.coerce.date().nullable() };

/**
 * A provider webhook, normalized. Stored once by `providerEventId` (14.7 `billing_provider_events`)
 * and applied in order per subscription by `billing.reconcile` (14.6, 14.8). It never leaves Voice,
 * so it stays camelCase; the schema reads it back from storage, turning its timestamps into Dates.
 */
export const BillingEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...BillingEventBase, type: z.literal('checkout.completed'), priceId: z.string().min(1) }),
  z.strictObject({
    ...BillingEventBase,
    ...ProviderPeriod,
    type: z.literal('subscription.active'),
    priceId: z.string().min(1),
  }),
  z.strictObject({
    ...BillingEventBase,
    ...ProviderPeriod,
    type: z.literal('subscription.updated'),
    priceId: z.string().min(1),
  }),
  z.strictObject({ ...BillingEventBase, type: z.literal('subscription.past_due') }),
  z.strictObject({ ...BillingEventBase, type: z.literal('subscription.canceled'), endsAt: z.coerce.date() }),
  z.strictObject({
    ...BillingEventBase,
    ...InvoicePeriod,
    type: z.literal('invoice.paid'),
    invoiceId: z.string().min(1),
    amount: MoneySchema,
    tax: MoneySchema,
    url: z.string().nullable(),
  }),
  z.strictObject({
    ...BillingEventBase,
    ...InvoicePeriod,
    type: z.literal('invoice.failed'),
    invoiceId: z.string().min(1),
    amount: MoneySchema,
  }),
]);
export type BillingEvent = z.infer<typeof BillingEventSchema>;
export type BillingEventType = BillingEvent['type'];

export interface BillingProvider {
  readonly id: BillingProviderId;
  /**
   * When the provider takes usage (14.2): as it happens (Polar, Stripe meter events), or once at the
   * cycle's close (Paddle's one-time charges). `billing.report` follows it (14.8).
   */
  readonly usageTiming: 'as_it_happens' | 'cycle_close';
  syncCatalog(catalog: Catalog, options: { dryRun: boolean }): Promise<CatalogDiff>;
  /** Returns the provider's customer ID, creating the customer once. */
  ensureCustomer(account: BillingAccount, contact: { email: string; name: string }): Promise<string>;
  /**
   * A checkout page for a new subscription, or `changed` when an existing one moved to the price. A
   * move withdraws a pending cancellation, as `changePlan` with `now` does.
   */
  checkout(input: {
    account: BillingAccount;
    priceId: string;
    discountCode?: string;
    returnUrl: string;
  }): Promise<{ url: string } | { changed: true }>;
  /**
   * Upgrades `now`, prorated by the provider; downgrades at `cycle_end` (14.5). `cycle_end`, as 14.2
   * names it, is the end of the provider's current billing period: the subscription events'
   * `periodEnd`, a year away on a yearly plan. Never BillingAccount.cycleEnd, the monthly allowance
   * cycle (BL-6). So the customer keeps what they paid for, every provider does it natively, and no
   * mid-term proration is needed (QUESTIONS.md Q15).
   *
   * The latest choice holds. A change made `now` drops a change scheduled for `cycle_end` and
   * withdraws a cancellation set for `cycle_end`: the subscription is no longer set to end, and the
   * provider sends `subscription.updated`. No event names the withdrawal, so `billing.reconcile` reads
   * a `subscription.updated` that follows a `subscription.canceled` whose `endsAt` has not passed as
   * the cancellation withdrawn, and the account stays on its plan. A change scheduled for `cycle_end`
   * withdraws nothing (QUESTIONS.md Q76, Q203).
   */
  changePlan(account: BillingAccount, priceId: string, when: 'now' | 'cycle_end'): Promise<void>;
  /**
   * `cycle_end` as in `changePlan`: a canceled account keeps its paid plan until the provider's period
   * ends (14.5 "Paid plan until the cycle ends", read the same way; Q15). The provider sends
   * `subscription.canceled` at once, with `endsAt` at that period end. A plan picked `now` before
   * then withdraws the cancellation (`changePlan`, `checkout`; Q203).
   */
  cancel(account: BillingAccount, when: 'now' | 'cycle_end'): Promise<void>;
  /**
   * Reports one account's unreported lines of one cycle: the account names the provider's customer and
   * subscription. Idempotent by `line.key` (14.4). Returns each line's provider reference.
   */
  reportUsage(account: BillingAccount, lines: RatedLine[]): Promise<ReportedLine[]>;
  /** Cards, invoices, cancellation. */
  portalUrl(account: BillingAccount): Promise<string>;
  /**
   * Checks the signature and normalizes the events, for W4-BAPI's `POST /hooks/billing/<provider>`,
   * which passes the provider's webhook signing secret (14.6). Throws when `secret` is empty, without
   * checking anything: never a check with an empty key, which a forger can sign with too, so a
   * provider with no secret set takes no webhook (14.9; QUESTIONS.md Q2). Throws on a bad signature,
   * and when the time the provider signed is more than INBOUND_WEBHOOKS.REPLAY_WINDOW_MS before or
   * after now (12 "5-minute replay window").
   */
  parseWebhook(req: Request, secret: string): Promise<BillingEvent[]>;
  /** A read-only API check (13.4). Throws a VendorError. */
  check(): Promise<void>;
}

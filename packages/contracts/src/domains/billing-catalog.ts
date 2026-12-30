// The billing catalog (docs/design/billing-design.md, sections 2 and 3): tiers, prices, credit packs
// and what each event costs in AI credits. It is one reviewed file, modules/billing/service's
// catalog.json, checked against the schema below and copied into the database, where a sold version
// never changes. JSON, so snake_case.

import { z } from 'zod';
import { CurrencySchema } from '../common.ts';

/** Credits are kept in whole thousandths ("milli"), so a call billed by the second adds up exactly. */
export const MILLI_PER_CREDIT = 1_000;

/**
 * What a tier can unlock. A person also needs the permission key `voice.plan.<feature>` from the kit
 * where a screen asks for it; Voice itself refuses by this list (`plan_required`). `one_time_codes` is
 * `POST /v1/code-messages`, whose texts and calls cost no credits: for DevResponse's own products and by
 * agreement, never in a tier that is bought.
 */
export const PLAN_FEATURES = [
  'texts',
  'email',
  'contacts',
  'webhooks',
  'outbound',
  'campaigns',
  'own_keys',
  'one_time_codes',
] as const;
export const PlanFeatureSchema = z.enum(PLAN_FEATURES);
export type PlanFeature = z.infer<typeof PlanFeatureSchema>;

/** The events that cost credits, each with its own rate. */
export const CREDIT_EVENTS = [
  'voice_in',
  'voice_out',
  'voice_own_keys',
  'transfer',
  'text_sent',
  'text_received',
  'ai_chat_reply',
  'ai_email_reply',
  'ai_text_reply',
] as const;
export const CreditEventSchema = z.enum(CREDIT_EVENTS);
export type CreditEvent = z.infer<typeof CreditEventSchema>;

/** `milli` thousandths of a credit for every `per` units: 10,000 per 60 seconds is 10 credits a minute. */
export const CreditRateSchema = z.strictObject({
  milli: z.number().int().nonnegative(),
  per: z.number().int().positive(),
});
export type CreditRate = z.infer<typeof CreditRateSchema>;

/** The limits a tier sets on what an organization keeps, beside its credits. */
export const PlanLimitsSchema = z.strictObject({
  agents: z.number().int().nonnegative(),
  knowledge_mb: z.number().int().nonnegative(),
  phone_numbers: z.number().int().nonnegative(),
  /** Messages posted on AlloPages in a month. AlloPages counts them; Voice only says how many. */
  directory_posts: z.number().int().nonnegative(),
});
export type PlanLimits = z.infer<typeof PlanLimitsSchema>;

export const BillingPeriodSchema = z.enum(['month', 'year']);
export type BillingPeriod = z.infer<typeof BillingPeriodSchema>;

const Key = z.string().regex(/^[a-z][a-z0-9-]*$/);
const Version = z.number().int().positive();

/** One version of a price. A changed amount is a new version; subscribers keep the one they bought. */
export const CatalogPlanPriceSchema = z.strictObject({
  key: Key,
  version: Version,
  period: BillingPeriodSchema,
  currency: CurrencySchema,
  amount_minor: z.number().int().positive(),
  on_sale: z.boolean(),
});
export type CatalogPlanPrice = z.infer<typeof CatalogPlanPriceSchema>;

/** One fixed version of a tier's terms. */
export const CatalogPlanVersionSchema = z.strictObject({
  version: Version,
  /** The version new organizations get. At most one version of a tier is on sale. */
  on_sale: z.boolean(),
  /** AI credits each month, in whole credits. Null on an agreed (Enterprise) tier: the account carries them. */
  credits: z.number().int().nonnegative().nullable(),
  features: z.array(PlanFeatureSchema),
  limits: PlanLimitsSchema.nullable(),
  call_limit_seconds: z.number().int().positive(),
  prices: z.array(CatalogPlanPriceSchema),
});
export type CatalogPlanVersion = z.infer<typeof CatalogPlanVersionSchema>;

export const BillingCatalogPlanSchema = z.strictObject({
  key: Key,
  name: z.string().min(1).max(60),
  /** Set by an operator for one organization; never bought on the page. */
  agreed: z.boolean(),
  versions: z.array(CatalogPlanVersionSchema).min(1),
});
export type BillingCatalogPlan = z.infer<typeof BillingCatalogPlanSchema>;

export const CatalogPackSchema = z.strictObject({
  key: Key,
  version: Version,
  credits: z.number().int().positive(),
  currency: CurrencySchema,
  amount_minor: z.number().int().positive(),
  on_sale: z.boolean(),
});
export type CatalogPack = z.infer<typeof CatalogPackSchema>;

export const CatalogRatesSchema = z.strictObject({
  version: Version,
  events: z.record(CreditEventSchema, CreditRateSchema),
});
export type CatalogRates = z.infer<typeof CatalogRatesSchema>;

/** The one-time trial. */
export const CatalogTrialSchema = z.strictObject({
  plan: Key,
  credits: z.number().int().positive(),
  days: z.number().int().positive(),
  /** How long the trial's phone number is kept once the trial has ended. */
  number_kept_days: z.number().int().nonnegative(),
});

function repeated(keys: string[]): string[] {
  return keys.filter((key, index) => keys.indexOf(key) !== index);
}

export const BillingCatalogSchema = z
  .strictObject({
    plans: z.array(BillingCatalogPlanSchema).min(1),
    packs: z.array(CatalogPackSchema),
    /** What one more phone number costs each month. */
    extra_numbers: z.array(CatalogPlanPriceSchema),
    /** Every version of the credit prices, oldest first; the last one applies. */
    rates: z.array(CatalogRatesSchema).min(1),
    trial: CatalogTrialSchema,
  })
  .superRefine((catalog, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
    for (const key of repeated(catalog.plans.map((plan) => plan.key))) issue(`the tier ${key} is listed twice`);
    const prices = [
      ...catalog.plans.flatMap((plan) => plan.versions.flatMap((version) => version.prices)),
      ...catalog.extra_numbers,
    ];
    for (const id of repeated([...prices, ...catalog.packs].map((item) => `${item.key}@${item.version}`))) {
      issue(`${id} is listed twice`);
    }
    for (const plan of catalog.plans) {
      for (const version of repeated(plan.versions.map((item) => String(item.version)))) {
        issue(`version ${version} of ${plan.key} is listed twice`);
      }
      const onSale = plan.versions.filter((version) => version.on_sale);
      if (onSale.length > 1) issue(`${plan.key} has more than one version on sale`);
      for (const version of plan.versions) {
        if (plan.agreed !== (version.credits === null) || plan.agreed !== (version.limits === null)) {
          issue(`${plan.key}@${version.version}: only an agreed tier leaves its credits and limits to the account`);
        }
        if (plan.agreed && version.prices.length > 0) issue(`${plan.key} is agreed, so it has no price`);
      }
    }
    const free = catalog.plans.find((plan) => plan.key === FREE_PLAN_KEY);
    const freeNow = free?.versions.find((version) => version.on_sale);
    if (free === undefined || freeNow === undefined) issue('a free tier is on sale');
    else if (freeNow.prices.length > 0) issue('the free tier has no price');
    if (!catalog.plans.some((plan) => plan.agreed && plan.versions.some((version) => version.on_sale))) {
      issue('an agreed tier is on sale, for the accounts an operator sets up');
    }
    const trial = catalog.plans.find((plan) => plan.key === catalog.trial.plan);
    if (trial === undefined || trial.agreed || !trial.versions.some((version) => version.on_sale)) {
      issue('the trial is of a tier on sale');
    }
    catalog.rates.forEach((rates, index) => {
      if (rates.version !== index + 1) issue('the credit prices are numbered from 1, oldest first');
      for (const event of CREDIT_EVENTS) {
        if (rates.events[event] === undefined) issue(`version ${rates.version} of the credit prices lacks ${event}`);
      }
    });
  });
export type BillingCatalog = z.infer<typeof BillingCatalogSchema>;

/** The tier an organization has when it has bought nothing. */
export const FREE_PLAN_KEY = 'free';

/** What `quantity` units cost at `rate`, in thousandths of a credit: rounded up once, for the whole use. */
export function creditPrice(rate: CreditRate, quantity: number): number {
  if (!Number.isSafeInteger(quantity) || quantity < 0) throw new TypeError('quantity is a whole number, 0 or more');
  return Number((BigInt(quantity) * BigInt(rate.milli) + BigInt(rate.per) - 1n) / BigInt(rate.per));
}

/** The most whole units `milli` thousandths of a credit pay for at `rate`; Infinity when the event is free. */
export function unitsFor(rate: CreditRate, milli: number): number {
  if (rate.milli === 0) return Number.POSITIVE_INFINITY;
  return Math.max(0, Number((BigInt(Math.max(0, milli)) * BigInt(rate.per)) / BigInt(rate.milli)));
}

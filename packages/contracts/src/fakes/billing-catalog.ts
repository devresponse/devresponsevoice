// A billing catalog for tests: the approved tiers and credit prices, without what no fake reads. The
// real one is modules/billing/service/catalog.json.

import {
  type BillingCatalog,
  BillingCatalogSchema,
  type CatalogPlanVersion,
  type CreditEvent,
  type CreditRate,
  FREE_PLAN_KEY,
  PLAN_FEATURES,
} from '../domains/billing-catalog.ts';

const month = (key: string, amount: number) => [
  { key, version: 1, period: 'month' as const, currency: 'CAD' as const, amount_minor: amount, on_sale: true },
];

export const FAKE_BILLING_CATALOG: BillingCatalog = BillingCatalogSchema.parse({
  plans: [
    {
      key: 'free',
      name: 'Free',
      agreed: false,
      versions: [
        {
          version: 1,
          on_sale: true,
          credits: 300,
          features: [],
          limits: { agents: 1, knowledge_mb: 5, phone_numbers: 0, directory_posts: 30 },
          call_limit_seconds: 1_800,
          prices: [],
        },
      ],
    },
    {
      key: 'starter',
      name: 'Starter',
      agreed: false,
      versions: [
        {
          version: 1,
          on_sale: true,
          credits: 2_000,
          features: ['texts', 'email', 'contacts', 'webhooks', 'outbound'],
          limits: { agents: 2, knowledge_mb: 25, phone_numbers: 1, directory_posts: 100 },
          call_limit_seconds: 1_800,
          prices: month('starter-month-cad', 3_700),
        },
      ],
    },
    {
      key: 'pro',
      name: 'Pro',
      agreed: false,
      versions: [
        {
          version: 1,
          on_sale: true,
          credits: 6_000,
          features: PLAN_FEATURES.filter((feature) => feature !== 'one_time_codes'),
          limits: { agents: 5, knowledge_mb: 50, phone_numbers: 1, directory_posts: 300 },
          call_limit_seconds: 1_800,
          prices: month('pro-month-cad', 8_700),
        },
      ],
    },
    {
      key: 'enterprise',
      name: 'Enterprise',
      agreed: true,
      versions: [
        {
          version: 1,
          on_sale: true,
          credits: null,
          features: [...PLAN_FEATURES],
          limits: null,
          call_limit_seconds: 1_800,
          prices: [],
        },
      ],
    },
  ],
  packs: [{ key: 'pack-500-cad', version: 1, credits: 500, currency: 'CAD', amount_minor: 1_200, on_sale: true }],
  extra_numbers: month('extra-number-month-cad', 300),
  rates: [
    {
      version: 1,
      events: {
        voice_in: { milli: 10_000, per: 60 },
        voice_out: { milli: 12_000, per: 60 },
        voice_own_keys: { milli: 1_500, per: 60 },
        transfer: { milli: 2_000, per: 1 },
        text_sent: { milli: 2_000, per: 1 },
        text_received: { milli: 1_000, per: 1 },
        ai_chat_reply: { milli: 1_000, per: 1 },
        ai_email_reply: { milli: 2_000, per: 1 },
        ai_text_reply: { milli: 1_000, per: 1 },
      },
    },
  ],
  trial: { plan: 'pro', credits: 500, days: 14, number_kept_days: 14 },
});

/** What an account an operator set up has. */
export function agreedTier(catalog: BillingCatalog): CatalogPlanVersion {
  const agreed = catalog.plans.find((plan) => plan.agreed);
  if (agreed === undefined) throw new TypeError('the catalog has no agreed tier');
  return planOnSale(catalog, agreed.key);
}

/** The version of a tier on sale. */
export function planOnSale(catalog: BillingCatalog, key: string = FREE_PLAN_KEY): CatalogPlanVersion {
  const version = catalog.plans.find((plan) => plan.key === key)?.versions.find((item) => item.on_sale);
  if (version === undefined) throw new TypeError(`the catalog sells no tier ${key}`);
  return version;
}

/** The credit price that applies: the newest version's. */
export function rateOf(catalog: BillingCatalog, event: CreditEvent): CreditRate {
  const rate = catalog.rates.at(-1)?.events[event];
  if (rate === undefined) throw new TypeError(`the catalog has no price for ${event}`);
  return rate;
}

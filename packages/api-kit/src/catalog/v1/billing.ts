// 14.6 "Billing API", the organization's side, as docs/design/billing-design.md changed it: one balance
// of AI credits, tiers, packs. Act-as reads billing but never changes it (contracts `ROUTE_SCOPES`,
// BL-2, 14.9). Credits are numbers with up to three decimals: Voice counts whole thousandths, because a
// call is billed by the second.

import {
  BILLING_TOP_UPS,
  BillingAccountStateSchema,
  BillingPeriodSchema,
  CreditEventSchema,
  CurrencySchema,
  PLAN_FEATURES,
  PlanFeatureSchema,
  PlanLimitsSchema,
  TRIAL_STATUSES,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, jsonResponse } from '../../route.ts';
import { Id, Money, Timestamp, text, UsageKindSchema } from '../shared.ts';

const count = z.number().int().nonnegative();

/** An amount of AI credits, 0 or more. */
export const Credits = z.number().nonnegative();

// Tiers, prices and packs ---------------------------------------------------------------------------

export const BillingPriceSchema = z
  .object({
    id: z.string().meta({ description: 'The price and its version, such as `pro-month-cad@1`.' }),
    period: BillingPeriodSchema,
    amount: Money,
  })
  .meta({ id: 'BillingPrice', description: 'What is paid every month or every year, before sales tax.' });

export const BillingPlanLimitsSchema = z
  .object({
    agents: PlanLimitsSchema.shape.agents,
    knowledge_mb: PlanLimitsSchema.shape.knowledge_mb,
    phone_numbers: PlanLimitsSchema.shape.phone_numbers.meta({ description: 'Phone numbers the price includes.' }),
    directory_posts: PlanLimitsSchema.shape.directory_posts.meta({
      description: 'Messages posted on AlloPages each month. AlloPages counts them.',
    }),
  })
  .meta({ id: 'BillingPlanLimits' });

export const BillingPlanSchema = z
  .object({
    key: z.string().meta({ description: 'Such as `free`, `starter`, `pro` or `enterprise`.' }),
    name: z.string(),
    version: z.number().int().positive(),
    agreed: z.boolean().meta({ description: 'Set up by DevResponse for one organization; not bought on the page.' }),
    current: z.boolean().meta({ description: 'The tier this organization has now.' }),
    credits: Credits.nullable().meta({ description: 'AI credits each month; null when they are agreed.' }),
    features: z.array(PlanFeatureSchema),
    limits: BillingPlanLimitsSchema.nullable().meta({ description: 'Null when they are agreed.' }),
    call_limit_seconds: z.number().int().positive().meta({ description: 'The longest one call may last.' }),
    prices: z.array(BillingPriceSchema).meta({ description: 'Empty for the free tier and an agreed one.' }),
  })
  .meta({ id: 'BillingPlan' });

export const BillingPackSchema = z
  .object({ id: z.string(), credits: Credits, amount: Money })
  .meta({ id: 'BillingPack', description: 'Credits bought once. They never end while the account is open.' });

export const CreditRateSchema = z
  .object({
    event: CreditEventSchema,
    credits: Credits,
    per: z.number().int().positive(),
    unit: z.enum(['second', 'transfer', 'segment', 'reply']),
  })
  .meta({ id: 'CreditRate', description: 'What one kind of use costs: `credits` for every `per` units.' });

export const BillingPlansSchema = z
  .object({
    currency: CurrencySchema,
    plans: z.array(BillingPlanSchema).meta({ description: 'The tiers on offer, the lowest first.' }),
    packs: z.array(BillingPackSchema),
    extra_number: BillingPriceSchema.nullable().meta({ description: 'What one more phone number costs.' }),
    rates: z.array(CreditRateSchema).meta({ description: 'What each kind of use costs now.' }),
    trial: z.object({
      plan_key: z.string(),
      credits: Credits,
      days: z.number().int().positive(),
    }),
    payments_open: z.boolean().meta({
      description: 'Whether anything can be bought here now. False on a server with no payment provider set up.',
    }),
  })
  .meta({ id: 'BillingPlans', description: "The tiers and packs on offer, with prices in the account's currency." });

// The account ---------------------------------------------------------------------------------------

export const PlanRefSchema = z
  .object({ key: z.string(), name: z.string(), version: z.number().int().positive() })
  .meta({ id: 'BillingPlanRef' });

export const TrialOfferSchema = z
  .object({
    status: z.enum(TRIAL_STATUSES).meta({
      description:
        "`waiting`: the business's claim isn't final yet. `available`: it may start. `running`: until `ends_at`. `used`: the business had its one trial. `unavailable`: the organization has a paid tier or an agreed one, or its business left it.",
    }),
    available_from: Timestamp.nullable().meta({ description: 'When a waiting trial may start.' }),
    ends_at: Timestamp.nullable().meta({ description: 'When the running trial ends.' }),
  })
  .meta({
    id: 'TrialOffer',
    description: 'The free trial, once per business. `/v1/billing/plans` says what it gives.',
  });

export const CreditKindSchema = z
  .enum(['trial', 'promo', 'plan', 'pack', 'gift'])
  .meta({ id: 'CreditKind', description: "Where credits came from: `plan` is the month's own." });

export const CreditBalanceSchema = z
  .object({
    available: Credits.meta({ description: 'What new use may take now: what is left, less what is held.' }),
    held: Credits.meta({ description: 'Set aside for calls, texts and replies that are still running.' }),
    left: Credits.meta({ description: 'Everything left, of every kind.' }),
    by_kind: z
      .array(z.object({ kind: CreditKindSchema, left: Credits }))
      .meta({ description: 'What is left of each kind, in the order it is used.' }),
  })
  .meta({ id: 'CreditBalance' });

/** What one month used, in pieces and in credits. */
export const MonthUsageSchema = z
  .object({
    credits: Credits.meta({ description: 'The credits the month used, of every kind.' }),
    uncharged_credits: Credits.meta({
      description: 'What uses cost past the last credit. Nobody pays it: a call is never cut off for it.',
    }),
    call_seconds: count,
    own_key_seconds: count.meta({ description: "Of all call seconds, those on the organization's own vendor keys." }),
    outbound_seconds: count.meta({ description: 'Of all call seconds, those of outbound calls.' }),
    transfers: count,
    texts_sent: count.meta({ description: 'Text segments sent.' }),
    texts_received: count.meta({ description: 'Text segments received.' }),
    ai_chat_replies: count,
    ai_email_replies: count,
    ai_text_replies: count,
    instant_answers: count.meta({ description: 'Chat answers given without AI. Free.' }),
    emails_sent: count.meta({ description: 'Mails people sent. Free.' }),
    emails_received: count.meta({ description: 'Free.' }),
  })
  .meta({ id: 'BillingMonthUsage' });

const discountFields = {
  name: z.string().meta({ description: 'What the receipt calls it.' }),
  percent_off: z.number().int().nullable(),
  amount_off: Money.nullable().meta({ description: 'Off each payment; null for a discount in percent.' }),
};

export const BillingSubscriptionSchema = z
  .object({
    price: BillingPriceSchema.meta({ description: 'What the plan is paid by.' }),
    plan: PlanRefSchema.meta({
      description: 'The tier it pays for, also while a late payment put the account on Free.',
    }),
    renews_at: Timestamp.nullable().meta({
      description: 'When the next payment is due; null when the plan was canceled and ends instead.',
    }),
    ends_at: Timestamp.nullable().meta({ description: 'When a canceled plan ends; null otherwise.' }),
    next_amount: Money.nullable().meta({
      description: 'What the next payment charges, before sales tax; null when there is none.',
    }),
    next: z
      .object({ price: BillingPriceSchema, plan: PlanRefSchema, starts_at: Timestamp })
      .nullable()
      .meta({ description: 'Another tier or period that starts with the next payment. It can be undone until then.' }),
    extra_numbers: z.number().int().meta({ description: 'Phone numbers bought beside the ones the tier includes.' }),
    next_extra_numbers: z.number().int().nullable().meta({
      description: 'How many there are from the next payment on; null while that stays the same.',
    }),
    discount: z
      .object({
        ...discountFields,
        payments_left: z.number().int().positive().nullable().meta({
          description: 'How many more payments it comes off; null for all of them.',
        }),
      })
      .nullable()
      .meta({
        description:
          "The promo code's discount, which `next_amount` has off already. It ends when a plan starts that the code doesn't go with.",
      }),
    late: z
      .object({
        since: Timestamp,
        pay_url: z.url().nullable().meta({
          description:
            "The provider's page to pay it on by hand; null where there is none: change the card, and it is tried again.",
        }),
        next_try_at: Timestamp.nullable().meta({
          description: 'When the card is tried again; null when the provider decides that, and after the last try.',
        }),
      })
      .nullable()
      .meta({ description: "The last payment didn't go through." }),
    new_card_by: Timestamp.nullable().meta({
      description:
        'The payment provider changes, and the card has to be entered again: the page of `POST /v1/billing/portal` takes it, and charges nothing. By then the plan renews, or did when a payment is late. Null when nobody is asked.',
    }),
  })
  .meta({ id: 'BillingSubscription' });

export const BillingAutoTopUpSchema = z
  .object({
    enabled: z.boolean(),
    pack: z.string().meta({ description: 'The `id` of the pack it buys.' }),
    pack_credits: Credits,
    pack_amount: Money.meta({ description: 'What each one costs, before sales tax.' }),
    below_credits: Credits.meta({ description: 'It buys when fewer credits than this are left.' }),
    month_max: Money.meta({ description: 'The most it charges in one month of the account, before sales tax.' }),
    month_spent: Money.meta({ description: 'What it charged this month.' }),
    stopped: z.enum(['card', 'pack', 'refund', 'plan']).nullable().meta({
      description:
        'Why it is off though nobody switched it off. `card`: refused three times in a row. `pack`: not sold any more. `refund`: credits were paid back, or the bank took a payment back. `plan`: the plan it was switched on with has ended.',
    }),
  })
  .meta({
    id: 'BillingAutoTopUp',
    description:
      'Automatic top-up: the card of the plan is charged for a pack when the credits run low. It rests while the plan is canceled or a payment is late or disputed.',
  });

export const BillingAccountSchema = z
  .object({
    state: BillingAccountStateSchema,
    suspended: z.boolean().meta({ description: 'The organization is suspended: nothing may use credits.' }),
    time_zone: z.string().meta({ description: "The organization's time zone (IANA), which its emails' dates use." }),
    plan: PlanRefSchema.meta({ description: 'The tier whose terms apply now.' }),
    currency: CurrencySchema,
    month_start: Timestamp,
    month_end: Timestamp.meta({ description: "When the month's unused credits end and the next month's come." }),
    month_credits: Credits.meta({ description: "What the month brought: the tier's credits, or the trial's." }),
    credits: CreditBalanceSchema,
    usage: MonthUsageSchema,
    features: z.array(PlanFeatureSchema),
    limits: BillingPlanLimitsSchema.nullable().meta({ description: 'Null on an agreed tier.' }),
    call_limit_seconds: z.number().int().positive().meta({ description: 'The longest one call may last.' }),
    trial_ends_at: Timestamp.nullable(),
    trial: TrialOfferSchema,
    held_until: Timestamp.nullable().meta({
      description:
        "The business's claim is final then. Until that time the organization sets everything up on Free: the trial, buying, phone numbers and outbound calls wait. Null when nothing waits.",
    }),
    grace_ends_at: Timestamp.nullable().meta({
      description: 'A payment failed: the tier is kept until then, and outbound calls pause at once.',
    }),
    paid_until: Timestamp.nullable().meta({ description: 'Canceled: the tier is kept until then.' }),
    free_until: Timestamp.nullable().meta({
      description:
        'Set while a promo code gives the tier at no charge, which ends then by itself. The state is `canceled`.',
    }),
    subscription: BillingSubscriptionSchema.nullable().meta({
      description: 'What the organization pays for its tier; null on Free, on a trial and on an agreed tier.',
    }),
    auto_top_up: BillingAutoTopUpSchema.nullable().meta({ description: 'Null until somebody has set it up.' }),
    tax_region: z.string().nullable().meta({
      description: 'Where the business said it is, for the sales tax: ISO 3166-2, such as `CA-ON`.',
    }),
    tax_region_needed: z.boolean().meta({
      description: 'Whether a checkout needs `region`: the payment provider adds no sales tax, and nobody has said it.',
    }),
  })
  .meta({ id: 'BillingAccount' });

export const CreditLotSchema = z
  .object({
    id: Id,
    kind: CreditKindSchema,
    granted: Credits,
    left: Credits,
    starts_at: Timestamp,
    ends_at: Timestamp.nullable().meta({ description: 'Null: never, while the account is open.' }),
    frozen: z.boolean().meta({ description: 'Their payment is disputed: kept, and not usable for now.' }),
    note: z.string().nullable(),
  })
  .meta({ id: 'CreditLot', description: 'Credits that came together, with one end.' });

export const BillingCreditsSchema = z
  .object({
    balance: CreditBalanceSchema,
    lots: z.array(CreditLotSchema).meta({
      description: 'The credits not used up or ended, in the order they are used: those that end first, first.',
    }),
  })
  .meta({ id: 'BillingCredits' });

export const EntitlementsSchema = z
  .object({
    plan: PlanRefSchema,
    state: BillingAccountStateSchema,
    suspended: z.boolean(),
    features: z.array(
      z.object({
        feature: PlanFeatureSchema,
        included: z.boolean(),
        plan: z
          .object({ key: z.string(), name: z.string() })
          .nullable()
          .meta({ description: 'The lowest tier on offer that has the feature.' }),
      }),
    ),
    limits: BillingPlanLimitsSchema.nullable().meta({ description: 'Null on an agreed tier: no limit.' }),
    call_limit_seconds: z.number().int().positive(),
    credits_left: z.boolean().meta({ description: 'Whether any AI credits are available now.' }),
  })
  .meta({
    id: 'Entitlements',
    description: `What the organization may use now. The features are ${PLAN_FEATURES.join(', ')}; the list may grow. A person needs their own permission besides.`,
  });

// Buying --------------------------------------------------------------------------------------------

const RegionSchema = z.string().regex(/^[A-Z]{2}-[A-Z0-9]{1,3}$/);

export const CheckoutSchema = z
  .object({
    item: text(100).meta({
      description: "What to buy: the `id` of a tier's price or of a pack, as `/v1/billing/plans` lists it.",
    }),
    promo_code: text(40).optional().meta({ description: 'A code that takes money off a plan.' }),
    return_url: z.url().optional().meta({
      description: 'Where the person comes back to. The billing screen when left out.',
    }),
    region: RegionSchema.optional().meta({
      description: 'Where the business is, such as `CA-ON`, when the account says `tax_region_needed`.',
    }),
  })
  .meta({ id: 'Checkout' });

export const OrderKindSchema = z.enum(['plan', 'upgrade', 'pack', 'top_up', 'extra_number', 'renewal', 'move']).meta({
  id: 'OrderKind',
  description:
    "`renewal`: one try to charge a plan's next period, where the payment provider renews nothing. `move`: a plan's card entered again at a new payment provider, for nothing.",
});

/** A page at the payment provider's. */
const PageFieldsSchema = z.record(z.string(), z.string()).nullable().meta({
  description:
    'Null: open `url` as a link. Otherwise the page only opens by posting these fields to `url` as a form, and works for some minutes.',
});

export const BillingOrderSchema = z
  .object({
    id: Id,
    kind: OrderKindSchema,
    item: z.string().meta({ description: 'What it buys, as in `Checkout`.' }),
    status: z.enum(['open', 'review', 'paid', 'failed', 'expired', 'canceled']).meta({
      description:
        "`open` until the provider confirms the payment: coming back from its page changes nothing by itself. `review`: the payment doesn't match the order, and DevResponse looks at it.",
    }),
    amount: Money.meta({ description: 'Before sales tax, after any promo code.' }),
    created_at: Timestamp,
    completed_at: Timestamp.nullable(),
  })
  .meta({ id: 'BillingOrder', description: 'One purchase, from the click to the payment.' });

export const CheckoutResultSchema = z
  .object({
    order: BillingOrderSchema,
    url: z.url().nullable().meta({
      description: "The provider's page where the person pays; null when nothing is left to pay there.",
    }),
    fields: PageFieldsSchema,
  })
  .meta({ id: 'CheckoutResult' });

// Promo codes ---------------------------------------------------------------------------------------

export const PromoKindSchema = z.enum(['discount', 'credits', 'trial', 'plan']).meta({
  id: 'PromoKind',
  description:
    '`discount`: money off a plan, at the checkout. `credits`: bonus credits. `trial`: a longer free trial. `plan`: a plan at no charge for some months.',
});

/** What a code gives; the fields that aren't of its kind are null. */
export const promoTermsFields = {
  kind: PromoKindSchema,
  ...discountFields,
  payments: z.number().int().positive().nullable().meta({
    description: 'A discount: off how many monthly payments, the first included; null for every payment.',
  }),
  plans: z.array(z.string()).nullable().meta({ description: 'A discount: the plans it goes with; null for all.' }),
  periods: z.array(BillingPeriodSchema).nullable().meta({ description: 'A discount: the periods; null for both.' }),
  credits: Credits.nullable(),
  days: z.number().int().positive().nullable().meta({
    description: 'How long bonus credits last, or how long the trial is.',
  }),
  plan: z.string().nullable().meta({ description: 'The `key` of the plan at no charge.' }),
  months: z.number().int().positive().nullable().meta({ description: 'For how long that plan is at no charge.' }),
};

export const PromoOfferSchema = z
  .object({
    ...promoTermsFields,
    ends_at: Timestamp.nullable().meta({ description: 'The last moment to use the code; null for no end.' }),
    first_payment: Money.nullable().meta({
      description: 'What the first payment of `item` is with the discount, before sales tax; null without one.',
    }),
  })
  .meta({ id: 'PromoOffer', description: 'What a promo code gives this organization.' });

const PromoCode = text(40).meta({ description: 'As it was typed: spaces, hyphens and small letters are fine.' });

export const PromoCheckSchema = z
  .object({
    code: PromoCode,
    item: text(100)
      .optional()
      .meta({ description: "What the person is about to buy: the `id` of a plan's price, for `first_payment`." }),
  })
  .meta({ id: 'PromoCheck' });

export const PromoRedeemSchema = z.object({ code: PromoCode }).meta({ id: 'PromoRedeem' });

export const PromoRedeemedSchema = z
  .object({ account: BillingAccountSchema, given: PromoOfferSchema })
  .meta({ id: 'PromoRedeemed' });

export const AutoTopUpPutSchema = z
  .object({
    enabled: z.boolean(),
    pack: text(100).optional().meta({ description: 'The `id` of a pack, as `/v1/billing/plans` lists it.' }),
    below_credits: z
      .number()
      .int()
      .min(BILLING_TOP_UPS.LEAST_BELOW_CREDITS)
      .optional()
      .meta({ description: 'Buy when fewer credits than this are left. At most what the pack holds.' }),
    month_max_minor: z
      .number()
      .int()
      .positive()
      .max(BILLING_TOP_UPS.MOST_MONTH_MINOR)
      .optional()
      .meta({ description: 'The most to charge in one month, in cents, before sales tax. At least one pack.' }),
  })
  .meta({ id: 'AutoTopUpPut', description: 'Switching it on needs all of them; switching it off only `enabled`.' });

export const ChangePlanSchema = z
  .object({ price: text(100).meta({ description: "The `id` of a tier's price, as `/v1/billing/plans` lists it." }) })
  .meta({ id: 'ChangePlan' });

export const ChangePlanResultSchema = z
  .object({
    account: BillingAccountSchema,
    order: BillingOrderSchema.nullable().meta({ description: 'What an upgrade charges now; null for a later change.' }),
    url: z.url().nullable().meta({ description: "Set when the card's bank asks the person to confirm the payment." }),
  })
  .meta({ id: 'ChangePlanResult' });

export const PlanChangePreviewSchema = z
  .object({
    price: BillingPriceSchema,
    plan: PlanRefSchema,
    when: z.enum(['now', 'renewal', 'stays']).meta({
      description:
        '`now`: a higher tier starts at once. `renewal`: it starts with the next payment. `stays`: the present price; choosing it undoes a change or a cancellation that waits.',
    }),
    starts_at: Timestamp.nullable().meta({ description: 'When a later change starts; null for the others.' }),
    amount: Money.meta({ description: 'What it charges now, before sales tax.' }),
  })
  .meta({ id: 'PlanChangePreview' });

const ExtraNumbers = z.number().int().min(0).max(1_000);

export const ExtraNumbersPutSchema = z
  .object({ quantity: ExtraNumbers.meta({ description: 'How many the plan has, beside the ones it includes.' }) })
  .meta({ id: 'ExtraNumbersPut' });

export const ExtraNumbersPreviewSchema = z
  .object({
    quantity: ExtraNumbers,
    when: z.enum(['now', 'renewal', 'stays']).meta({
      description:
        '`now`: more of them, at once. `renewal`: fewer, from the next payment. `stays`: as many as now; choosing it undoes a change that waits.',
    }),
    starts_at: Timestamp.nullable().meta({ description: 'When fewer start; null for the others.' }),
    amount: Money.meta({ description: 'What it charges now, before sales tax.' }),
    each: Money.meta({ description: 'What each one costs with every payment of the plan.' }),
  })
  .meta({ id: 'ExtraNumbersPreview' });

export const BillingCycleSchema = z
  .object({
    month_start: Timestamp,
    month_end: Timestamp,
    month_credits: Credits.meta({ description: 'What the month brought.' }),
    usage: MonthUsageSchema,
  })
  .meta({ id: 'BillingCycle' });

export const InvoiceSchema = z
  .object({
    id: Id,
    number: z.string().nullable().meta({ description: "The receipt's number; null until it has one." }),
    kind: z.union([OrderKindSchema, z.literal('renewal')]).meta({ description: 'What it is for.' }),
    description: z.string().meta({ description: 'Such as `Pro, each month`.' }),
    amount: Money.meta({ description: 'Before sales tax, after any promo code.' }),
    tax: Money,
    refunded: Money.meta({ description: 'What went back, with its tax.' }),
    status: z.enum(['open', 'paid', 'void']).meta({
      description: '`open`: not paid yet, also when a card was refused. `void`: given up; nothing is owed.',
    }),
    dispute: z.enum(['open', 'won', 'lost']).nullable().meta({
      description:
        '`open`: the cardholder disputes the payment at the bank, and its unused credits are frozen. `won`: it stays paid. `lost`: the bank took it back. Null when nobody did.',
    }),
    pay_url: z.url().nullable().meta({ description: "The provider's page to pay an open one by hand." }),
    url: z.url().nullable().meta({ description: "The provider's page for the receipt." }),
    issued_at: Timestamp,
    paid_at: Timestamp.nullable(),
  })
  .meta({ id: 'Invoice' });

/** Why a finished use cost nothing. */
export const FreeReasonSchema = z
  .enum(['own_account', 'rejected', 'unanswered', 'under_10_seconds', 'verification_code', 'broken_off', 'not_priced'])
  .meta({
    id: 'FreeReason',
    description:
      "Why it cost nothing: sent on the organization's own account, a refused call, nobody answered, a call under 10 seconds, a one-time code, an AI reply that broke off, or a kind of use that has no price.",
  });

export const LedgerLineSchema = z
  .object({
    id: Id,
    at: Timestamp,
    type: z.enum(['use', 'grant', 'end', 'refund', 'correction']).meta({
      description:
        '`use`: a call, text, reply or mail, or its correction. `grant`: credits that came. `end`: unused credits that ended. `refund`: credits whose payment went back. `correction`: a change an operator made.',
    }),
    credits: z.number().meta({ description: 'What the line changed: below 0 for credits used or gone.' }),
    use: z
      .object({
        kind: UsageKindSchema,
        quantity: z.number().int().meta({
          description: 'In the unit of its kind. Below 0 on a correction that counts fewer.',
        }),
        source: z.object({ module: z.string(), id: z.string() }).meta({
          description:
            'What it was: a call (`calls`), a text (`sms`), a chat message (`chat`), a mail (`email`) or work of another product (`billing`).',
        }),
        free: FreeReasonSchema.nullable(),
        note: z.string().nullable().meta({ description: "What another product's work was for; null otherwise." }),
        uncharged_credits: z.number().meta({ description: 'What it cost past the last credit. Nobody pays it.' }),
      })
      .nullable()
      .meta({ description: 'Set on a `use`.' }),
    lot: z
      .object({ id: Id, kind: CreditKindSchema, note: z.string().nullable() })
      .nullable()
      .meta({ description: 'The credits that came or went; null on a `use`, which may take from several.' }),
  })
  .meta({ id: 'LedgerLine' });

export const listBillingPlans = defineRoute(
  { group: 'billing.plans' },
  {
    method: 'get',
    path: '/v1/billing/plans',
    operationId: 'listBillingPlans',
    tags: ['Billing'],
    summary: "The tiers and packs on offer, in the account's currency, and what each use costs",
    responses: { 200: jsonResponse(BillingPlansSchema, 'The tiers.') },
  },
);

export const getBillingAccount = defineRoute(
  { group: 'billing.account' },
  {
    method: 'get',
    path: '/v1/billing/account',
    operationId: 'getBillingAccount',
    tags: ['Billing'],
    summary: "The tier, the AI credits left, and this month's use",
    responses: { 200: jsonResponse(BillingAccountSchema, 'The billing account.') },
  },
);

export const getBillingCredits = defineRoute(
  { group: 'billing.account' },
  {
    method: 'get',
    path: '/v1/billing/credits',
    operationId: 'getBillingCredits',
    tags: ['Billing'],
    summary: 'The AI credits left, by where they came from and when they end',
    responses: { 200: jsonResponse(BillingCreditsSchema, 'The credits.') },
  },
);

export const getEntitlements = defineRoute(
  { group: 'billing.entitlements' },
  {
    method: 'get',
    path: '/v1/billing/entitlements',
    operationId: 'getEntitlements',
    tags: ['Billing'],
    summary: 'What the organization may use now, and the tier each locked feature needs',
    responses: { 200: jsonResponse(EntitlementsSchema, 'The features and limits.') },
  },
);

export const checkout = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'post',
    path: '/v1/billing/checkout',
    operationId: 'checkout',
    tags: ['Billing'],
    summary: "Buy a tier or a pack of credits: answers the provider's page to pay on",
    request: { body: { content: { 'application/json': { schema: CheckoutSchema } }, required: true } },
    responses: { 200: jsonResponse(CheckoutResultSchema, 'The order, and where to pay.') },
  },
);

export const getBillingOrder = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'get',
    path: '/v1/billing/orders/{id}',
    operationId: 'getBillingOrder',
    tags: ['Billing'],
    summary: 'What became of a purchase: the page a person comes back to asks this',
    request: { params: z.object({ id: Id }) },
    responses: { 200: jsonResponse(BillingOrderSchema, 'The order.') },
  },
);

const PROMO_LIMITS =
  'A wrong, ended or used-up code answers `invalid_input`, always the same. 10 codes an hour can be tried for an organization, and 20 by one person.';

export const checkPromoCode = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'post',
    path: '/v1/billing/promo-codes/check',
    operationId: 'checkPromoCode',
    tags: ['Billing'],
    summary: 'What a promo code gives, without using it',
    description: PROMO_LIMITS,
    request: { body: { content: { 'application/json': { schema: PromoCheckSchema } }, required: true } },
    responses: { 200: jsonResponse(PromoOfferSchema, 'What it gives.') },
  },
);

export const redeemPromoCode = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'post',
    path: '/v1/billing/promo-codes/redeem',
    operationId: 'redeemPromoCode',
    tags: ['Billing'],
    summary: 'Use a promo code for bonus credits, a longer trial or a plan at no charge',
    description: `A discount goes in the checkout's \`promo_code\` instead. ${PROMO_LIMITS}`,
    request: { body: { content: { 'application/json': { schema: PromoRedeemSchema } }, required: true } },
    responses: { 200: jsonResponse(PromoRedeemedSchema, 'The account, with what the code gave.') },
  },
);

export const putAutoTopUp = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'put',
    path: '/v1/billing/auto-top-up',
    operationId: 'putAutoTopUp',
    tags: ['Billing'],
    summary: 'Buy packs of credits automatically when few are left, or stop that',
    description:
      "Off until somebody who may buy for the organization switches it on: that is their agreement to charge the plan's card without them. It needs a paid plan.",
    request: { body: { content: { 'application/json': { schema: AutoTopUpPutSchema } }, required: true } },
    responses: { 200: jsonResponse(BillingAccountSchema, 'The account, with how it works now.') },
  },
);

export const previewPlanChange = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'get',
    path: '/v1/billing/change-plan',
    operationId: 'previewPlanChange',
    tags: ['Billing'],
    summary: 'What moving to another tier would do and charge, without doing it',
    request: { query: ChangePlanSchema },
    responses: { 200: jsonResponse(PlanChangePreviewSchema, 'The change.') },
  },
);

export const previewExtraNumbers = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'get',
    path: '/v1/billing/extra-numbers',
    operationId: 'previewExtraNumbers',
    tags: ['Billing'],
    summary: 'What having this many extra phone numbers would do and charge, without doing it',
    request: { query: z.object({ quantity: z.coerce.number().pipe(ExtraNumbers) }) },
    responses: { 200: jsonResponse(ExtraNumbersPreviewSchema, 'The change.') },
  },
);

export const putExtraNumbers = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'put',
    path: '/v1/billing/extra-numbers',
    operationId: 'putExtraNumbers',
    tags: ['Billing'],
    summary: 'Set how many extra phone numbers the plan has: more at once, fewer from the next payment',
    description:
      "The added ones are charged to the plan's card now. Then there is room for them: `POST /v1/numbers` takes the number itself.",
    request: {
      body: {
        content: { 'application/json': { schema: ExtraNumbersPutSchema } },
        required: true,
      },
    },
    responses: { 200: jsonResponse(ChangePlanResultSchema, 'The account, and what is charged now.') },
  },
);

export const startTrial = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'post',
    path: '/v1/billing/trial',
    operationId: 'startTrial',
    tags: ['Billing'],
    summary: 'Start the free trial: no card, once per business',
    description:
      "Refused with `conflict` while the business's claim isn't final, when the business had its trial, and on a paid or agreed tier: `trial.status` of the account says which.",
    responses: { 200: jsonResponse(BillingAccountSchema, 'The account, on its trial.') },
  },
);

export const changePlan = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'post',
    path: '/v1/billing/change-plan',
    operationId: 'changePlan',
    tags: ['Billing'],
    summary: 'Move to another tier: a higher one at once, a lower one when the paid period ends',
    request: {
      body: {
        content: { 'application/json': { schema: ChangePlanSchema } },
        required: true,
      },
    },
    responses: { 200: jsonResponse(ChangePlanResultSchema, 'The account, and what is charged now.') },
  },
);

export const cancelPlan = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'post',
    path: '/v1/billing/cancel',
    operationId: 'cancelPlan',
    tags: ['Billing'],
    summary: 'Cancel the tier at the end of the paid period',
    responses: { 200: jsonResponse(BillingAccountSchema, 'The account.') },
  },
);

export const BillingPortalSchema = z.object({ url: z.url(), fields: PageFieldsSchema }).meta({ id: 'BillingPortal' });

export const BillingPortalOpenSchema = z.object({ region: RegionSchema.optional() }).meta({ id: 'BillingPortalOpen' });

export const openBillingPortal = defineRoute(
  { group: 'billing.portal' },
  {
    method: 'post',
    path: '/v1/billing/portal',
    operationId: 'openBillingPortal',
    tags: ['Billing'],
    summary: "The provider's page for the card and its receipts",
    request: {
      body: { content: { 'application/json': { schema: BillingPortalOpenSchema } }, required: false },
    },
    responses: { 200: jsonResponse(BillingPortalSchema, "The portal's address.") },
  },
);

export const listBillingCycles = defineRoute(
  { group: 'billing.history' },
  {
    method: 'get',
    path: '/v1/billing/cycles',
    operationId: 'listBillingCycles',
    tags: ['Billing'],
    summary: 'Credits and use per billing month, newest first',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(BillingCycleSchema, 'BillingCycle'), 'A page of months.') },
  },
);

export const listInvoices = defineRoute(
  { group: 'billing.history' },
  {
    method: 'get',
    path: '/v1/billing/invoices',
    operationId: 'listInvoices',
    tags: ['Billing'],
    summary: 'Invoices, newest first',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(InvoiceSchema, 'Invoice'), 'A page of invoices.') },
  },
);

export const listLedger = defineRoute(
  { group: 'billing.history' },
  {
    method: 'get',
    path: '/v1/billing/ledger',
    operationId: 'listLedger',
    tags: ['Billing'],
    summary: 'The history of the credits, newest first: every use, and the credits that came and went',
    request: {
      query: PageQuerySchema.extend({
        month_start: Timestamp.optional().meta({
          description: "One month, by the `month_start` its account or cycle shows; every month's when left out.",
        }),
        type: z.enum(['use', 'credits']).optional().meta({
          description: 'Only the uses, or only the credits that came and went.',
        }),
      }),
    },
    responses: { 200: jsonResponse(pageSchema(LedgerLineSchema, 'LedgerLine'), 'A page of lines.') },
  },
);

export const BILLING_ROUTES = [
  listBillingPlans,
  getBillingAccount,
  getBillingCredits,
  getEntitlements,
  checkout,
  getBillingOrder,
  startTrial,
  checkPromoCode,
  redeemPromoCode,
  putAutoTopUp,
  previewPlanChange,
  changePlan,
  previewExtraNumbers,
  putExtraNumbers,
  cancelPlan,
  openBillingPortal,
  listBillingCycles,
  listInvoices,
  listLedger,
] as const;

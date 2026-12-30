// Promo codes, the operator's side (docs/design/billing-design.md, section 4): campaigns, their codes and
// who used them. Every write needs `voice.ops.manage` and `voice.billing.manage` (contracts `ROUTE_SCOPES`).

import {
  BILLING_CREDITS,
  BILLING_PROMOS,
  BillingPeriodSchema,
  NonNegativeMoneyJsonSchema,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, emptyResponse, jsonResponse } from '../../route.ts';
import { Id, IdParams, Timestamp, text } from '../shared.ts';
import { PromoKindSchema, promoTermsFields } from '../v1/billing.ts';

const tags = ['Operator billing'];
const group = 'ops.billing.promos' as const;
const Count = z.number().int().positive();
const MaxUses = Count.max(1_000_000);

const PromoUsesSchema = z
  .object({
    used: z.number().int().nonnegative(),
    held: z.number().int().nonnegative().meta({ description: 'For checkouts that are open now. They count too.' }),
  })
  .meta({ id: 'PromoUses' });

export const PromoCampaignSchema = z
  .object({
    id: Id,
    ...promoTermsFields,
    new_subscribers_only: z.boolean(),
    max_uses: Count.nullable().meta({ description: 'Of all its codes together; null for no limit.' }),
    uses_per_org: Count,
    uses: PromoUsesSchema,
    codes: z.number().int().nonnegative().meta({ description: 'How many codes it has.' }),
    starts_at: Timestamp,
    ends_at: Timestamp.nullable(),
    stopped_at: Timestamp.nullable().meta({ description: 'Set while its codes are switched off.' }),
    created_by: Id,
    created_at: Timestamp,
  })
  .meta({ id: 'PromoCampaign' });

export const PromoCampaignPostSchema = z
  .object({
    name: text(40).meta({ description: 'What customers see, on the page to pay and on the receipt.' }),
    kind: PromoKindSchema,
    percent_off: z.number().int().min(1).max(100).optional(),
    amount_off: NonNegativeMoneyJsonSchema.optional().meta({ description: 'Off each payment.' }),
    payments: Count.max(36).optional().meta({
      description:
        'A discount: off so many monthly payments. Left out: off every payment. Yearly plans take only those.',
    }),
    plans: z
      .array(text(40))
      .min(1)
      .optional()
      .meta({ description: 'A discount: the `key` of each plan it goes with.' }),
    periods: z.array(BillingPeriodSchema).min(1).max(2).optional(),
    credits: Count.max(BILLING_CREDITS.GIFT_ALONE_CREDITS).optional(),
    days: Count.max(730)
      .optional()
      .meta({
        description: `How long bonus credits last, or the trial's length: ${BILLING_PROMOS.MOST_TRIAL_DAYS} at most.`,
      }),
    plan: text(40).optional().meta({ description: 'The `key` of the plan at no charge.' }),
    months: Count.max(BILLING_PROMOS.MOST_FREE_MONTHS).optional(),
    new_subscribers_only: z.boolean().default(false).meta({
      description: 'Only for organizations that never had a paid plan.',
    }),
    max_uses: MaxUses.optional(),
    uses_per_org: Count.max(100).default(1),
    starts_at: Timestamp.optional().meta({ description: 'Now, when left out.' }),
    ends_at: Timestamp.optional().meta({ description: 'Never, when left out.' }),
  })
  .meta({
    id: 'PromoCampaignPost',
    description:
      '`discount` takes `percent_off` or `amount_off`, and may take `payments`, `plans` and `periods`. `credits` takes `credits` and `days`, `trial` takes `days`, `plan` takes `plan` and `months`.',
  });

export const PromoCampaignPatchSchema = z
  .object({
    ends_at: Timestamp.nullable().optional(),
    max_uses: MaxUses.nullable().optional(),
    stopped: z.boolean().optional().meta({ description: 'Switches its codes off, or on again.' }),
  })
  .meta({
    id: 'PromoCampaignPatch',
    description: 'What a campaign gives never changes. Who has it keeps it, whatever is changed here.',
  });

export const PromoCodeSchema = z
  .object({
    id: Id,
    code: z.string(),
    org_id: Id.nullable().meta({ description: 'The one organization it works for; null for any.' }),
    max_uses: Count.nullable(),
    uses: PromoUsesSchema,
    disabled_at: Timestamp.nullable(),
    created_by: Id,
    created_at: Timestamp,
  })
  .meta({ id: 'PromoCode' });

export const PromoCodesPostSchema = z
  .object({
    code: text(40).optional().meta({ description: '6 to 32 letters and digits. Left out: new ones nobody can guess.' }),
    count: Count.max(BILLING_PROMOS.CODES_PER_REQUEST).default(1).meta({ description: 'How many new ones.' }),
    org_id: Id.optional().meta({ description: 'The one organization they work for.' }),
    max_uses: MaxUses.optional().meta({ description: "Of each code, besides the campaign's own limit." }),
  })
  .meta({ id: 'PromoCodesPost' });

export const PromoRedemptionSchema = z
  .object({
    id: Id,
    org_id: Id,
    org_name: z.string(),
    code: z.string(),
    status: z.enum(['held', 'used']).meta({ description: '`held`: for a checkout that is open.' }),
    order_id: Id.nullable(),
    redeemed_by: Id,
    used_at: Timestamp.nullable(),
    created_at: Timestamp,
  })
  .meta({ id: 'PromoRedemption' });

export const listPromoCampaigns = defineRoute(
  { group },
  {
    method: 'get',
    path: '/v1/ops/billing/promo-campaigns',
    operationId: 'listPromoCampaigns',
    tags,
    summary: 'Promo campaigns with how often their codes were used, newest first',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(PromoCampaignSchema, 'PromoCampaign'), 'A page of campaigns.') },
  },
);

export const createPromoCampaign = defineRoute(
  { group },
  {
    method: 'post',
    path: '/v1/ops/billing/promo-campaigns',
    operationId: 'createPromoCampaign',
    tags,
    summary: 'Start a promo campaign. Nobody can use it before it has a code',
    request: { body: { content: { 'application/json': { schema: PromoCampaignPostSchema } }, required: true } },
    responses: { 201: jsonResponse(PromoCampaignSchema, 'The campaign.') },
  },
);

export const patchPromoCampaign = defineRoute(
  { group },
  {
    method: 'patch',
    path: '/v1/ops/billing/promo-campaigns/{id}',
    operationId: 'patchPromoCampaign',
    tags,
    summary: 'Stop a campaign, start it again, or change its end or its number of uses',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: PromoCampaignPatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(PromoCampaignSchema, 'The campaign.') },
  },
);

export const listPromoCodes = defineRoute(
  { group },
  {
    method: 'get',
    path: '/v1/ops/billing/promo-campaigns/{id}/codes',
    operationId: 'listPromoCodes',
    tags,
    summary: "A campaign's codes, newest first",
    request: { params: IdParams, query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(PromoCodeSchema, 'PromoCode'), 'A page of codes.') },
  },
);

export const createPromoCodes = defineRoute(
  { group },
  {
    method: 'post',
    path: '/v1/ops/billing/promo-campaigns/{id}/codes',
    operationId: 'createPromoCodes',
    tags,
    summary: 'Add a code of your own to a campaign, or new ones nobody can guess',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: PromoCodesPostSchema } }, required: true },
    },
    responses: {
      201: jsonResponse(z.object({ items: z.array(PromoCodeSchema) }).meta({ id: 'PromoCodes' }), 'The new codes.'),
    },
  },
);

export const disablePromoCode = defineRoute(
  { group },
  {
    method: 'delete',
    path: '/v1/ops/billing/promo-campaigns/{id}/codes/{code}',
    operationId: 'disablePromoCode',
    tags,
    summary: 'Switch one code off for good. What it gave stays',
    request: { params: IdParams.extend({ code: Id.meta({ param: { name: 'code', in: 'path' } }) }) },
    responses: { 204: emptyResponse('Switched off.') },
  },
);

export const listPromoRedemptions = defineRoute(
  { group },
  {
    method: 'get',
    path: '/v1/ops/billing/promo-campaigns/{id}/redemptions',
    operationId: 'listPromoRedemptions',
    tags,
    summary: "Who used a campaign's codes, newest first",
    request: { params: IdParams, query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(PromoRedemptionSchema, 'PromoRedemption'), 'A page of uses.') },
  },
);

export const OPS_PROMO_ROUTES = [
  listPromoCampaigns,
  createPromoCampaign,
  patchPromoCampaign,
  listPromoCodes,
  createPromoCodes,
  disablePromoCode,
  listPromoRedemptions,
];

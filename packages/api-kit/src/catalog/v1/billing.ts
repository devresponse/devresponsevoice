// 14.6 "Billing API", the organization's side. The catalog's plans are the contracts'
// (`CatalogPlanSchema`), with each plan's `call_limit_seconds` (14.3 "Call limit"; contracts Q196).
// Act-as reads billing but never changes it (contracts `ROUTE_SCOPES`, BL-2, 14.9).

import {
  BillingAccountStateSchema,
  CatalogPlanSchema,
  CurrencySchema,
  NonNegativeMoneyJsonSchema,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, jsonResponse } from '../../route.ts';
import { Id, Money, Timestamp, text } from '../shared.ts';

export const BillingPlanSchema = CatalogPlanSchema.meta({ id: 'BillingPlan' });

export const BillingPlansSchema = z
  .object({ currency: CurrencySchema, plans: z.array(BillingPlanSchema) })
  .meta({ id: 'BillingPlans', description: "The plans on offer, with prices in the account's currency only." });

export const BillingAccountSchema = z
  .object({
    plan_key: z.string().nullable().meta({ description: 'Null on Free limits with no plan.' }),
    price_key: z.string().nullable(),
    price_version: z.number().int().positive().nullable(),
    state: BillingAccountStateSchema,
    currency: CurrencySchema,
    cycle_start: Timestamp,
    cycle_end: Timestamp,
    usage: z.object({
      included_seconds: z.number().int().nonnegative(),
      used_seconds: z.number().int().nonnegative(),
      outbound_seconds: z.number().int().nonnegative(),
      overage_amount: Money,
    }),
    cap: NonNegativeMoneyJsonSchema.nullable().meta({
      description: 'The most overage a cycle may cost; null for no cap.',
    }),
    call_limit_seconds: z.number().int().positive().meta({ description: 'The longest one call may last (14.3).' }),
    grace_ends_at: Timestamp.nullable(),
    paid_until: Timestamp.nullable(),
  })
  .meta({ id: 'BillingAccount' });

export const CheckoutSchema = z
  .object({
    price_key: text(100),
    discount_code: text(100).optional(),
    return_url: z.url().optional().meta({ description: "Where the provider's page sends the person back to." }),
  })
  .meta({ id: 'Checkout' });

export const CheckoutResultSchema = z
  .discriminatedUnion('result', [
    z.object({ result: z.literal('redirect'), url: z.url().meta({ description: "The provider's checkout page." }) }),
    z.object({ result: z.literal('changed'), account: BillingAccountSchema }),
  ])
  .meta({ id: 'CheckoutResult' });

export const BillingCycleSchema = z
  .object({
    cycle_start: Timestamp,
    cycle_end: Timestamp,
    included_seconds: z.number().int().nonnegative(),
    used_seconds: z.number().int().nonnegative(),
    outbound_seconds: z.number().int().nonnegative(),
    own_key_seconds: z.number().int().nonnegative(),
    text_segments: z.number().int().nonnegative(),
    transfers: z.number().int().nonnegative(),
    overage_amount: Money,
  })
  .meta({ id: 'BillingCycle' });

export const InvoiceSchema = z
  .object({
    id: Id,
    amount: Money,
    tax: Money,
    status: z.enum(['draft', 'open', 'paid', 'void', 'uncollectible']),
    url: z.url().nullable().meta({ description: "The provider's page for the invoice." }),
    issued_at: Timestamp,
  })
  .meta({ id: 'Invoice' });

export const LedgerLineSchema = z
  .object({
    id: Id,
    kind: z.enum(['overage_minutes', 'own_key_minutes', 'text_segments', 'transfers', 'extra_numbers']),
    quantity: z.number().int().nonnegative(),
    unit_price: Money,
    amount: Money,
    call_id: Id.nullable().meta({ description: 'The call the line comes from (BL-9).' }),
    at: Timestamp,
  })
  .meta({ id: 'LedgerLine' });

export const listBillingPlans = defineRoute(
  { group: 'billing.plans' },
  {
    method: 'get',
    path: '/v1/billing/plans',
    operationId: 'listBillingPlans',
    tags: ['Billing'],
    summary: "The plans on offer, in the account's currency",
    responses: { 200: jsonResponse(BillingPlansSchema, 'The plans.') },
  },
);

export const getBillingAccount = defineRoute(
  { group: 'billing.account' },
  {
    method: 'get',
    path: '/v1/billing/account',
    operationId: 'getBillingAccount',
    tags: ['Billing'],
    summary: 'Plan, state, cycle, usage, cap and currency',
    responses: { 200: jsonResponse(BillingAccountSchema, 'The billing account.') },
  },
);

export const checkout = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'post',
    path: '/v1/billing/checkout',
    operationId: 'checkout',
    tags: ['Billing'],
    summary: "Buy a plan: the provider's page, or the change made at once",
    request: { body: { content: { 'application/json': { schema: CheckoutSchema } }, required: true } },
    responses: { 200: jsonResponse(CheckoutResultSchema, 'Where to go next.') },
  },
);

export const changePlan = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'post',
    path: '/v1/billing/change-plan',
    operationId: 'changePlan',
    tags: ['Billing'],
    summary: 'Move to another plan',
    request: {
      body: {
        content: { 'application/json': { schema: z.object({ price_key: text(100) }).meta({ id: 'ChangePlan' }) } },
        required: true,
      },
    },
    responses: { 200: jsonResponse(CheckoutResultSchema, "The account, or the provider's page.") },
  },
);

export const cancelPlan = defineRoute(
  { group: 'billing.checkout' },
  {
    method: 'post',
    path: '/v1/billing/cancel',
    operationId: 'cancelPlan',
    tags: ['Billing'],
    summary: 'Cancel the plan at the end of the paid period',
    responses: { 200: jsonResponse(BillingAccountSchema, 'The account.') },
  },
);

export const putBillingCap = defineRoute(
  { group: 'billing.cap' },
  {
    method: 'put',
    path: '/v1/billing/cap',
    operationId: 'putBillingCap',
    tags: ['Billing'],
    summary: 'Set or remove the overage cap',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({ cap: NonNegativeMoneyJsonSchema.nullable() }).meta({ id: 'BillingCapPut' }),
          },
        },
        required: true,
      },
    },
    responses: { 200: jsonResponse(BillingAccountSchema, 'The account.') },
  },
);

export const openBillingPortal = defineRoute(
  { group: 'billing.portal' },
  {
    method: 'post',
    path: '/v1/billing/portal',
    operationId: 'openBillingPortal',
    tags: ['Billing'],
    summary: "The provider's portal for cards and invoices",
    responses: { 200: jsonResponse(z.object({ url: z.url() }).meta({ id: 'BillingPortal' }), "The portal's address.") },
  },
);

export const listBillingCycles = defineRoute(
  { group: 'billing.history' },
  {
    method: 'get',
    path: '/v1/billing/cycles',
    operationId: 'listBillingCycles',
    tags: ['Billing'],
    summary: 'Usage per cycle, newest first',
    request: { query: PageQuerySchema },
    responses: { 200: jsonResponse(pageSchema(BillingCycleSchema, 'BillingCycle'), 'A page of cycles.') },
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
    summary: "A cycle's ledger lines, back to the calls",
    request: {
      query: PageQuerySchema.extend({
        cycle: z.iso.date().optional().meta({ description: "The cycle's first day; the current cycle when left out." }),
      }),
    },
    responses: { 200: jsonResponse(pageSchema(LedgerLineSchema, 'LedgerLine'), 'A page of lines.') },
  },
);

export const BILLING_ROUTES = [
  listBillingPlans,
  getBillingAccount,
  checkout,
  changePlan,
  cancelPlan,
  putBillingCap,
  openBillingPortal,
  listBillingCycles,
  listInvoices,
  listLedger,
] as const;

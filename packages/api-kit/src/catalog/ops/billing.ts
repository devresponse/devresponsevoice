// 14.6 "Billing API", the operator's side: the catalog, accounts with managed allowances and their
// call limit (14.3 "Call limit"; contracts Q196), gifts of credits, margins and the provider. Every write here
// needs `voice.ops.manage` and `voice.billing.manage` (contracts `ROUTE_SCOPES`, 14.9).

import {
  AdapterLevelSchema,
  BILLING_CREDITS,
  BillingAccountStateSchema,
  BillingCatalogSchema,
  BillingProviderIdSchema,
  CurrencySchema,
  NonNegativeMoneyJsonSchema,
  PLAN_CALL_LIMIT_SECONDS,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, emptyResponse, jsonResponse } from '../../route.ts';
import { Id, IdParams, Money, Timestamp, text } from '../shared.ts';
import { BillingOrderSchema, CreditBalanceSchema, Credits, InvoiceSchema } from '../v1/billing.ts';
import { ManagedAllowancesSchema } from './platform.ts';

const tags = ['Operator billing'];

export const BillingRunSchema = z
  .object({
    id: Id,
    kind: z.enum(['plan', 'apply', 'verify']),
    file_hash: z.string(),
    status: z.enum(['running', 'done', 'failed']),
    result: z
      .record(z.string(), z.unknown())
      .nullable()
      .meta({ description: 'What the run found or changed, per provider.' }),
    started_at: Timestamp,
    ended_at: Timestamp.nullable(),
  })
  .meta({ id: 'BillingRun' });

export const OpsCatalogSchema = z
  .object({
    catalog: BillingCatalogSchema.meta({ id: 'Catalog', description: "This release's catalog file." }),
    file_hash: z.string(),
    last_run: BillingRunSchema.nullable(),
  })
  .meta({ id: 'OpsCatalog' });

export const getOpsCatalog = defineRoute(
  { group: 'ops.billing.catalog' },
  {
    method: 'get',
    path: '/v1/ops/billing/catalog',
    operationId: 'getOpsCatalog',
    tags,
    summary: 'The catalog and its last run',
    responses: { 200: jsonResponse(OpsCatalogSchema, 'The catalog.') },
  },
);

function catalogRun(kind: 'plan' | 'apply' | 'verify', summary: string) {
  return defineRoute(
    { group: 'ops.billing.catalog' },
    {
      method: 'post',
      path: `/v1/ops/billing/catalog/${kind}`,
      operationId: `${kind}Catalog`,
      tags,
      summary,
      responses: { 202: jsonResponse(BillingRunSchema, 'The run.') },
    },
  );
}

export const planCatalog = catalogRun('plan', 'Show what applying the catalog file would change at the provider');
export const applyCatalog = catalogRun('apply', 'Apply the catalog file at the provider');
export const verifyCatalog = catalogRun('verify', 'Compare the provider with the catalog');

const seconds = z.number().int().nonnegative();
const FROM_BEFORE = 'From before AI credits.';

export const OpsBillingAccountSchema = z
  .object({
    org_id: Id,
    org_name: z.string(),
    time_zone: z.string().meta({ description: "The organization's time zone (IANA), which its emails' dates use." }),
    state: BillingAccountStateSchema,
    suspended: z.boolean(),
    has_subscription: z.boolean().meta({
      description:
        'It has a paid plan that an operator can end. An organization on Free can have one too, while its last payment is late; it goes on a managed plan only without one.',
    }),
    plan_key: z.string().nullable().meta({ description: 'The tier whose terms apply now.' }),
    plan_name: z.string(),
    plan_version: z.number().int().positive(),
    price_key: z.string().nullable(),
    price_version: z.number().int().positive().nullable(),
    currency: CurrencySchema,
    cycle_start: Timestamp,
    cycle_end: Timestamp,
    month_credits: Credits.meta({ description: 'What the month brought.' }),
    used_credits: Credits.meta({ description: 'What the month used.' }),
    uncharged_credits: Credits.meta({ description: 'What uses cost past the last credit this month.' }),
    credits: CreditBalanceSchema,
    usage: z
      .object({
        included_seconds: seconds.meta({ description: "The month's credits, as the inbound seconds they pay for." }),
        used_seconds: seconds,
        outbound_seconds: seconds,
        overage_amount: Money.meta({ description: `${FROM_BEFORE} Always 0.` }),
      })
      .meta({ description: FROM_BEFORE }),
    cap: NonNegativeMoneyJsonSchema.nullable().meta({ description: `${FROM_BEFORE} Always null.` }),
    call_limit_seconds: z.number().int().positive().meta({ description: 'The longest one call may last (14.3).' }),
    trial_ends_at: Timestamp.nullable(),
    grace_ends_at: Timestamp.nullable(),
    paid_until: Timestamp.nullable(),
    allowances: ManagedAllowancesSchema.nullable().meta({ description: 'Set on a managed account; null otherwise.' }),
  })
  .meta({ id: 'OpsBillingAccount' });

export const ManagedAccountPutSchema = z
  .object({
    allowances: ManagedAllowancesSchema,
    call_limit_seconds: z
      .number()
      .int()
      .positive()
      .optional()
      .meta({
        description: `The longest one call may last. ${PLAN_CALL_LIMIT_SECONDS} seconds (30 minutes) when left out (14.3).`,
      }),
  })
  .meta({ id: 'ManagedAccountPut' });

export const CreditGiftPostSchema = z
  .object({
    credits: z.number().int().positive().max(1_000_000),
    reason: text(500).meta({ description: "Shown to the organization in its credits' history." }),
    ends_at: Timestamp.optional().meta({ description: 'When unused ones end; never when left out.' }),
  })
  .meta({ id: 'CreditGiftPost', description: 'AI credits given to one organization, usable at once.' });

export const CreditGiftStatusSchema = z
  .enum(['given', 'waiting', 'declined'])
  .meta({ id: 'CreditGiftStatus', description: '`waiting`: for another operator to approve or decline it.' });

export const CreditGiftSchema = z
  .object({
    id: Id,
    org_id: Id,
    org_name: z.string(),
    credits: Credits,
    reason: z.string(),
    ends_at: Timestamp.nullable(),
    status: CreditGiftStatusSchema,
    requested_by: Id.meta({ description: "The operator's kit user ID." }),
    decided_by: Id.nullable().meta({
      description: 'The second operator; null while it waits, or when none was needed.',
    }),
    decided_at: Timestamp.nullable(),
    created_at: Timestamp,
  })
  .meta({ id: 'CreditGift' });

export const OpsTrialPostSchema = z
  .object({
    reason: text(500),
    days: z.number().int().min(1).max(60).optional().meta({ description: "The usual trial's days when left out." }),
    credits: z.number().int().nonnegative().max(BILLING_CREDITS.GIFT_ALONE_CREDITS).optional().meta({
      description: "The usual trial's credits when left out.",
    }),
  })
  .meta({ id: 'OpsTrialPost', description: 'One more trial for an organization on Free, whose business had its own.' });

const OrgParams = z.object({ org: Id.meta({ param: { name: 'org', in: 'path' } }) });

export const listOpsBillingAccounts = defineRoute(
  { group: 'ops.billing.accounts' },
  {
    method: 'get',
    path: '/v1/ops/billing/accounts',
    operationId: 'listOpsBillingAccounts',
    tags,
    summary: 'Billing accounts, by state',
    request: { query: PageQuerySchema.extend({ state: BillingAccountStateSchema.optional() }) },
    responses: { 200: jsonResponse(pageSchema(OpsBillingAccountSchema, 'OpsBillingAccount'), 'A page of accounts.') },
  },
);

export const getOpsBillingAccount = defineRoute(
  { group: 'ops.billing.accounts' },
  {
    method: 'get',
    path: '/v1/ops/billing/accounts/{org}',
    operationId: 'getOpsBillingAccount',
    tags,
    summary: "One organization's billing account",
    request: { params: OrgParams },
    responses: { 200: jsonResponse(OpsBillingAccountSchema, 'The account.') },
  },
);

export const putManagedAccount = defineRoute(
  { group: 'ops.billing.accounts', ifMatch: true },
  {
    method: 'put',
    path: '/v1/ops/billing/accounts/{org}/managed',
    operationId: 'putManagedAccount',
    tags,
    summary: 'Put an organization on a managed plan, with its allowances and call limit',
    request: {
      params: OrgParams,
      body: { content: { 'application/json': { schema: ManagedAccountPutSchema } }, required: true },
    },
    responses: { 200: jsonResponse(OpsBillingAccountSchema, 'The account.') },
  },
);

export const deleteManagedAccount = defineRoute(
  { group: 'ops.billing.accounts', ifMatch: true },
  {
    method: 'delete',
    path: '/v1/ops/billing/accounts/{org}/managed',
    operationId: 'deleteManagedAccount',
    tags,
    summary: 'End a managed plan; Free limits apply',
    request: { params: OrgParams },
    responses: { 204: emptyResponse('Ended.') },
  },
);

export const startOpsTrial = defineRoute(
  { group: 'ops.billing.accounts' },
  {
    method: 'post',
    path: '/v1/ops/billing/accounts/{org}/trial',
    operationId: 'startOpsTrial',
    tags,
    summary: 'Give an organization on Free a trial, with a reason',
    request: {
      params: OrgParams,
      body: { content: { 'application/json': { schema: OpsTrialPostSchema } }, required: true },
    },
    responses: { 200: jsonResponse(OpsBillingAccountSchema, 'The account, on its trial.') },
  },
);

export const addCredits = defineRoute(
  { group: 'ops.billing.accounts' },
  {
    method: 'post',
    path: '/v1/ops/billing/accounts/{org}/credits',
    operationId: 'addCredits',
    tags,
    summary: 'Give an organization AI credits, with a reason',
    description: `One operator gives an organization up to ${BILLING_CREDITS.GIFT_ALONE_CREDITS.toLocaleString('en-US')} credits in ${BILLING_CREDITS.GIFT_WINDOW_DAYS} days alone. A gift past that waits (\`waiting\`) until another operator approves it.`,
    request: {
      params: OrgParams,
      body: { content: { 'application/json': { schema: CreditGiftPostSchema } }, required: true },
    },
    responses: { 201: jsonResponse(CreditGiftSchema, 'The gift: given, or waiting for another operator.') },
  },
);

export const listCreditGifts = defineRoute(
  { group: 'ops.billing.accounts' },
  {
    method: 'get',
    path: '/v1/ops/billing/gifts',
    operationId: 'listCreditGifts',
    tags,
    summary: 'Credits operators gave or asked to give, newest first',
    request: {
      query: PageQuerySchema.extend({
        status: CreditGiftStatusSchema.optional(),
        org_id: Id.optional().meta({ description: "One organization's." }),
      }),
    },
    responses: { 200: jsonResponse(pageSchema(CreditGiftSchema, 'CreditGift'), 'A page of gifts.') },
  },
);

function giftDecision(kind: 'approve' | 'decline', summary: string, answer: string) {
  return defineRoute(
    { group: 'ops.billing.accounts' },
    {
      method: 'post',
      path: `/v1/ops/billing/accounts/{org}/credits/{id}/${kind}`,
      operationId: `${kind}CreditGift`,
      tags,
      summary,
      request: { params: OrgParams.extend(IdParams.shape) },
      responses: { 200: jsonResponse(CreditGiftSchema, answer) },
    },
  );
}

export const approveCreditGift = giftDecision(
  'approve',
  'Approve a gift another operator asked for: its credits are usable at once',
  'The gift, given.',
);
export const declineCreditGift = giftDecision('decline', 'Decline a gift that waits', 'The gift, declined.');

const Cents = z.number().int().positive();

export const OpsBillingOrderSchema = BillingOrderSchema.extend({
  org_id: Id,
  org_name: z.string(),
  requested_by: Id.nullable().meta({ description: 'The kit user who asked; null when nobody did.' }),
  provider: z.string(),
  mode: z.enum(['test', 'live']),
  reason: z.string().nullable().meta({
    description: "Why it is in review, failed or was canceled, such as `another_amount` (billing's runbook).",
  }),
  charge_id: z.string().nullable().meta({ description: "The payment at the provider, by the provider's own ID." }),
  resolution: z.enum(['refunded', 'closed']).nullable().meta({ description: 'What an operator did about it.' }),
  resolved_by: Id.nullable(),
  resolved_note: z.string().nullable(),
}).meta({ id: 'OpsBillingOrder' });

export const OrderResolvePostSchema = z
  .object({
    decision: z.enum(['refund', 'close']).meta({
      description:
        '`refund`: pay all of it back. `close`: keep the money; what was bought is given another way, such as a gift of credits. Both end a subscription the payment started that nothing here holds.',
    }),
    reason: text(500),
  })
  .meta({ id: 'OrderResolvePost' });

export const RefundSchema = z
  .object({
    id: Id,
    kind: z.enum(['unused_credits', 'unused_time', 'amount', 'order', 'provider']).meta({
      description:
        "`unused_credits`: a pack's. `unused_time`: of a plan that ended early. `amount`: what an operator named. `order`: a payment that didn't fit its order. `provider`: made at the provider by hand.",
    }),
    amount: Money.meta({ description: 'Before sales tax.' }),
    total: Money.nullable().meta({ description: 'With its tax; null until the provider has answered.' }),
    status: z.enum(['waiting', 'paid', 'failed']),
    reason: z.string(),
    requested_by: Id.nullable().meta({ description: 'The operator; null when a rule or the provider made it.' }),
    created_at: Timestamp,
  })
  .meta({ id: 'Refund' });

export const OpsInvoiceSchema = InvoiceSchema.extend({
  org_id: Id,
  org_name: z.string(),
  provider: z.string(),
  mode: z.enum(['test', 'live']),
  payment_id: z.string().nullable().meta({ description: "The payment at the provider, by the provider's own ID." }),
  refundable: Money.meta({ description: 'What is left to pay back, before sales tax.' }),
  refund_offer: Money.nullable().meta({
    description: "What the rules give back of a pack: its unused credits' share of the price, for 90 days.",
  }),
  refunds: z.array(RefundSchema),
}).meta({ id: 'OpsInvoice' });

export const RefundPostSchema = z
  .object({
    amount_minor: Cents.optional().meta({
      description:
        "Cents to pay back before sales tax, whose share goes back too. Left out for a pack, it is `refund_offer`. A pack's unused credits go either way.",
    }),
    reason: text(500).meta({ description: 'The credit note says it, so the customer reads it.' }),
  })
  .meta({ id: 'RefundPost' });

export const EndPlanPostSchema = z
  .object({
    refund: z.boolean().meta({ description: 'Pay back the unused part of the paid period, by the time left.' }),
    reason: text(500).meta({ description: 'A refund says it, so the customer reads it.' }),
  })
  .meta({ id: 'EndPlanPost' });

export const endOpsPlan = defineRoute(
  { group: 'ops.billing.accounts' },
  {
    method: 'post',
    path: '/v1/ops/billing/accounts/{org}/end-plan',
    operationId: 'endOpsPlan',
    tags,
    summary: "End an organization's paid plan now",
    description:
      'The subscription ends at the provider, the organization is on Free at once, and the unused credits of the plan go. Packs stay.',
    request: {
      params: OrgParams,
      body: { content: { 'application/json': { schema: EndPlanPostSchema } }, required: true },
    },
    responses: { 200: jsonResponse(OpsBillingAccountSchema, 'The account, on Free.') },
  },
);

export const listOpsBillingOrders = defineRoute(
  { group: 'ops.billing.accounts' },
  {
    method: 'get',
    path: '/v1/ops/billing/orders',
    operationId: 'listOpsBillingOrders',
    tags,
    summary: 'Purchases of every organization, newest first; `status=review` for those that wait for an operator',
    request: {
      query: PageQuerySchema.extend({
        status: BillingOrderSchema.shape.status.optional(),
        org_id: Id.optional().meta({ description: "One organization's." }),
      }),
    },
    responses: { 200: jsonResponse(pageSchema(OpsBillingOrderSchema, 'OpsBillingOrder'), 'A page of orders.') },
  },
);

export const resolveOpsBillingOrder = defineRoute(
  { group: 'ops.billing.accounts' },
  {
    method: 'post',
    path: '/v1/ops/billing/orders/{id}/resolve',
    operationId: 'resolveOpsBillingOrder',
    tags,
    summary: "Settle a payment that didn't fit its order",
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: OrderResolvePostSchema } }, required: true },
    },
    responses: { 200: jsonResponse(OpsBillingOrderSchema, 'The order, canceled.') },
  },
);

export const listOpsInvoices = defineRoute(
  { group: 'ops.billing.accounts' },
  {
    method: 'get',
    path: '/v1/ops/billing/invoices',
    operationId: 'listOpsInvoices',
    tags,
    summary: 'Invoices of every organization with their refunds and disputes, newest first',
    request: {
      query: PageQuerySchema.extend({
        org_id: Id.optional().meta({ description: "One organization's." }),
        dispute: z.enum(['open', 'won', 'lost']).optional(),
      }),
    },
    responses: { 200: jsonResponse(pageSchema(OpsInvoiceSchema, 'OpsInvoice'), 'A page of invoices.') },
  },
);

export const refundOpsInvoice = defineRoute(
  { group: 'ops.billing.accounts' },
  {
    method: 'post',
    path: '/v1/ops/billing/invoices/{id}/refund',
    operationId: 'refundOpsInvoice',
    tags,
    summary: 'Pay an invoice back, in whole or in part',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: RefundPostSchema } }, required: true },
    },
    responses: { 201: jsonResponse(RefundSchema, 'The refund; `waiting` until the provider has paid it.') },
  },
);

export const MarginsSchema = z
  .object({
    cycle: z.iso.date(),
    orgs: z.array(z.object({ org_id: Id, org_name: z.string(), revenue: Money, cost: Money, margin: Money })),
  })
  .meta({ id: 'Margins' });

export const getMargins = defineRoute(
  { group: 'ops.billing.margins' },
  {
    method: 'get',
    path: '/v1/ops/billing/margins',
    operationId: 'getMargins',
    tags,
    summary: 'Revenue from the ledger and costs, per organization',
    request: {
      query: z.object({
        cycle: z.iso.date().optional().meta({ description: "A month's first day; this month when left out." }),
      }),
    },
    responses: { 200: jsonResponse(MarginsSchema, 'The margins.') },
  },
);

export const BillingProviderStatusSchema = z
  .object({
    active: BillingProviderIdSchema,
    providers: z.array(
      z.object({
        id: BillingProviderIdSchema,
        level: AdapterLevelSchema,
        healthy: z.boolean().meta({ description: 'It answered just now. False without its keys.' }),
        mode: z.enum(['test', 'live']).nullable().meta({
          description: 'Whether its keys move real money; null until they are set on this server.',
        }),
        plans: z.number().int().meta({ description: 'How many organizations pay for their plan there.' }),
        leaving: z
          .object({ since: Timestamp, by: Id, reason: z.string() })
          .nullable()
          .meta({ description: 'Set while its subscribers are asked to enter their card at the active one.' }),
      }),
    ),
  })
  .meta({
    id: 'BillingProviderStatus',
    description: 'Switching uses the vendor failover endpoints with dependency `payments`.',
  });

export const getBillingProvider = defineRoute(
  { group: 'ops.billing.provider' },
  {
    method: 'get',
    path: '/v1/ops/billing/provider',
    operationId: 'getBillingProvider',
    tags,
    summary: 'The active payments provider and the fallbacks',
    responses: { 200: jsonResponse(BillingProviderStatusSchema, 'The providers.') },
  },
);

export const ProviderLeaveSchema = z
  .object({ provider: BillingProviderIdSchema, reason: text(500) })
  .meta({ id: 'ProviderLeave' });

export const leaveBillingProvider = defineRoute(
  { group: 'ops.billing.provider' },
  {
    method: 'post',
    path: '/v1/ops/billing/provider/leave',
    operationId: 'leaveBillingProvider',
    tags,
    summary: 'Ask the subscribers of a provider for their card at the active one, before they renew',
    description:
      'New purchases have to go to another provider already. Each plan stays, with its price and credits, and the provider goes on renewing it until its card is entered.',
    request: { body: { content: { 'application/json': { schema: ProviderLeaveSchema } }, required: true } },
    responses: { 200: jsonResponse(BillingProviderStatusSchema, 'The providers.') },
  },
);

export const ProviderStaySchema = z.object({ provider: BillingProviderIdSchema }).meta({ id: 'ProviderStay' });

export const stayAtBillingProvider = defineRoute(
  { group: 'ops.billing.provider' },
  {
    method: 'post',
    path: '/v1/ops/billing/provider/stay',
    operationId: 'stayAtBillingProvider',
    tags,
    summary: "Stop asking a provider's subscribers to move",
    request: { body: { content: { 'application/json': { schema: ProviderStaySchema } }, required: true } },
    responses: { 200: jsonResponse(BillingProviderStatusSchema, 'The providers.') },
  },
);

export const OPS_BILLING_ROUTES = [
  getOpsCatalog,
  planCatalog,
  applyCatalog,
  verifyCatalog,
  listOpsBillingAccounts,
  getOpsBillingAccount,
  putManagedAccount,
  deleteManagedAccount,
  startOpsTrial,
  addCredits,
  listCreditGifts,
  approveCreditGift,
  declineCreditGift,
  endOpsPlan,
  listOpsBillingOrders,
  resolveOpsBillingOrder,
  listOpsInvoices,
  refundOpsInvoice,
  getMargins,
  getBillingProvider,
  leaveBillingProvider,
  stayAtBillingProvider,
] as const;

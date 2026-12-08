// 14.6 "Billing API", the operator's side: the catalog, accounts with managed allowances and their
// call limit (14.3 "Call limit"; contracts Q196), credits, margins and the provider. Every write here
// needs `voice.ops.manage` and `voice.billing.manage` (contracts `ROUTE_SCOPES`, 14.9).

import {
  AdapterLevelSchema,
  BillingAccountStateSchema,
  BillingProviderIdSchema,
  CatalogSchema,
  PLAN_CALL_LIMIT_SECONDS,
} from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { PageQuerySchema, pageSchema } from '../../paging.ts';
import { defineRoute, emptyResponse, jsonResponse } from '../../route.ts';
import { Id, Money, Timestamp, text } from '../shared.ts';
import { BillingAccountSchema } from '../v1/billing.ts';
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
  .object({ catalog: CatalogSchema.meta({ id: 'Catalog' }), last_run: BillingRunSchema.nullable() })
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

export const OpsBillingAccountSchema = BillingAccountSchema.extend({
  org_id: Id,
  allowances: ManagedAllowancesSchema.nullable().meta({ description: 'Set on a managed account; null otherwise.' }),
}).meta({ id: 'OpsBillingAccount' });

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

export const CreditSchema = z
  .object({ seconds: z.number().int().positive().max(10_000_000), reason: text(500) })
  .meta({ id: 'Credit', description: 'Extra seconds for this cycle.' });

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

export const addCredits = defineRoute(
  { group: 'ops.billing.accounts' },
  {
    method: 'post',
    path: '/v1/ops/billing/accounts/{org}/credits',
    operationId: 'addCredits',
    tags,
    summary: 'Give extra seconds for this cycle, with a reason',
    request: { params: OrgParams, body: { content: { 'application/json': { schema: CreditSchema } }, required: true } },
    responses: { 200: jsonResponse(OpsBillingAccountSchema, 'The account.') },
  },
);

export const MarginsSchema = z
  .object({
    cycle: z.iso.date(),
    orgs: z.array(z.object({ org_id: Id, revenue: Money, cost: Money, margin: Money })),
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
    providers: z.array(z.object({ id: BillingProviderIdSchema, level: AdapterLevelSchema, healthy: z.boolean() })),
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

export const OPS_BILLING_ROUTES = [
  getOpsCatalog,
  planCatalog,
  applyCatalog,
  verifyCatalog,
  listOpsBillingAccounts,
  putManagedAccount,
  deleteManagedAccount,
  addCredits,
  getMargins,
  getBillingProvider,
] as const;

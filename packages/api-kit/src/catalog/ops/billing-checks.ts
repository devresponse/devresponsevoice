// The nightly check of what must agree in billing (docs/design/billing-design.md, section 9): what the last
// one found, running one now, and accepting a finding that an operator has explained.

import { z } from '@hono/zod-openapi';
import { defineRoute, jsonResponse } from '../../route.ts';
import { Id, IdParams, Timestamp, text } from '../shared.ts';

const tags = ['Operator billing'];
const group = 'ops.billing.checks' as const;

export const BillingCheckNameSchema = z
  .enum(['balances', 'usage', 'payments', 'catalog', 'plan_roles'])
  .meta({ id: 'BillingCheckName' });

export const BillingFindingSchema = z
  .object({
    id: Id,
    check: BillingCheckNameSchema,
    kind: z.string().meta({ description: 'Such as `lot_differs` or `payment_not_here`.' }),
    subject: z.string().meta({ description: "The ID of the credits, call, text, charge or price it's about." }),
    org_id: Id.nullable(),
    detail: z.record(z.string(), z.unknown()).meta({ description: 'The IDs and amounts that disagree.' }),
    found_at: Timestamp,
    seen_at: Timestamp.meta({ description: 'When a check last found it.' }),
    accepted_at: Timestamp.nullable(),
    accepted_by: Id.nullable(),
    accepted_note: z.string().nullable(),
  })
  .meta({ id: 'BillingFinding' });

export const BillingCheckSchema = z
  .object({
    id: Id,
    requested_by: Id.nullable().meta({ description: 'Null for the nightly one.' }),
    started_at: Timestamp,
    ended_at: Timestamp,
    checks: z.array(
      z.object({
        name: BillingCheckNameSchema,
        found: z.number().int().nonnegative(),
        unfinished: z
          .string()
          .nullable()
          .meta({ description: "Why it couldn't look at everything; null when it did." }),
      }),
    ),
  })
  .meta({ id: 'BillingCheck' });

export const BillingChecksSchema = z
  .object({
    last: BillingCheckSchema.nullable().meta({ description: 'Null until the first check.' }),
    top_ups_paused: z.boolean().meta({
      description: 'No organization is topped up automatically while a finding about balances or payments is open.',
    }),
    open: z.number().int().nonnegative(),
    findings: z.array(BillingFindingSchema).meta({ description: 'The open ones, the newest 100.' }),
  })
  .meta({ id: 'BillingChecks' });

export const getBillingChecks = defineRoute(
  { group },
  {
    method: 'get',
    path: '/v1/ops/billing/checks',
    operationId: 'getBillingChecks',
    tags,
    summary: 'What the nightly check found',
    responses: { 200: jsonResponse(BillingChecksSchema, 'The last check and what is open.') },
  },
);

export const runBillingChecks = defineRoute(
  { group },
  {
    method: 'post',
    path: '/v1/ops/billing/checks',
    operationId: 'runBillingChecks',
    tags,
    summary: 'Run the nightly check now',
    responses: { 202: jsonResponse(BillingChecksSchema, 'What the last one found; the new one takes minutes.') },
  },
);

export const FindingAcceptSchema = z
  .object({ note: text(500).meta({ description: 'What it was.' }) })
  .meta({ id: 'FindingAccept' });

export const acceptBillingFinding = defineRoute(
  { group },
  {
    method: 'post',
    path: '/v1/ops/billing/findings/{id}/accept',
    operationId: 'acceptBillingFinding',
    tags,
    summary: 'Accept a finding that is explained',
    description: 'It alerts nobody until its amounts change.',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: FindingAcceptSchema } }, required: true },
    },
    responses: { 200: jsonResponse(BillingFindingSchema, 'The finding, accepted.') },
  },
);

export const OPS_BILLING_CHECK_ROUTES = [getBillingChecks, runBillingChecks, acceptBillingFinding] as const;

// Credits another DevResponse product, such as AlloPages, takes from the account of a business it
// verified, for its own AI work (docs/design/billing-design.md, section 10; contracts Q287). Only that
// product's own server calls it: the token is for the product's organization, and the body names the
// business's.

import { PRODUCT_HOLD_STATUSES, PRODUCT_HOLDS } from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { defineRoute, jsonResponse } from '../../route.ts';
import { Id, IdParams, Timestamp, text } from '../shared.ts';
import { Credits } from './billing.ts';

/** More than nothing, to the thousandth. */
const Amount = z.number().positive().max(PRODUCT_HOLDS.MAX_CREDITS).multipleOf(0.001);

export const ProductHoldCreateSchema = z
  .object({
    org_id: Id.meta({ description: "The business's organization, which the product enrolled." }),
    credits: Amount.meta({ description: 'The most the work may cost. What it costs is said once it is done.' }),
    purpose: text(200).meta({
      description:
        'What the work is, in words the business reads in its credit history, such as `Page text in French`. Nothing about its customers.',
    }),
    seconds: z
      .number()
      .int()
      .min(PRODUCT_HOLDS.MIN_SECONDS)
      .max(PRODUCT_HOLDS.MAX_SECONDS)
      .default(PRODUCT_HOLDS.DEFAULT_SECONDS)
      .meta({ description: 'How long the work may take. The credits come back by themselves after it.' }),
  })
  .meta({ id: 'ProductHoldCreate' });

export const ProductHoldSettleSchema = z
  .object({ credits: Amount.meta({ description: 'What the work cost, at most what was held.' }) })
  .meta({ id: 'ProductHoldSettle' });

export const ProductHoldSchema = z
  .object({
    id: Id,
    org_id: Id,
    status: z.enum(PRODUCT_HOLD_STATUSES),
    credits: Credits.meta({ description: 'What was held.' }),
    charged: Credits.nullable().meta({
      description:
        'What the work took; null until it is settled. Less than was asked when it was settled after `expires_at` and less was left.',
    }),
    purpose: z.string(),
    expires_at: Timestamp,
    created_at: Timestamp,
  })
  .meta({ id: 'ProductHold', description: "Credits set aside for another product's own AI work." });

const tags = ['Enrolments'];
const settled = jsonResponse(ProductHoldSchema, 'The hold as it is now.');

export const createProductHold = defineRoute(
  { group: 'enrolments' },
  {
    method: 'post',
    path: '/v1/billing/holds',
    operationId: 'createProductHold',
    tags,
    summary: "Set credits aside for the product's own AI work for a business",
    description:
      "All of them or none: `conflict` when the organization has fewer left, `not_allowed` when it is suspended, `not_found` when the product didn't enrol it.",
    request: { body: { content: { 'application/json': { schema: ProductHoldCreateSchema } }, required: true } },
    responses: { 201: jsonResponse(ProductHoldSchema, 'The credits are held.') },
  },
);

export const settleProductHold = defineRoute(
  { group: 'enrolments' },
  {
    method: 'post',
    path: '/v1/billing/holds/{id}/settle',
    operationId: 'settleProductHold',
    tags,
    summary: 'Charge what the work cost and give the rest back',
    description: 'The same again changes nothing. `conflict` when the credits were released, or charged otherwise.',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: ProductHoldSettleSchema } }, required: true },
    },
    responses: { 200: settled },
  },
);

export const releaseProductHold = defineRoute(
  { group: 'enrolments' },
  {
    method: 'post',
    path: '/v1/billing/holds/{id}/release',
    operationId: 'releaseProductHold',
    tags,
    summary: "Give the credits back: the work didn't happen",
    description: 'The same again changes nothing. `conflict` when they were charged.',
    request: { params: IdParams },
    responses: { 200: settled },
  },
);

export const PRODUCT_HOLD_ROUTES = [createProductHold, settleProductHold, releaseProductHold] as const;

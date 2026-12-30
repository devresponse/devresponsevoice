// The enrolment of a business that another DevResponse product verified, such as one claimed on AlloPages
// (docs/design/billing-design.md, sections 1 and 10; contracts Q285). Only that product's own server
// calls it: the token is for the product's organization, and the path names the business's.

import { BillingAccountStateSchema } from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { defineRoute, emptyResponse, jsonResponse } from '../../route.ts';
import { Id, IdParams, Language, Timestamp, TimeZone, text } from '../shared.ts';
import { BillingPlanLimitsSchema, PlanRefSchema, TrialOfferSchema } from './billing.ts';

export const EnrolmentPutSchema = z
  .object({
    version: z
      .number()
      .int()
      .positive()
      .meta({ description: 'Grows with every change. An older one, or the same again, changes nothing.' }),
    business: text(128).meta({
      description: 'The business as the product knows it, for good: it has one free trial, whoever holds its claim.',
    }),
    claim_final_at: Timestamp.nullable().meta({
      description: 'When the claim is final; null once it is. Until then the trial and buying wait.',
    }),
    timezone: TimeZone.meta({ description: 'Used when the organization is new to Voice; its own setting afterwards.' }),
    locale: Language.meta({ description: 'Used when the organization is new to Voice; its own setting afterwards.' }),
  })
  .meta({ id: 'EnrolmentPut' });

export const EnrolmentSchema = z
  .object({
    org_id: Id,
    business: z.string(),
    version: z.number().int().positive().meta({ description: 'The newest version Voice has.' }),
    claim_final_at: Timestamp.nullable(),
    state: BillingAccountStateSchema,
    plan: PlanRefSchema.meta({ description: 'The tier whose terms apply now.' }),
    limits: BillingPlanLimitsSchema.nullable().meta({ description: 'Null on an agreed tier: no limit.' }),
    trial: TrialOfferSchema,
  })
  .meta({ id: 'Enrolment', description: 'A business another product verified, and the account it has in Voice.' });

export const putEnrolment = defineRoute(
  { group: 'enrolments' },
  {
    method: 'put',
    path: '/v1/orgs/{id}/enrolment',
    operationId: 'putEnrolment',
    tags: ['Enrolments'],
    summary: 'Say that an organization stands for a business the product verified, and open its account',
    description:
      'The organization is in AUTH already and active there. Its account opens on Free. `conflict` when the organization is enrolled for another business or by another product.',
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: EnrolmentPutSchema } }, required: true },
    },
    responses: { 200: jsonResponse(EnrolmentSchema, 'The enrolment, and the account it opened.') },
  },
);

export const getEnrolment = defineRoute(
  { group: 'enrolments' },
  {
    method: 'get',
    path: '/v1/orgs/{id}/enrolment',
    operationId: 'getEnrolment',
    tags: ['Enrolments'],
    summary: 'The tier, limits and trial of an organization the product enrolled',
    request: { params: IdParams },
    responses: { 200: jsonResponse(EnrolmentSchema, 'The enrolment.') },
  },
);

export const deleteEnrolment = defineRoute(
  { group: 'enrolments' },
  {
    method: 'delete',
    path: '/v1/orgs/{id}/enrolment',
    operationId: 'deleteEnrolment',
    tags: ['Enrolments'],
    summary: 'Say that the business left the organization for good: its claim was lost, or it is gone',
    description:
      'A paid plan ends within minutes, and the unused part of its period is paid back. The organization can never be enrolled again.',
    request: { params: IdParams },
    responses: { 204: emptyResponse('Noted.') },
  },
);

export const ENROLMENT_ROUTES = [putEnrolment, getEnrolment, deleteEnrolment] as const;

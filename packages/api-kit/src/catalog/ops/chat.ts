// 21.4 "Operators": the platform's daily limit of AI replies, and a monthly number one organization can't
// pass whatever credits it has. Each applies from the next reply (21.1). AI credits pay for the replies
// (docs/design/billing-design.md), so the default monthly number limits nothing any more.

import { z } from '@hono/zod-openapi';
import { defineRoute, jsonResponse } from '../../route.ts';
import { Id, IdParams, Timestamp } from '../shared.ts';
import { ChatUsageSchema } from '../v1/chat.ts';

const tags = ['Operator'];

/** A number of AI replies: 0 turns AI answers off. */
const Replies = z.number().int().min(0).max(100_000_000);

export const OpsChatSettingsSchema = z
  .object({
    monthly_ai_replies: Replies.meta({
      deprecated: true,
      description: 'Kept from before AI credits. It limits nothing: the credits an organization has do.',
    }),
    daily_ai_replies: Replies.meta({ description: 'AI replies per UTC day for the whole platform.' }),
    ai_replies_today: z.number().int().nonnegative(),
    updated_at: Timestamp,
  })
  .meta({ id: 'OpsChatSettings' });

export const OpsChatSettingsPatchSchema = z
  .object({ monthly_ai_replies: Replies.optional(), daily_ai_replies: Replies.optional() })
  .meta({ id: 'OpsChatSettingsPatch' });

export const OpsChatOrgSchema = z
  .object({
    org_id: Id,
    monthly_ai_replies: Replies.nullable().meta({
      description:
        'The most AI replies the organization may use in a month, whatever its credits; null for no such limit.',
    }),
    usage: ChatUsageSchema,
  })
  .meta({ id: 'OpsChatOrg' });

export const OpsChatOrgPutSchema = z.object({ monthly_ai_replies: Replies.nullable() }).meta({ id: 'OpsChatOrgPut' });

export const getOpsChatSettings = defineRoute(
  { group: 'ops.chat' },
  {
    method: 'get',
    path: '/v1/ops/chat/settings',
    operationId: 'getOpsChatSettings',
    tags,
    summary: 'The daily limit of AI replies',
    responses: { 200: jsonResponse(OpsChatSettingsSchema, 'The settings.') },
  },
);

export const patchOpsChatSettings = defineRoute(
  { group: 'ops.chat' },
  {
    method: 'patch',
    path: '/v1/ops/chat/settings',
    operationId: 'patchOpsChatSettings',
    tags,
    summary: 'Change the daily limit of AI replies',
    request: { body: { content: { 'application/json': { schema: OpsChatSettingsPatchSchema } }, required: true } },
    responses: { 200: jsonResponse(OpsChatSettingsSchema, 'The settings as changed.') },
  },
);

export const getOpsChatOrg = defineRoute(
  { group: 'ops.chat' },
  {
    method: 'get',
    path: '/v1/ops/chat/orgs/{id}',
    operationId: 'getOpsChatOrg',
    tags,
    summary: "One organization's monthly limit and this month's use",
    request: { params: IdParams },
    responses: { 200: jsonResponse(OpsChatOrgSchema, 'The allowance.') },
  },
);

export const putOpsChatOrg = defineRoute(
  { group: 'ops.chat' },
  {
    method: 'put',
    path: '/v1/ops/chat/orgs/{id}',
    operationId: 'putOpsChatOrg',
    tags,
    summary: "Set one organization's monthly limit, or null for none",
    request: {
      params: IdParams,
      body: { content: { 'application/json': { schema: OpsChatOrgPutSchema } }, required: true },
    },
    responses: { 200: jsonResponse(OpsChatOrgSchema, 'The allowance as changed.') },
  },
);

export const OPS_CHAT_ROUTES = [getOpsChatSettings, patchOpsChatSettings, getOpsChatOrg, putOpsChatOrg] as const;

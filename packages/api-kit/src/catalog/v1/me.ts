// `GET /v1/me` and `GET /v1/openapi.json` (10.4 "Me", "Schema"). Both need only a valid token, and
// both are answered from what the API already holds, so F4 implements them itself.

import { KitTokenSourceSchema, VoicePermissionSchema } from '@devresponse/voice-contracts';
import { OpenAPIHono, z } from '@hono/zod-openapi';
import type { ApiEnv } from '../../context.ts';
import { defineRoute, jsonResponse } from '../../route.ts';
import { Id, Timestamp } from '../shared.ts';

export const MeSchema = z
  .object({
    user_id: Id.meta({ description: 'The kit user (`sub`).' }),
    org_id: Id.meta({
      description: "The organization this request works on: the token's own, or the one DR-Act-As names.",
    }),
    token_org_id: Id.meta({ description: 'The organization the token was minted for (`org`).' }),
    act_as: z.boolean().meta({ description: 'The request carries DR-Act-As.' }),
    permissions: z.array(VoicePermissionSchema).meta({ description: 'The voice.* permissions in the token.' }),
    token: z.object({
      source: z.object({ kind: KitTokenSourceSchema, id: z.string() }),
      id: z.string(),
      expires_at: Timestamp,
    }),
  })
  .meta({ id: 'Me' });

export const getMe = defineRoute(
  { group: 'me' },
  {
    method: 'get',
    path: '/v1/me',
    operationId: 'getMe',
    tags: ['Me'],
    summary: 'The kit user, organization and voice.* permissions in the token',
    responses: { 200: jsonResponse(MeSchema, 'Who is calling.') },
  },
);

export const getOpenApiDocument = defineRoute(
  { group: 'openapi' },
  {
    method: 'get',
    path: '/v1/openapi.json',
    operationId: 'getOpenApiDocument',
    tags: ['Me'],
    summary: 'This OpenAPI 3.1 document',
    responses: {
      200: jsonResponse(
        z.record(z.string(), z.unknown()).meta({ description: 'An OpenAPI 3.1 document.' }),
        "The API's schema.",
      ),
    },
  },
);

export const ME_ROUTES = [getMe, getOpenApiDocument] as const;

/** The router of the two routes F4 answers itself. `document` gives the app's OpenAPI document. */
export function builtinRouter(document: () => unknown): OpenAPIHono<ApiEnv> {
  const router = new OpenAPIHono<ApiEnv>();
  router.openapi(getMe, (c) => {
    const caller = c.get('caller');
    return c.json(
      {
        user_id: caller.userId,
        org_id: c.get('orgId'),
        token_org_id: caller.orgId,
        act_as: c.get('actAs'),
        permissions: caller.permissions,
        token: {
          source: { kind: caller.source.kind, id: caller.source.id },
          id: caller.tokenId,
          expires_at: caller.expiresAt.toISOString(),
        },
      },
      200,
    );
  });
  router.openapi(getOpenApiDocument, (c) => c.json(document() as Record<string, unknown>, 200));
  return router;
}

// 22.3 "Operators": whose a printed QR code is, and stopping one that leads to a harmful page.

import { z } from '@hono/zod-openapi';
import { defineRoute, jsonResponse } from '../../route.ts';
import { Id, Timestamp } from '../shared.ts';

const tags = ['Operator'];

const SlugParams = z.object({
  slug: z
    .string()
    .min(1)
    .max(64)
    .meta({ param: { name: 'slug', in: 'path' }, description: "The last part of the printed code's address." }),
});

export const OpsQrCodeSchema = z
  .object({
    id: Id,
    org_id: Id,
    name: z.string(),
    scan_url: z.url(),
    opens_url: z.string().nullable().meta({
      description:
        'The address it is set to open, also while it is off, blocked or deleted. Null: it has no public business page to open.',
    }),
    enabled: z.boolean(),
    blocked_at: Timestamp.nullable(),
    deleted_at: Timestamp.nullable(),
    created_at: Timestamp,
  })
  .meta({ id: 'OpsQrCode' });

export const OpsQrCodePatchSchema = z
  .object({ blocked: z.boolean().meta({ description: 'Its organization sees the block and cannot lift it.' }) })
  .meta({ id: 'OpsQrCodePatch' });

export const getOpsQrCode = defineRoute(
  { group: 'ops.qr' },
  {
    method: 'get',
    path: '/v1/ops/qr/codes/{slug}',
    operationId: 'getOpsQrCode',
    tags,
    summary: 'Whose a printed QR code is, and where it leads',
    request: { params: SlugParams },
    responses: { 200: jsonResponse(OpsQrCodeSchema, 'The code.') },
  },
);

export const patchOpsQrCode = defineRoute(
  { group: 'ops.qr' },
  {
    method: 'patch',
    path: '/v1/ops/qr/codes/{slug}',
    operationId: 'patchOpsQrCode',
    tags,
    summary: 'Block a printed QR code, or lift the block',
    request: {
      params: SlugParams,
      body: { content: { 'application/json': { schema: OpsQrCodePatchSchema } }, required: true },
    },
    responses: { 200: jsonResponse(OpsQrCodeSchema, 'The code as changed.') },
  },
);

export const OPS_QR_ROUTES = [getOpsQrCode, patchOpsQrCode] as const;

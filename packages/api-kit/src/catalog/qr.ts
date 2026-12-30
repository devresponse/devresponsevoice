// The address a printed QR code opens (design 22.2). modules/qr/service implements it.

import { QR_SLUG_LENGTH } from '@devresponse/voice-contracts';
import { z } from '@hono/zod-openapi';
import { definePublicRoute } from '../public-routes.ts';

export const openQrCode = definePublicRoute(
  { auth: 'none' },
  {
    method: 'get',
    path: '/q/{slug}',
    operationId: 'openQrCode',
    tags: ['QR codes'],
    summary: 'Open what a printed QR code leads to',
    description:
      'What the code itself holds. It answers a redirect to where the code leads now, and counts the scan. A code that leads nowhere, because it is off, blocked or deleted, its organization is suspended or it has no public business page, answers a short page that says so.',
    request: {
      params: z.object({
        slug: z
          .string()
          .max(64)
          .meta({
            param: { name: 'slug', in: 'path' },
            description: `The code's own ${QR_SLUG_LENGTH} letters and digits.`,
          }),
      }),
    },
    responses: {
      302: { description: 'To where the code leads now. Never cached, so a change works at the next scan.' },
      404: {
        description: 'The code leads nowhere now.',
        content: { 'text/html': { schema: z.string() } },
      },
      503: {
        description: "Where the code leads can't be read now; see Retry-After.",
        content: { 'text/html': { schema: z.string() } },
      },
    },
  },
);

/** The public routes of the QR codes, for the app (app.ts). */
export const QR_ROUTE_CATALOG = [openQrCode] as const;

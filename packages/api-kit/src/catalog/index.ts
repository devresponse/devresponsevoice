// The route catalog: every /v1 and /v1/ops endpoint of design 10.4 and 14.6, declared with its
// schemas and scope (20.5 F4). A domain package implements a route by passing the route object from
// here to `.openapi()` on its router (`createRouter`); the app answers 501 for the rest (app.ts).

import type { RouteConfig } from '@hono/zod-openapi';
import { OPS_BILLING_ROUTES } from './ops/billing.ts';
import { OPS_BILLING_CHECK_ROUTES } from './ops/billing-checks.ts';
import { OPS_CHAT_ROUTES } from './ops/chat.ts';
import { OPS_PLATFORM_ROUTES } from './ops/platform.ts';
import { OPS_PROMO_ROUTES } from './ops/promos.ts';
import { OPS_QR_ROUTES } from './ops/qr.ts';
import { BILLING_ROUTES } from './v1/billing.ts';
import { CALL_ROUTES } from './v1/calls.ts';
import { CHAT_ROUTES } from './v1/chat.ts';
import { CODE_MESSAGE_ROUTES } from './v1/code-messages.ts';
import { DASHBOARD_ROUTES } from './v1/dashboard.ts';
import { EMAIL_ROUTES } from './v1/email.ts';
import { ENROLMENT_ROUTES } from './v1/enrolments.ts';
import { FILE_ROUTES } from './v1/files.ts';
import { INBOX_ROUTES } from './v1/inbox.ts';
import { ME_ROUTES } from './v1/me.ts';
import { ORG_ROUTES } from './v1/org.ts';
import { OUTBOUND_ROUTES } from './v1/outbound.ts';
import { PRODUCT_HOLD_ROUTES } from './v1/product-holds.ts';
import { QR_ROUTES } from './v1/qr.ts';
import { SMS_ROUTES } from './v1/sms.ts';

export * as opsBilling from './ops/billing.ts';
export * as opsBillingChecks from './ops/billing-checks.ts';
export * as opsChat from './ops/chat.ts';
export * as opsPlatform from './ops/platform.ts';
export * as opsPromos from './ops/promos.ts';
export * as opsQr from './ops/qr.ts';
export * as billing from './v1/billing.ts';
export * as calls from './v1/calls.ts';
export * as chat from './v1/chat.ts';
export * as codeMessages from './v1/code-messages.ts';
export * as dashboard from './v1/dashboard.ts';
export * as email from './v1/email.ts';
export * as enrolments from './v1/enrolments.ts';
export * as files from './v1/files.ts';
export * as inbox from './v1/inbox.ts';
export * as me from './v1/me.ts';
export * as org from './v1/org.ts';
export * as outbound from './v1/outbound.ts';
export * as productHolds from './v1/product-holds.ts';
export * as qr from './v1/qr.ts';
export * as sms from './v1/sms.ts';

/** Every route of API version 1, `/v1` first, then `/v1/ops`. */
export const ROUTE_CATALOG: readonly RouteConfig[] = [
  ...ME_ROUTES,
  ...ORG_ROUTES,
  ...ENROLMENT_ROUTES,
  ...PRODUCT_HOLD_ROUTES,
  ...FILE_ROUTES,
  ...CALL_ROUTES,
  ...DASHBOARD_ROUTES,
  ...OUTBOUND_ROUTES,
  ...CODE_MESSAGE_ROUTES,
  ...INBOX_ROUTES,
  ...CHAT_ROUTES,
  ...QR_ROUTES,
  ...SMS_ROUTES,
  ...EMAIL_ROUTES,
  ...BILLING_ROUTES,
  ...OPS_PLATFORM_ROUTES,
  ...OPS_CHAT_ROUTES,
  ...OPS_QR_ROUTES,
  ...OPS_BILLING_ROUTES,
  ...OPS_BILLING_CHECK_ROUTES,
  ...OPS_PROMO_ROUTES,
];

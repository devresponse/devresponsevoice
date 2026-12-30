// `POST /v1/billing/holds` and its `/settle` and `/release` (docs/design/billing-design.md, section 10;
// contracts Q287): another DevResponse product's own server, such as AlloPages', charges its AI work to a
// business it enrolled. Here, beside the enrolment, because `VOICE_PRODUCT_ORG_IDS` says who may; billing's
// `productHolds` service does the rest.

import { type createRouter, domain, productHolds, services } from '@devresponse/voice-api-kit';
import { MILLI_PER_CREDIT, type OrgId, type ProductHold } from '@devresponse/voice-contracts';
import { callingProduct } from './enrolment-routes.ts';

type Router = ReturnType<typeof createRouter>;

const milli = (credits: number): number => Math.round(credits * MILLI_PER_CREDIT);

const holdJson = (hold: ProductHold) => ({
  id: hold.id,
  org_id: hold.orgId,
  status: hold.status,
  credits: hold.milli / MILLI_PER_CREDIT,
  charged: hold.chargedMilli === null ? null : hold.chargedMilli / MILLI_PER_CREDIT,
  purpose: hold.purpose,
  expires_at: hold.expiresAt.toISOString(),
  created_at: hold.createdAt.toISOString(),
});

export function registerProductHoldRoutes(routes: Router): void {
  routes.openapi(productHolds.createProductHold, async (c) => {
    const s = services(c);
    const { org_id, credits, purpose, seconds } = c.req.valid('json');
    const productOrgId = callingProduct(s, c.get('orgId'));
    const hold = await domain(s, 'productHolds').hold(org_id as OrgId, {
      productOrgId,
      milli: milli(credits),
      purpose,
      seconds,
    });
    return c.json(holdJson(hold), 201);
  });

  routes.openapi(productHolds.settleProductHold, async (c) => {
    const s = services(c);
    const productOrgId = callingProduct(s, c.get('orgId'));
    const { credits } = c.req.valid('json');
    const hold = await domain(s, 'productHolds').settle(c.req.valid('param').id, {
      productOrgId,
      milli: milli(credits),
    });
    return c.json(holdJson(hold), 200);
  });

  routes.openapi(productHolds.releaseProductHold, async (c) => {
    const s = services(c);
    const productOrgId = callingProduct(s, c.get('orgId'));
    const hold = await domain(s, 'productHolds').release(c.req.valid('param').id, { productOrgId });
    return c.json(holdJson(hold), 200);
  });
}

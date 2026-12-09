// /v1/ops/vendors (10.4 "Vendors"; design 7.2 to 7.4), on the catalog's own route objects
// (`opsPlatform.listVendors`, `failoverVendor`, `switchBackVendor`, `prepareVendor`). The server
// discovers `routes` (AGENTS.md rule 4); the composition root hands it this package's services with
// `installVendorRoutes` at start (QUESTIONS.md Q9). Until then each route answers 503 `unavailable`.

import type { ApiEnv } from '@devresponse/voice-api-kit';
import { createRouter, opsPlatform, requestContext } from '@devresponse/voice-api-kit';
import { DomainError } from '@devresponse/voice-contracts';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { VendorOps } from './vendors.ts';

/** Where the routes find this process's vendor actions. */
export type VendorOpsSource = () => VendorOps | null;

/** The /v1/ops/vendors router over the vendor actions `source` gives. */
export function createVendorRoutes(source: VendorOpsSource): OpenAPIHono<ApiEnv> {
  const router = createRouter();
  const ops = (): VendorOps => {
    const found = source();
    if (found === null) throw new DomainError('unavailable', 'vendor failover is not wired in this process yet');
    return found;
  };

  router.openapi(opsPlatform.listVendors, async (c) => c.json({ items: await ops().list() }, 200));

  router.openapi(opsPlatform.failoverVendor, async (c) => {
    const { caller, actAs } = requestContext(c);
    const { dependency } = c.req.valid('param');
    return c.json(await ops().failover(caller, actAs, dependency, c.req.valid('json')), 200);
  });

  router.openapi(opsPlatform.switchBackVendor, async (c) => {
    const { caller, actAs } = requestContext(c);
    const { dependency } = c.req.valid('param');
    return c.json(await ops().switchBack(caller, actAs, dependency, c.req.valid('json')), 200);
  });

  router.openapi(opsPlatform.prepareVendor, async (c) => {
    const { dependency } = c.req.valid('param');
    return c.json(await ops().prepare(dependency, c.req.valid('json')), 200);
  });

  return router;
}

let installed: VendorOps | null = null;

/** Hands the discovered routes this process's vendor actions (the composition root, at start). */
export function installVendorRoutes(vendorOps: VendorOps | null): void {
  installed = vendorOps;
}

/** The router the server discovers. */
export const routes = createVendorRoutes(() => installed);

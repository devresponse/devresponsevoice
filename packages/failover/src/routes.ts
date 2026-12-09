// /v1/ops/vendors (10.4 "Vendors"; design 7.2 to 7.4), on the catalog's own route objects
// (`opsPlatform.listVendors`, `failoverVendor`, `switchBackVendor`, `prepareVendor`). The server
// discovers `routes` (AGENTS.md rule 4). Each handler builds its VendorOps from the process's services
// (api-kit README, "Reaching the database and other services"): the database, the adapter lookup, the
// clock and the logger, and W1-CRED's `credentials` and W1-EVT's `platformEvents` when it needs them,
// which `domain()` refuses with a logged 500 while they aren't wired.

import {
  type ApiEnv,
  createRouter,
  domain,
  opsPlatform,
  requestContext,
  type Services,
  services,
} from '@devresponse/voice-api-kit';
import type { Context } from 'hono';
import { VendorFailover } from './failover.ts';
import { VendorOps } from './vendors.ts';

/** The vendor actions over one process's services. */
export function vendorOpsFrom(found: Services): VendorOps {
  return new VendorOps({
    db: found.db,
    lookup: found.adapters,
    credentials: () => domain(found, 'credentials'),
    events: () => domain(found, 'platformEvents'),
    afterSwitch: () => {
      const failover = found.domains.failover;
      return failover instanceof VendorFailover ? (made) => failover.afterSwitch(made) : null;
    },
    logger: found.logger,
    now: found.now,
  });
}

function ops(c: Context<ApiEnv>): VendorOps {
  return vendorOpsFrom(services(c));
}

export const routes = createRouter();

routes.openapi(opsPlatform.listVendors, async (c) => c.json({ items: await ops(c).list() }, 200));

routes.openapi(opsPlatform.failoverVendor, async (c) => {
  const { caller, actAs } = requestContext(c);
  const { dependency } = c.req.valid('param');
  return c.json(await ops(c).failover(caller, actAs, dependency, c.req.valid('json')), 200);
});

routes.openapi(opsPlatform.switchBackVendor, async (c) => {
  const { caller, actAs } = requestContext(c);
  const { dependency } = c.req.valid('param');
  return c.json(await ops(c).switchBack(caller, actAs, dependency, c.req.valid('json')), 200);
});

routes.openapi(opsPlatform.prepareVendor, async (c) => {
  const { dependency } = c.req.valid('param');
  return c.json(await ops(c).prepare(dependency, c.req.valid('json')), 200);
});

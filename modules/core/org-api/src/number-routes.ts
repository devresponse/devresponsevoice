// `/v1/numbers` (design 10.4 "Numbers"): the organization's numbers, numbers on offer, buying one,
// choosing the agent that answers one, and releasing one (numbers.ts). The API kit's `authorize` asks
// for `voice.billing.manage` on a purchase and a release as well, since a number past the allowance is
// billed.

import { calls, type createRouter, decodeCursor, encodeCursor, services } from '@devresponse/voice-api-kit';
import { withOrg } from '@devresponse/voice-db';
import { assignNumber, buyNumber, listNumbers, numberJson, releaseNumber, searchAvailable } from './numbers.ts';

export function registerNumberRoutes(routes: ReturnType<typeof createRouter>): void {
  routes.openapi(calls.listNumbers, async (c) => {
    const query = c.req.valid('query');
    const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
    const { db } = services(c);
    const page = await withOrg(db, c.get('orgId'), (tx) =>
      listNumbers(tx, { limit: query.limit, ...(typeof after === 'string' ? { after } : {}) }),
    );
    return c.json(
      {
        items: page.items.map(numberJson),
        next_cursor: page.nextAfter === null ? null : encodeCursor({ id: page.nextAfter }),
      },
      200,
    );
  });

  routes.openapi(calls.listAvailableNumbers, async (c) => {
    const query = c.req.valid('query');
    const found = await searchAvailable(services(c), c.get('orgId'), {
      country: query.country,
      areaCode: query.area_code,
      limit: query.limit,
    });
    // The carrier contract answers numbers only (Carrier.searchNumbers), so place names are unknown.
    return c.json({ items: found.map((phone) => ({ phone, locality: null, region: null })) }, 200);
  });

  routes.openapi(calls.buyNumber, async (c) => {
    const body = c.req.valid('json');
    const row = await buyNumber(services(c), c.get('orgId'), { phone: body.phone, agentId: body.agent_id });
    return c.json(numberJson(row), 201);
  });

  routes.openapi(calls.patchNumber, async (c) => {
    const { id } = c.req.valid('param');
    const { agent_id: agentId } = c.req.valid('json');
    const row = await withOrg(services(c).db, c.get('orgId'), (tx) => assignNumber(tx, id, agentId));
    return c.json(numberJson(row), 200);
  });

  routes.openapi(calls.releaseNumber, async (c) => {
    const { id } = c.req.valid('param');
    await releaseNumber(services(c), c.get('orgId'), id);
    return c.body(null, 204);
  });
}

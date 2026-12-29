// `GET /v1/dashboard` (design 10.4 "Dashboard"; NF-21). The group's rule lets in anyone who may read one
// of the counted lists; each section then follows the rule of its own group, as `ROUTE_SCOPES` has it.

import { type createRouter, dashboard, services } from '@devresponse/voice-api-kit';
import { isRequestAllowed, type RouteGroup } from '@devresponse/voice-contracts';
import { withOrg } from '@devresponse/voice-db';
import { dashboardTotals } from './dashboard.ts';

export function registerDashboardRoutes(routes: ReturnType<typeof createRouter>): void {
  routes.openapi(dashboard.getDashboard, async (c) => {
    const { days } = c.req.valid('query');
    const s = services(c);
    const { permissions } = c.get('caller');
    const actAs = c.get('actAs') === true;
    const may = (...groups: RouteGroup[]) =>
      groups.every((group) => isRequestAllowed(permissions, 'GET', group, { actAs }));
    // One snapshot, so a call that ends in between can't be in one figure and not in another.
    const body = await withOrg(s.db, c.get('orgId'), (tx) => dashboardTotals(tx, { days, now: s.now(), may }), {
      isolation: 'repeatable read',
    });
    return c.json(body, 200);
  });
}

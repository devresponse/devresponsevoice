// `/v1/usage` and `/v1/audit` (design 10.4 "Usage", "Audit"; briefs QUESTIONS.md Q10). The calls
// endpoints (`/v1/calls…`) moved to the calls module's history package (modules/calls/history), which
// owns calls.calls, calls.legs and calls.turns.

import { calls, type createRouter, decodeCursor, encodeCursor, services } from '@devresponse/voice-api-kit';
import { withOrg } from '@devresponse/voice-db';
import { auditJson, monthAt, orgTimeZone, pageAudit, usageLines } from './usage-audit.ts';

function flag(value: 'true' | 'false' | undefined): boolean | undefined {
  return value === undefined ? undefined : value === 'true';
}

export function registerCallRoutes(routes: ReturnType<typeof createRouter>): void {
  routes.openapi(calls.getUsage, async (c) => {
    const query = c.req.valid('query');
    const s = services(c);
    const body = await withOrg(s.db, c.get('orgId'), async (tx) => {
      const timeZone = await orgTimeZone(tx);
      const period = query.period ?? monthAt(s.now(), timeZone);
      return { period, lines: await usageLines(tx, { period, timeZone }) };
    });
    return c.json(body, 200);
  });

  routes.openapi(calls.listAudit, async (c) => {
    const query = c.req.valid('query');
    const before = query.cursor === undefined ? undefined : decodeCursor(query.cursor).id;
    const { db } = services(c);
    const page = await withOrg(db, c.get('orgId'), (tx) =>
      pageAudit(
        tx,
        { operator: flag(query.operator) },
        { limit: query.limit, before: typeof before === 'string' ? before : undefined },
      ),
    );
    return c.json(
      { items: page.items.map(auditJson), next_cursor: page.next === null ? null : encodeCursor({ id: page.next }) },
      200,
    );
  });
}

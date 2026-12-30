// The API's check of the organization's tier (docs/design/billing-design.md, section 3): a route that
// names a `planFeature` answers `plan_required` (403) with the lowest tier that has it, before its
// handler runs. It reads the account as it is at the request, so a change of tier applies at once. It
// is about the organization the request works on, so an operator who acts as one is held to its tier
// too. What a handler can only know itself, such as one agent more than the tier allows, it refuses with
// the same answer (contracts `Entitlements`).

import { DomainError, isPlanRequiredError, type OrgTransaction, type PlanFeature } from '@devresponse/voice-contracts';
import { inModule, withOrg } from '@devresponse/voice-db';
import type { MiddlewareHandler } from 'hono';
import type { ApiEnv } from './context.ts';
import { domain, services } from './services.ts';

/**
 * Refuses the request when the organization's tier lacks the route's feature. A route nobody has
 * built (`built` false) answers its 501 as before.
 */
export function planGate(feature: PlanFeature, built: () => boolean): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    if (built()) {
      const s = services(c);
      await withOrg(s.db, c.get('orgId'), async (tx) => {
        try {
          await domain(s, 'limits').requireFeature(tx, feature);
        } catch (error) {
          // An organization Voice isn't on for is told that, not which tier to buy.
          if (isPlanRequiredError(error) && !(await isEnabled(tx))) {
            throw new DomainError('not_found', 'Voice is not enabled for this organization.');
          }
          throw error;
        }
      });
    }
    await next();
  };
}

function isEnabled(tx: OrgTransaction): Promise<boolean> {
  return inModule(tx, 'core', async (db) => {
    const row = await db.selectFrom('core.orgs').select('id').where('id', '=', tx.orgId).executeTakeFirst();
    return row !== undefined;
  });
}

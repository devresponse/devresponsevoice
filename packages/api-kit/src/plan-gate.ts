// The API's check of the organization's tier (docs/design/billing-design.md, section 3): a route that
// names a `planFeature` answers `plan_required` (403) with the lowest tier that has it, before its
// handler runs. It reads the account as it is at the request, so a change of tier applies at once. It
// is about the organization the request works on, so an operator who acts as one is held to its tier
// too. What a handler can only know itself, such as one agent more than the tier allows, it refuses with
// the same answer (contracts `Entitlements`).

import { withOrg } from '@devresponse/voice-db';
import type { MiddlewareHandler } from 'hono';
import type { ApiEnv } from './context.ts';
import type { VoiceRouteMeta } from './route.ts';
import { domain, services } from './services.ts';

/**
 * Refuses the request when the organization's tier lacks the route's feature. A route nobody has
 * built (`built` false) answers its 501 as before.
 */
export function planGate(
  feature: NonNullable<VoiceRouteMeta['planFeature']>,
  built: () => boolean,
): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    if (built()) {
      const s = services(c);
      await withOrg(s.db, c.get('orgId'), (tx) => domain(s, 'limits').requireFeature(tx, feature));
    }
    await next();
  };
}

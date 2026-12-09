// What the API's middleware hands every route (10.4): who calls, for which organization, and
// whether an operator acts as that organization. Routes read it with `c.get('caller')` and friends,
// or all at once with `requestContext(c)`.

import type { CallTokenClaims, KitCaller, OrgId, RouteGroup } from '@devresponse/voice-contracts';
import type { Context } from 'hono';
import type { Services } from './services.ts';

export interface ApiVariables {
  /** The verified kit token (`KitCaller`): routes and the audit log use it. */
  caller: KitCaller;
  /**
   * The organization the request works on: the token's own, or the one `DR-Act-As` names. Every
   * `/v1` route reads and writes this organization only. On `/v1/ops` it is the operator's own.
   */
  orgId: OrgId;
  /** The request carries `DR-Act-As` (10.4). Handlers pass it to `extraPermissionAllowed`. */
  actAs: boolean;
  /** The route group whose rule the request met (contracts `ROUTE_SCOPES`). */
  routeGroup: RouteGroup;
  /**
   * On /mcp and /tools/{name}: the verified call token's claims (`callTokenAuth`; 6.3). Read them with
   * `callToken(c)`. `orgId` is then the token's organization.
   */
  callToken?: CallTokenClaims;
  /**
   * The process's database, adapters, jobs, clock, logger and other packages' services
   * (`createApiApp({ services })`). Read them with `services(c)`, which says when they are missing.
   */
  services?: Services;
}

export interface ApiEnv {
  Variables: ApiVariables;
}

export interface RequestContext extends ApiVariables {}

/** Everything the middleware set, for a handler. Throws when called outside the authenticated API. */
export function requestContext(c: Context<ApiEnv>): RequestContext {
  const caller = c.get('caller');
  if (caller === undefined) throw new Error('requestContext: no caller; the route is not behind the API middleware');
  return { caller, orgId: c.get('orgId'), actAs: c.get('actAs'), routeGroup: c.get('routeGroup') };
}

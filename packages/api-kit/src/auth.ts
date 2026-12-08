// The auth middleware of every /v1 and /v1/ops route (10.4 "Auth" and "Scopes", 10.8 "Every route
// has auth middleware with a declared scope"). Two steps, with the rate limit between them:
// 1. `authenticate`: a bearer kit token, verified (kit-token.ts), becomes the `caller`.
// 2. `authorize`: the route group of the path (contracts `routeGroupForPath`) and the request's
//    method decide the rule (`requiredScope`), with `DR-Act-As` and the path for the outbound
//    groups' listed writes; the token's permissions must meet it (`scopeSatisfies`).
// The scopes, groups and act-as policies all come from the contracts (`src/permissions.ts`).

import {
  ACT_AS_HEADER,
  IdSchema,
  type KitCaller,
  type OrgId,
  type RouteGroup,
  type RouteMethod,
  requiredScope,
  routeGroupForPath,
  type ScopeRule,
  scopeSatisfies,
} from '@devresponse/voice-contracts';
import type { MiddlewareHandler } from 'hono';
import type { ApiEnv } from './context.ts';
import { KitTokenError, type KitTokenVerifier } from './kit-token.ts';
import { type ApiLogger, consoleLogger } from './log.ts';
import { ApiProblem } from './problem.ts';

/** Every use of `DR-Act-As` is audited (10.4 "Act as an organization", 12 "Operator access"). */
export interface ActAsUse {
  caller: KitCaller;
  /** The organization acted as. */
  orgId: OrgId;
  method: RouteMethod;
  path: string;
  group: RouteGroup;
  at: Date;
}

/**
 * Where act-as uses go. The audit log is a table (8 `audit_log`) that F2 creates and W1-API writes;
 * until then the default writes a log line (QUESTIONS.md Q6).
 */
export interface ActAsAudit {
  record(use: ActAsUse): Promise<void> | void;
}

export function loggingActAsAudit(logger: ApiLogger = consoleLogger): ActAsAudit {
  return {
    record: (use) =>
      logger.info('act-as', {
        user: use.caller.userId,
        from_org: use.caller.orgId,
        org: use.orgId,
        source: `${use.caller.source.kind}:${use.caller.source.id}`,
        method: use.method,
        path: use.path,
        group: use.group,
      }),
  };
}

const ROUTE_METHODS: readonly string[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** `Authorization: Bearer <token>`, or null. */
export function bearerToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = /^Bearer +([^\s]+) *$/i.exec(header);
  return match?.[1] ?? null;
}

const WWW_AUTHENTICATE = 'Bearer realm="devresponse-voice"';

/** Step 1: the bearer kit token becomes `c.var.caller`. 401 without a valid one. */
export function authenticate(options: { verifier: KitTokenVerifier; logger?: ApiLogger }): MiddlewareHandler<ApiEnv> {
  const logger = options.logger ?? consoleLogger;
  return async (c, next) => {
    const token = bearerToken(c.req.header('authorization'));
    if (token === null) {
      throw new ApiProblem(401, 'unauthenticated', 'Authentication required', {
        detail: 'Send a DevResponse Kit token for Voice: Authorization: Bearer <token>.',
        headers: { 'www-authenticate': WWW_AUTHENTICATE },
      });
    }
    let caller: KitCaller;
    try {
      caller = await options.verifier.verify(token);
    } catch (error) {
      if (!(error instanceof KitTokenError)) throw error;
      if (error.reason !== 'refused') logger.info('kit token rejected', { reason: error.reason });
      throw new ApiProblem(401, 'invalid_token', 'Invalid token', {
        detail: 'The token is invalid or has expired. Get a new one from DevResponse Kit.',
        headers: { 'www-authenticate': `${WWW_AUTHENTICATE}, error="invalid_token"` },
      });
    }
    c.set('caller', caller);
    c.set('orgId', caller.orgId);
    c.set('actAs', false);
    await next();
  };
}

/** A rule in words, for the 403's detail: which permissions the request needed. */
export function describeRule(rule: ScopeRule | null): string {
  if (rule === null) return 'This request is not allowed with these credentials.';
  switch (rule.kind) {
    case 'token':
      return 'Any valid token.';
    case 'any':
      return `Needs one of: ${rule.permissions.join(', ')}.`;
    case 'all':
      return `Needs all of: ${rule.permissions.join(', ')}.`;
  }
}

/**
 * Step 2: the route group's rule, with `DR-Act-As`. Sets `orgId` to the organization acted as,
 * `actAs` and `routeGroup`, and records the act-as use. 404 for a path no group covers (10.8: a route
 * without a scope is refused), 403 when the token's permissions don't meet the rule.
 */
export function authorize(options: { audit: ActAsAudit; now?: () => Date }): MiddlewareHandler<ApiEnv> {
  const now = options.now ?? (() => new Date());
  return async (c, next) => {
    const caller = c.get('caller');
    const path = c.req.path;
    const group = routeGroupForPath(path);
    if (group === null) throw new ApiProblem(404, 'not_found', 'Not found');
    const method = c.req.method.toUpperCase();
    if (!ROUTE_METHODS.includes(method)) {
      throw new ApiProblem(405, 'method_not_allowed', 'Method not allowed');
    }
    const routeMethod = method as RouteMethod;

    const header = c.req.header(ACT_AS_HEADER);
    const actAs = header !== undefined;
    if (actAs && !IdSchema.safeParse(header).success) {
      throw new ApiProblem(400, 'invalid_act_as', `Invalid ${ACT_AS_HEADER}`, {
        detail: `${ACT_AS_HEADER} must name one organization by its kit ID.`,
      });
    }

    const rule = requiredScope(routeMethod, group, { actAs, path });
    if (!scopeSatisfies(caller.permissions, rule)) {
      throw new ApiProblem(403, 'forbidden', 'Forbidden', {
        detail: actAs ? `${describeRule(rule)} (with ${ACT_AS_HEADER})` : describeRule(rule),
      });
    }

    c.set('routeGroup', group);
    if (actAs && header !== undefined) {
      c.set('actAs', true);
      c.set('orgId', header);
      await options.audit.record({ caller, orgId: header, method: routeMethod, path, group, at: now() });
    }
    await next();
  };
}

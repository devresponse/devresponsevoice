// The auth middleware of every /v1 and /v1/ops route (10.4 "Auth" and "Scopes", 10.8 "Every route
// has auth middleware with a declared scope"). Two steps, with the rate limit between them:
// 1. `authenticate`: a bearer kit token, verified (kit-token.ts), becomes the `caller`.
// 2. `authorize`: the route group of the path (contracts `routeGroupForPath`) and the request's
//    method decide the rule (`requiredScope`), with `DR-Act-As` and the path for the outbound
//    groups' listed writes; the token's permissions must meet it (`scopeSatisfies`).
// The scopes, groups and act-as policies all come from the contracts (`src/permissions.ts`). Once a
// request is answered, the audit log records it when it must (audit.ts).

import {
  ACT_AS_HEADER,
  IdSchema,
  type KitCaller,
  type RouteMethod,
  requiredScope,
  routeGroupForPath,
  type ScopeRule,
  scopeSatisfies,
} from '@devresponse/voice-contracts';
import { createLogger, type Logger } from '@devresponse/voice-core';
import type { MiddlewareHandler } from 'hono';
import type { ApiEnv } from './context.ts';
import { KitTokenError, type KitTokenVerifier } from './kit-token.ts';
import { ApiProblem, fieldError } from './problem.ts';

const ROUTE_METHODS: readonly string[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];

/** `Authorization: Bearer <token>`, or null. */
export function bearerToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = /^Bearer +([^\s]+) *$/i.exec(header);
  return match?.[1] ?? null;
}

const WWW_AUTHENTICATE = 'Bearer realm="devresponse-voice"';

/** Step 1: the bearer kit token becomes `c.var.caller`. 401 without a valid one. */
export function authenticate(options: { verifier: KitTokenVerifier; logger?: Logger }): MiddlewareHandler<ApiEnv> {
  const logger = options.logger ?? createLogger();
  return async (c, next) => {
    const token = bearerToken(c.req.header('authorization'));
    if (token === null) {
      throw new ApiProblem('unauthorized', {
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
      throw new ApiProblem('unauthorized', {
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
 * `actAs` and `routeGroup`. 404 for a path no group covers (10.8: a route without a scope is refused),
 * 403 when the token's permissions don't meet the rule. The audit log records the request once it is
 * answered (audit.ts).
 */
export function authorize(): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    const caller = c.get('caller');
    const path = c.req.path;
    const group = routeGroupForPath(path);
    if (group === null) throw new ApiProblem('not_found');
    const method = c.req.method.toUpperCase();
    if (!ROUTE_METHODS.includes(method)) {
      throw new ApiProblem('not_found');
    }
    const routeMethod = method as RouteMethod;

    const header = c.req.header(ACT_AS_HEADER);
    const actAs = header !== undefined;
    if (actAs && !IdSchema.safeParse(header).success) {
      throw new ApiProblem('invalid_input', {
        detail: `${ACT_AS_HEADER} must name one organization by its kit ID.`,
        errors: [fieldError('headers', [ACT_AS_HEADER.toLowerCase()], 'not an organization ID')],
      });
    }

    const rule = requiredScope(routeMethod, group, { actAs, path });
    if (!scopeSatisfies(caller.permissions, rule)) {
      throw new ApiProblem('not_allowed', {
        detail: actAs ? `${describeRule(rule)} (with ${ACT_AS_HEADER})` : describeRule(rule),
      });
    }

    c.set('routeGroup', group);
    if (actAs && header !== undefined) {
      c.set('actAs', true);
      c.set('orgId', header);
    }
    await next();
  };
}

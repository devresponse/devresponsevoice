// The routes a call reaches, outside /v1 (10.1, 10.3; 10.8: "Only `/v1`, `/hooks`, `/mcp`, `/tools`
// and `/healthz` are routed", and every route is in the OpenAPI document with its auth):
// - `/hooks/...`: the webhooks vendors send (10.1). No token: the handler checks the vendor's
//   signature over the body's exact bytes, with the secret of the credential the route token names.
// - `/mcp` and `/tools/{name}`: the tool server (10.3), with the call token as the bearer (6.3).
//   `callTokenAuth` checks it before the handler runs and puts its claims in `c.var.callToken`.
//
// `defineCallRoute` declares one, as `defineRoute` does a /v1 route. It refuses a request body schema:
// a webhook's signature covers the exact bytes, and a declared JSON body would be parsed and cached by
// the validator before the handler could read them (W1-SETUP and W1-TOOLS read `c.req.arrayBuffer()`
// or `c.req.raw`). The tool server checks each tool's input with the contracts' schemas itself.

import { type CallTokenClaims, ToolNameSchema } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { createRoute, type RouteConfig, z } from '@hono/zod-openapi';
import type { Context, MiddlewareHandler } from 'hono';
import { bearerToken } from './auth.ts';
import { CallTokenError, type CallTokens } from './call-token.ts';
import type { ApiEnv } from './context.ts';
import { ApiProblem, PROBLEM_CONTENT_TYPE, ProblemSchema } from './problem.ts';

/** The security scheme of /mcp and /tools/{name}: the call token (6.3). */
export const CALL_TOKEN_SECURITY_SCHEME = 'callToken';

/**
 * `hook`: a vendor's webhook under /hooks, checked by its signature. `tool`: /mcp or /tools/{name},
 * checked by the call token.
 */
export type CallRouteKind = 'hook' | 'tool';

/** The largest body a call route takes unless it says otherwise (api-kit QUESTIONS.md Q15). */
export const DEFAULT_CALL_ROUTE_BODY_LIMIT_BYTES = 1_000_000;

/** What `defineCallRoute` knows about a route beyond its OpenAPI config. */
export interface CallRouteMeta {
  kind: CallRouteKind;
  method: 'POST';
  /** The OpenAPI path template, such as `/hooks/openai/{routeToken}`. */
  path: string;
  bodyLimitBytes: number;
}

export interface CallRouteOptions {
  kind: CallRouteKind;
  /** Default DEFAULT_CALL_ROUTE_BODY_LIMIT_BYTES. */
  bodyLimitBytes?: number;
}

const META = new WeakMap<object, CallRouteMeta>();

/** The meta `defineCallRoute` recorded for a route, or undefined for a route it didn't make. */
export function callRouteMeta(route: { responses: object }): CallRouteMeta | undefined {
  return META.get(route.responses);
}

const problemContent = { [PROBLEM_CONTENT_TYPE]: { schema: ProblemSchema } };

function problem(description: string) {
  return { description, content: problemContent };
}

/** Whether a path belongs to call routes of this kind. */
export function callRouteKindForPath(path: string): CallRouteKind | null {
  if (path.startsWith('/hooks/')) return 'hook';
  if (path === '/mcp' || path.startsWith('/tools/')) return 'tool';
  return null;
}

/** Declares a webhook or tool route with its auth. Throws at load for a path, method or body it refuses. */
export function defineCallRoute<const R extends RouteConfig>(options: CallRouteOptions, config: R): R {
  const label = `${config.method.toUpperCase()} ${config.path}`;
  if (config.method !== 'post') throw new Error(`${label}: webhooks and tools are POST only (10.1, 10.3)`);
  if (callRouteKindForPath(config.path) !== options.kind) {
    throw new Error(
      `${label}: a ${options.kind} route lives under ${options.kind === 'hook' ? '/hooks/' : '/mcp or /tools/'}`,
    );
  }
  if (config.request?.body !== undefined) {
    throw new Error(
      `${label}: declare no request body; the handler reads the exact bytes, which a signature covers (call-routes.ts)`,
    );
  }
  const bodyLimitBytes = options.bodyLimitBytes ?? DEFAULT_CALL_ROUTE_BODY_LIMIT_BYTES;
  if (!Number.isInteger(bodyLimitBytes) || bodyLimitBytes < 1) {
    throw new Error(`${label}: bodyLimitBytes is a whole number of bytes, at least 1`);
  }
  const responses: RouteConfig['responses'] =
    options.kind === 'hook'
      ? {
          ...config.responses,
          401: problem("The signature is missing or doesn't match the credential's secret."),
          404: problem('No credential has this route token, or the kind is unknown.'),
          413: problem('The body is larger than this webhook takes.'),
          default: problem('Any other error, as problem+json. The vendor retries as its webhooks do.'),
        }
      : {
          ...config.responses,
          401: problem('No call token, or an invalid or expired one.'),
          413: problem('The body is larger than a tool call takes.'),
          default: problem('Any other error, as problem+json.'),
        };
  if (config.request?.params !== undefined) {
    responses[422] ??= problem('A path parameter is malformed; see errors.');
  }
  const declared = createRoute({
    ...config,
    responses,
    security: options.kind === 'hook' ? [] : [{ [CALL_TOKEN_SECURITY_SCHEME]: [] }],
    'x-voice-auth': options.kind === 'hook' ? { kind: 'vendor_signature' } : { kind: 'call_token' },
  } as R);
  META.set(declared.responses, { kind: options.kind, method: 'POST', path: config.path, bodyLimitBytes });
  return declared;
}

/** `{routeToken}` (10.1): names the credential whose secret checks the signature. */
export const RouteTokenParamSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/)
  .meta({ description: "Names the credential whose secret checks the webhook's signature (10.1)." });

/** `{name}` of /tools/{name}: one of the 14 tools (10.3). */
export const ToolNameParamSchema = ToolNameSchema.meta({ description: 'The tool to run (10.3).' });

// The call token on tool routes ----------------------------------------------------------------------

const WWW_AUTHENTICATE = 'Bearer realm="devresponse-voice-tools"';

/**
 * Checks the call token on /mcp and /tools/*: 401 without a valid one, and the claims in
 * `c.var.callToken` with one. With no `tokens` (the server has no CALL_TOKEN_KEYS), every tool request
 * answers 503, so a missing key never lets a request through.
 */
export function callTokenAuth(options: { tokens: CallTokens | null; logger: Logger }): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    if (options.tokens === null) {
      throw new ApiProblem('unavailable', { detail: 'The tool server has no call token keys (CALL_TOKEN_KEYS).' });
    }
    const token = bearerToken(c.req.header('authorization'));
    if (token === null) {
      throw new ApiProblem('unauthorized', {
        detail: "Send the call's token: Authorization: Bearer <call token>.",
        headers: { 'www-authenticate': WWW_AUTHENTICATE },
      });
    }
    let claims: CallTokenClaims;
    try {
      claims = await options.tokens.verify(token);
    } catch (error) {
      if (!(error instanceof CallTokenError)) throw error;
      options.logger.info('call token rejected', { reason: error.reason, path: c.req.path });
      throw new ApiProblem('unauthorized', {
        detail: 'The call token is invalid or has expired.',
        headers: { 'www-authenticate': `${WWW_AUTHENTICATE}, error="invalid_token"` },
      });
    }
    c.set('callToken', claims);
    c.set('orgId', claims.org);
    await next();
  };
}

/** The verified call token's claims, on a tool route. Throws on a route without `callTokenAuth`. */
export function callToken(c: Context<ApiEnv>): CallTokenClaims {
  const claims = c.get('callToken');
  if (claims === undefined) throw new Error('callToken: no call token; the route is not a tool route');
  return claims;
}

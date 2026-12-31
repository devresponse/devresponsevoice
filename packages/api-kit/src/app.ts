// The app factory (20.5 F4): one Hono app for /v1 and /v1/ops, built from the route catalog
// (catalog/) and the routers the domain packages export from their `routes.ts` (AGENTS.md rule 4).
//
// - Every catalog route is in the document whether or not a package implements it yet; one that no
//   router implements answers 501 (20.5 F4: "every /v1 and /v1/ops route declared with full schemas
//   and scopes, returning 501").
// - A router implements a catalog route by passing the catalog's own route object to `.openapi()`,
//   so a handler can't change the route's schema or scope. A router may add a route the catalog
//   lacks only through `defineRoute`, with a scope; anything else is refused when the app is built.
// - Middleware on /v1/*, in order: CORS (the Voice UI's origin only, 10.8), body limit,
//   `authenticate`, `rateLimit`, `authorize` (scopes and DR-Act-As), `auditRequests` (the audit log,
//   once answered), `idempotency`, `etags`.
// - The call routes (call-routes.ts; catalog/calls.ts): /hooks/... for vendors' webhooks, checked by
//   their handlers' signature checks, and /mcp and /tools/{name}, behind `callTokenAuth`. Each has its
//   own body limit, and none has CORS, kit tokens, rate limits, the audit log or idempotency keys: a
//   webhook handler is idempotent on the vendor's event ID (10.1).
// - The public chat routes (public-routes.ts; catalog/chat.ts): /chat/v1/..., for visitors with no kit
//   account, with CORS for every origin and their own body limits. Their handlers limit rates (21.6).
// - The address a printed QR code opens (catalog/qr.ts): /q/{slug}, for anyone, without CORS (22.2).

import { ACT_AS_HEADER } from '@devresponse/voice-contracts';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { OpenAPIHono, type RouteConfig, type z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { auditRequests, loggingRequestAudit, type RequestAudit } from './audit.ts';
import { authenticate, authorize } from './auth.ts';
import { CALL_TOKEN_SECURITY_SCHEME, callRouteMeta, callTokenAuth } from './call-routes.ts';
import type { CallTokens } from './call-token.ts';
import { CALL_ROUTE_CATALOG } from './catalog/calls.ts';
import { CHAT_ROUTE_CATALOG } from './catalog/chat.ts';
import { ROUTE_CATALOG } from './catalog/index.ts';
import { QR_ROUTE_CATALOG } from './catalog/qr.ts';
import { builtinRouter } from './catalog/v1/me.ts';
import type { ApiEnv } from './context.ts';
import { etags } from './etag.ts';
import {
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAYED_HEADER,
  type IdempotencyStore,
  idempotency,
  MemoryIdempotencyStore,
} from './idempotency.ts';
import type { KitTokenVerifier } from './kit-token.ts';
import { planGate } from './plan-gate.ts';
import { ApiProblem, fieldErrors, internalErrorResponse, problemFor, problemResponse } from './problem.ts';
import { CHAT_SESSION_SECURITY_SCHEME, PUBLIC_PATHS, publicCors, publicRouteMeta, QR_PATHS } from './public-routes.ts';
import { MemoryRateLimitStore, type RateLimitPolicy, type RateLimitStore, rateLimit } from './rate-limit.ts';
import { KIT_TOKEN_SECURITY_SCHEME, voiceRouteMeta } from './route.ts';
import type { Services } from './services.ts';

/** The OpenAPI 3.1 document the app serves. */
export type OpenApiDocument = ReturnType<OpenAPIHono['getOpenAPI31Document']>;

/** The document's `info` (10.4 "Schema": OpenAPI 3.1, published at /v1/openapi.json). */
export const OPENAPI_INFO = {
  title: 'DevResponse Voice API',
  version: '1',
  description:
    'The API of DevResponse Voice, version 1 (design 10.4). Every UI, the drv CLI and every integration use it. Authenticate with a DevResponse Kit token for the devresponse-voice audience.',
} as const;

/** QUESTIONS.md Q1. */
export const DEFAULT_RATE_LIMIT: RateLimitPolicy = { limit: 600, windowMs: 60_000 };
/** QUESTIONS.md Q2. */
export const DEFAULT_IDEMPOTENCY_WINDOW_MS = 86_400_000;
/** QUESTIONS.md Q7: the largest JSON body /v1 accepts. Files never pass through the API (10.9). */
export const DEFAULT_BODY_LIMIT_BYTES = 1_000_000;

export interface ApiAppOptions {
  verifier: KitTokenVerifier;
  /** The routers domain packages export from `routes.ts`. */
  routers?: readonly OpenAPIHono<ApiEnv>[];
  rateLimit?: { policy?: RateLimitPolicy; store?: RateLimitStore };
  idempotency?: { windowMs?: number; store?: IdempotencyStore };
  /**
   * Where audited requests go: every write, every `/v1/ops` request and every `DR-Act-As` request,
   * once answered (audit.ts). Default: a log line per request, until W1-API's audit log is wired.
   */
  audit?: RequestAudit;
  logger?: Logger;
  /** The browser origins CORS allows on /v1: the Voice UI's and other products' (QUESTIONS.md Q19). None by default. */
  corsOrigins?: readonly string[];
  bodyLimitBytes?: number;
  /**
   * Checks the call token on /mcp and /tools/{name} (6.3): the same instance the server wires as
   * `callTokens` for call setup to sign with. Absent or null, every tool request answers 503.
   */
  callTokens?: CallTokens | null;
  now?: () => Date;
  /**
   * The process's database, adapters, jobs, clock, logger and other packages' services, which every
   * route handler reads with `services(c)` (AGENTS.md "Services"). apps/server passes the real ones; a
   * package's tests pass fakes. Left out, `services(c)` throws, and the request answers 500.
   */
  services?: Services;
}

export interface ApiApp {
  app: OpenAPIHono<ApiEnv>;
  /** The OpenAPI 3.1 document, as /v1/openapi.json serves it. */
  document(): OpenApiDocument;
  /** `METHOD /path/{template}` of every route a router implements; the rest answer 501. */
  implemented: ReadonlySet<string>;
}

export function routeKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}

/** Answers a request that failed its route's Zod schema as a 422 with field errors (10.9 "Forms"). */
export function validationHook(
  result: { success: true } | { success: false; error: z.ZodError; target: string },
  c: Context,
): Response | undefined {
  if (result.success) return undefined;
  return problemResponse(
    c,
    new ApiProblem('invalid_input', {
      detail: 'The request failed validation; each error names its field.',
      errors: fieldErrors(result.target, result.error),
    }),
  );
}

/** A router for a domain package's `routes.ts`, with the API's validation answer. */
export function createRouter(): OpenAPIHono<ApiEnv> {
  return new OpenAPIHono<ApiEnv>({ defaultHook: validationHook });
}

function notImplemented(): never {
  throw new ApiProblem('not_implemented', {
    detail: 'This endpoint is declared in API version 1; the package that owns it has not shipped its handler yet.',
  });
}

/**
 * The routes a router declares, as `defineRoute`, `defineCallRoute` or `definePublicRoute` objects.
 * Throws for one declared any other way.
 */
function declaredRoutes(router: OpenAPIHono<ApiEnv>): RouteConfig[] {
  const routes: RouteConfig[] = [];
  for (const definition of router.openAPIRegistry.definitions) {
    if (definition.type !== 'route') continue;
    const route = definition.route as RouteConfig;
    if (
      voiceRouteMeta(route) === undefined &&
      callRouteMeta(route) === undefined &&
      publicRouteMeta(route) === undefined
    ) {
      throw new Error(
        `${routeKey(route.method, route.path)} is not declared with defineRoute, defineCallRoute or definePublicRoute, so it has no scope (10.8)`,
      );
    }
    routes.push(route);
  }
  return routes;
}

/**
 * Hono's form of an OpenAPI path: `/hooks/openai/{routeToken}` is `/hooks/openai/:routeToken`. A loop
 * rather than a regular expression, so the time stays linear in the path's length.
 */
export function honoPath(path: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const open = path.indexOf('{', from);
    const close = open === -1 ? -1 : path.indexOf('}', open + 1);
    if (close === -1) return out + path.slice(from);
    // `{}` names no parameter; it stays as it is.
    out +=
      close === open + 1 ? path.slice(from, close + 1) : `${path.slice(from, open)}:${path.slice(open + 1, close)}`;
    from = close + 1;
  }
}

export function createApiApp(options: ApiAppOptions): ApiApp {
  const logger = options.logger ?? createLogger();
  const now = options.now ?? (() => new Date());
  const app = new OpenAPIHono<ApiEnv>({ defaultHook: validationHook });

  app.onError((error, c) => {
    const problem = problemFor(error);
    if (problem !== null) return problemResponse(c, problem);
    logger.error('unhandled error', {
      method: c.req.method,
      path: c.req.path,
      error: (error as Error).stack ?? String(error),
    });
    return internalErrorResponse(c);
  });
  app.notFound((c) => problemResponse(c, new ApiProblem('not_found')));

  const { services } = options;
  if (services !== undefined) {
    for (const path of ['/v1/*', '/hooks/*', '/mcp', '/tools/*', PUBLIC_PATHS, QR_PATHS]) {
      app.use(path, async (c, next) => {
        c.set('services', services);
        await next();
      });
    }
  }

  app.use(PUBLIC_PATHS, publicCors());

  if (options.corsOrigins !== undefined && options.corsOrigins.length > 0) {
    app.use(
      '/v1/*',
      cors({
        origin: [...options.corsOrigins],
        allowMethods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
        allowHeaders: [
          'authorization',
          'content-type',
          IDEMPOTENCY_KEY_HEADER,
          ACT_AS_HEADER,
          'if-match',
          'if-none-match',
          'last-event-id',
          // The Voice UI's live updates send it with GET /v1/events/stream; without it here the browser blocks them.
          'cache-control',
        ],
        exposeHeaders: ['etag', 'location', 'ratelimit', 'ratelimit-policy', 'retry-after', IDEMPOTENT_REPLAYED_HEADER],
        maxAge: 600,
      }),
    );
  }
  app.use(
    '/v1/*',
    bodyLimit({
      maxSize: options.bodyLimitBytes ?? DEFAULT_BODY_LIMIT_BYTES,
      onError: () => {
        throw new ApiProblem('payload_too_large');
      },
    }),
  );
  app.use('/v1/*', authenticate({ verifier: options.verifier, logger }));
  app.use(
    '/v1/*',
    rateLimit({
      policy: options.rateLimit?.policy ?? DEFAULT_RATE_LIMIT,
      store: options.rateLimit?.store ?? new MemoryRateLimitStore(),
      now: () => now().getTime(),
    }),
  );
  app.use('/v1/*', authorize());
  app.use('/v1/*', auditRequests({ audit: options.audit ?? loggingRequestAudit(logger), logger, now }));
  // Before the idempotency keys, so a refusal isn't replayed once the organization has the tier.
  const implemented = new Set<string>();
  for (const route of ROUTE_CATALOG) {
    const feature = voiceRouteMeta(route)?.planFeature ?? null;
    if (feature === null) continue;
    const key = routeKey(route.method, route.path);
    app.on(
      route.method.toUpperCase(),
      honoPath(route.path),
      planGate(feature, () => implemented.has(key)),
    );
  }
  app.use(
    '/v1/*',
    idempotency({
      store: options.idempotency?.store ?? new MemoryIdempotencyStore(),
      windowMs: options.idempotency?.windowMs ?? DEFAULT_IDEMPOTENCY_WINDOW_MS,
      logger,
      now: () => now().getTime(),
    }),
  );
  app.use('/v1/*', etags());
  const toolAuth = callTokenAuth({ tokens: options.callTokens ?? null, logger });
  app.use('/mcp', toolAuth);
  app.use('/tools/*', toolAuth);

  app.openAPIRegistry.registerComponent('securitySchemes', KIT_TOKEN_SECURITY_SCHEME, {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description: 'A DevResponse Kit token for the devresponse-voice audience (Ed25519, at most 15 minutes).',
  });
  app.openAPIRegistry.registerComponent('securitySchemes', CALL_TOKEN_SECURITY_SCHEME, {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'JWT',
    description: "The call's own token (6.3): HS256, for one organization's allowed tools on one call.",
  });

  app.openAPIRegistry.registerComponent('securitySchemes', CHAT_SESSION_SECURITY_SCHEME, {
    type: 'http',
    scheme: 'bearer',
    description: "A visitor's chat session (21.3): random, from POST /chat/v1/sessions, for one conversation.",
  });

  const catalog = new Map<string, RouteConfig>(
    [...ROUTE_CATALOG, ...CALL_ROUTE_CATALOG, ...CHAT_ROUTE_CATALOG, ...QR_ROUTE_CATALOG].map(
      (route) => [routeKey(route.method, route.path), route] as const,
    ),
  );
  let cached: OpenApiDocument | null = null;
  const document = (): OpenApiDocument => {
    cached ??= app.getOpenAPI31Document({ openapi: '3.1.0', info: { ...OPENAPI_INFO } });
    return cached;
  };

  const routers = [builtinRouter(document), ...(options.routers ?? [])];
  /** The body limit of each path outside /v1: the largest of its methods' (a GET has none of its own). */
  const bodyLimits = new Map<string, number>();
  const limitBody = (route: RouteConfig): void => {
    const limit = callRouteMeta(route)?.bodyLimitBytes ?? publicRouteMeta(route)?.bodyLimitBytes;
    if (limit !== undefined) bodyLimits.set(route.path, Math.max(limit, bodyLimits.get(route.path) ?? 0));
  };
  for (const route of catalog.values()) limitBody(route);
  for (const router of routers) {
    for (const route of declaredRoutes(router)) {
      const key = routeKey(route.method, route.path);
      if (implemented.has(key)) throw new Error(`${key} is implemented by two routers`);
      const listed = catalog.get(key);
      if (listed !== undefined && (listed.responses !== route.responses || listed.request !== route.request)) {
        throw new Error(
          `${key} must be implemented with the catalog's own route object, so its schema and scope stay as declared`,
        );
      }
      limitBody(route);
      implemented.add(key);
    }
  }
  // Each call route's and public route's own body limit, before any handler of it is mounted.
  for (const [path, maxSize] of bodyLimits) {
    app.use(
      honoPath(path),
      bodyLimit({
        maxSize,
        onError: () => {
          throw new ApiProblem('payload_too_large');
        },
      }),
    );
  }
  for (const router of routers) app.route('/', router);
  for (const [key, route] of catalog) {
    if (!implemented.has(key)) app.openapi(route, notImplemented);
  }
  return { app, document, implemented };
}

/**
 * The startup check (10.8): every route Hono serves, other than `/healthz` and middleware, must be in
 * the OpenAPI document. Returns the undeclared ones; the server refuses to start when there are any.
 */
export function undeclaredRoutes(
  served: readonly { method: string; path: string }[],
  document: OpenApiDocument,
  exempt: readonly string[] = ['/healthz'],
): string[] {
  const declared = new Set<string>();
  for (const [path, item] of Object.entries(document.paths ?? {})) {
    const served = honoPath(path);
    for (const method of ['get', 'head', 'post', 'put', 'patch', 'delete', 'options', 'trace']) {
      if ((item as Record<string, unknown>)[method] !== undefined) declared.add(routeKey(method, served));
    }
  }
  const out = new Set<string>();
  for (const route of served) {
    if (route.method === 'ALL' || exempt.includes(route.path)) continue;
    const key = routeKey(route.method, route.path);
    // Hono answers HEAD from a GET route.
    if (!declared.has(key) && !(route.method === 'HEAD' && declared.has(routeKey('GET', route.path)))) out.add(key);
  }
  return [...out].sort();
}

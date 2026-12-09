// The composition root's app (design 20.2): the API app from @devresponse/voice-api-kit with the
// discovered routers, the kit token verifier from the configuration, the process's services
// (compose.ts) and /healthz. The edge serves it; the runner serves /healthz only, and the parser its
// own private endpoints besides (main.ts).

import {
  type ApiApp,
  type ApiEnv,
  type ApiEnvValues,
  type CallTokens,
  createApiApp,
  createCallTokens,
  createKitTokenVerifier,
  type JwksFetcher,
  type KitTokenVerifier,
  parseCallTokenKeys,
  type RequestAudit,
  type Services,
  undeclaredRoutes,
} from '@devresponse/voice-api-kit';
import { createLogger, type Logger } from '@devresponse/voice-core';
import type { OpenAPIHono } from '@hono/zod-openapi';
import { Hono } from 'hono';
import type { ServerEnvValues } from './env.ts';
import { currentRuntime, type Role } from './role.ts';

/** What the app reads from the configuration: this package's and the API kit's variables. */
export type AppConfig = ServerEnvValues & ApiEnvValues;

export interface EdgeAppOptions {
  config: AppConfig;
  routers?: readonly OpenAPIHono<ApiEnv>[];
  logger?: Logger;
  /** Replaces the token verifier (tests). */
  verifier?: KitTokenVerifier;
  /** Replaces the JWKS fetch of the default verifier (tests). */
  fetchJwks?: JwksFetcher;
  /** Replaces the call tokens made from CALL_TOKEN_KEYS: the server passes the instance its services sign with. */
  callTokens?: CallTokens;
  /** The process's services (compose.ts), which route handlers read with `services(c)`. Left out, they answer 500. */
  services?: Services;
  /** W1-API's audit log. Left out, the API kit logs a line per audited request. */
  audit?: RequestAudit;
  now?: () => Date;
}

/** The call tokens of this process (6.3), from CALL_TOKEN_KEYS: one instance signs and checks. */
export function callTokensFromConfig(config: Pick<AppConfig, 'CALL_TOKEN_KEYS'>, now?: () => Date): CallTokens {
  return createCallTokens({ keys: parseCallTokenKeys(config.CALL_TOKEN_KEYS), ...(now === undefined ? {} : { now }) });
}

/** `/healthz` (F1): `{"status":"ok","role":...,"runtime":"bun"|"node"}`, for GET and HEAD. */
export function addHealthz(app: Hono, role: Role): void {
  app.get('/healthz', (c) => c.json({ status: 'ok', role, runtime: currentRuntime() }));
}

/** The edge's app: the whole API and /healthz. Throws when a route Hono serves is undeclared (10.8). */
export function buildEdgeApp(options: EdgeAppOptions): ApiApp {
  const logger = options.logger ?? createLogger();
  const verifier =
    options.verifier ??
    createKitTokenVerifier({
      issuer: options.config.KIT_URL,
      operatorOrgId: options.config.VOICE_OPERATOR_ORG_ID ?? null,
      logger,
      ...(options.fetchJwks === undefined ? {} : { fetchJwks: options.fetchJwks }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
  const api = createApiApp({
    verifier,
    routers: options.routers ?? [],
    logger,
    rateLimit: { policy: { limit: options.config.API_RATE_LIMIT_PER_MINUTE, windowMs: 60_000 } },
    idempotency: { windowMs: options.config.API_IDEMPOTENCY_WINDOW_SECONDS * 1000 },
    bodyLimitBytes: options.config.API_BODY_LIMIT_BYTES,
    corsOrigin: options.config.VOICE_UI_ORIGIN ?? null,
    callTokens: options.callTokens ?? callTokensFromConfig(options.config, options.now),
    ...(options.services === undefined ? {} : { services: options.services }),
    ...(options.audit === undefined ? {} : { audit: options.audit }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  addHealthz(api.app as unknown as Hono, 'edge');
  const undeclared = undeclaredRoutes(api.app.routes, api.document());
  if (undeclared.length > 0) {
    throw new Error(
      `Routes served but not in /v1/openapi.json (10.8), so the server won't start:\n  ${undeclared.join('\n  ')}`,
    );
  }
  return api;
}

/** The app of a role without HTTP endpoints of its own yet: /healthz, and problem+json 404 for the rest. */
export function buildHealthOnlyApp(role: Role): Hono {
  const app = new Hono();
  addHealthz(app, role);
  app.notFound((c) =>
    c.body(JSON.stringify({ type: 'about:blank', title: 'Not Found', status: 404 }), 404, {
      'content-type': 'application/problem+json',
    }),
  );
  return app;
}

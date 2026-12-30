// The public routes, for visitors with no kit account: the address a printed QR code opens, /q/{slug}
// (design 22.2), and the public chat's (21.3), under /chat/v1, which the rest of this comment is about. Most take
// no token; the ones of a conversation take the visitor's session token as the bearer, which the
// handler checks (modules/chat/service), because only it can look the token up.
//
// `definePublicRoute` declares one, as `defineRoute` does a /v1 route, so it is in the OpenAPI document
// with its auth (10.8) and refuses a path or method outside the public chat. CORS allows every origin
// without cookies: a widget's allowed websites are enforced by the panel page's `frame-ancestors`, not
// here (21.3). There is no Idempotency-Key and no RateLimit header: a message's own ID stops a second
// send, and the handlers limit rates per visitor, address and conversation (21.6).

import { createRoute, type RouteConfig } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import type { ApiEnv } from './context.ts';
import { PROBLEM_CONTENT_TYPE, ProblemSchema } from './problem.ts';

/** The security scheme of a conversation's routes: the visitor's session token (21.3). */
export const CHAT_SESSION_SECURITY_SCHEME = 'chatSession';

/** Every path of the public chat, as Hono matches it. */
export const PUBLIC_PATHS = '/chat/v1/*';

/** Every path a printed QR code opens (22.2), as Hono matches it. The edge serves it, never the chat role. */
export const QR_PATHS = '/q/*';

/** The largest body a public route takes unless it says otherwise. */
export const DEFAULT_PUBLIC_BODY_LIMIT_BYTES = 16_384;

export interface PublicRouteMeta {
  /** `none`: anyone. `session`: the bearer is a visitor's session token, which the handler checks. */
  auth: 'none' | 'session';
  bodyLimitBytes: number;
}

export interface PublicRouteOptions {
  auth: PublicRouteMeta['auth'];
  /** Default DEFAULT_PUBLIC_BODY_LIMIT_BYTES. */
  bodyLimitBytes?: number;
}

const META = new WeakMap<object, PublicRouteMeta>();

/** The meta `definePublicRoute` recorded for a route, or undefined for a route it didn't make. */
export function publicRouteMeta(route: { responses: object }): PublicRouteMeta | undefined {
  return META.get(route.responses);
}

function problem(description: string) {
  return { description, content: { [PROBLEM_CONTENT_TYPE]: { schema: ProblemSchema } } };
}

/** Declares a public chat route with its auth. Throws at load for a path, method or limit it refuses. */
export function definePublicRoute<const R extends RouteConfig>(options: PublicRouteOptions, config: R): R {
  const label = `${config.method.toUpperCase()} ${config.path}`;
  const qr = config.path.startsWith('/q/');
  if (!qr && !config.path.startsWith('/chat/v1/')) {
    throw new Error(`${label}: a public route lives under /chat/v1/ (21.3) or /q/ (22.2)`);
  }
  if (config.method !== 'get' && (qr || config.method !== 'post')) {
    throw new Error(`${label}: the public chat has only GET and POST (21.3), and a QR code only GET (22.2)`);
  }
  const bodyLimitBytes = options.bodyLimitBytes ?? DEFAULT_PUBLIC_BODY_LIMIT_BYTES;
  if (!Number.isInteger(bodyLimitBytes) || bodyLimitBytes < 1) {
    throw new Error(`${label}: bodyLimitBytes is a whole number of bytes, at least 1`);
  }
  const responses: RouteConfig['responses'] = {
    ...config.responses,
    ...(options.auth === 'session' ? { 401: problem('No session token, or an unknown or expired one.') } : {}),
    ...(config.method === 'post' ? { 413: problem('The body is larger than this endpoint takes.') } : {}),
    429: problem('Too many requests from this visitor; see Retry-After.'),
    default: problem('Any other error, as problem+json.'),
  };
  if (config.request !== undefined) responses[422] ??= problem('The request failed validation; see errors.');
  const declared = createRoute({
    ...config,
    responses,
    security: options.auth === 'session' ? [{ [CHAT_SESSION_SECURITY_SCHEME]: [] }] : [],
    'x-voice-auth': { kind: options.auth === 'session' ? 'chat_session' : 'none' },
  } as R);
  META.set(declared.responses, { auth: options.auth, bodyLimitBytes });
  return declared;
}

/** CORS for the public chat: every origin, no credentials (21.3). */
export function publicCors(): MiddlewareHandler<ApiEnv> {
  return cors({
    origin: '*',
    allowMethods: ['GET', 'HEAD', 'POST'],
    allowHeaders: ['authorization', 'content-type'],
    exposeHeaders: ['retry-after'],
    maxAge: 86_400,
  });
}

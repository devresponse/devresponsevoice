// The audit log's hook (design 8 `audit_log`: "records every write through /v1"; 12 "Operator access":
// "Every /v1/ops call and act-as use is audited and visible to the organization in /v1/audit"; 10.4
// "Act as an organization"). Once a request is authorized and answered, the API hands the hook one
// entry for each write (any method but GET and HEAD), each `/v1/ops` request and each request made
// with `DR-Act-As`, reads included. The answer waits for the hook: when it fails, the client gets a 500
// instead, so nobody reads data as an organization without a trace, and a write's client retries
// (QUESTIONS.md Q6). W1-API implements the hook over `audit_log`; until the server wires that one,
// the default writes a log line.

import {
  isReadMethod,
  type KitCaller,
  type OrgId,
  ROUTE_SCOPES,
  type RouteGroup,
  type RouteMethod,
} from '@devresponse/voice-contracts';
import { createLogger, type Logger } from '@devresponse/voice-core';
import type { MiddlewareHandler } from 'hono';
import type { ApiEnv } from './context.ts';
import { internalErrorResponse } from './problem.ts';

/** One request the audit log keeps. */
export interface AuditedRequest {
  /** The verified token: its user, its organization and the credential it was minted from. */
  caller: KitCaller;
  /**
   * The organization the request worked on: the one `DR-Act-As` named, or the token's own. On
   * `/v1/ops` it is the operator's own organization; the organization a route names is in `params`.
   */
  orgId: OrgId;
  /** The request carried `DR-Act-As` (10.4). */
  actAs: boolean;
  method: RouteMethod;
  /** The request's path, IDs included, never its query string. */
  path: string;
  /** The route that answered, as the catalog writes it, such as `/v1/agents/{id}`; null when none matched. */
  route: string | null;
  /** The route's path parameters, such as `{ id: 'agt_1' }`: IDs and codes, never a name. */
  params: Readonly<Record<string, string>>;
  group: RouteGroup;
  /** The HTTP status answered. */
  status: number;
  /** When the request was answered. */
  at: Date;
}

/** Where audited requests go. */
export interface RequestAudit {
  record(request: AuditedRequest): Promise<void> | void;
}

/** Whether a request is audited: every write, every `/v1/ops` request and every act-as request. */
export function isAudited(request: { method: RouteMethod; group: RouteGroup; actAs: boolean }): boolean {
  return !isReadMethod(request.method) || request.actAs || ROUTE_SCOPES[request.group].api === 'ops';
}

/** The default until the audit log is wired: one `audit` log line per audited request. */
export function loggingRequestAudit(logger: Logger = createLogger()): RequestAudit {
  return {
    record: (request) =>
      logger.info('audit', {
        user: request.caller.userId,
        from_org: request.caller.orgId,
        org: request.orgId,
        act_as: request.actAs,
        source: `${request.caller.source.kind}:${request.caller.source.id}`,
        method: request.method,
        path: request.path,
        group: request.group,
        status: request.status,
      }),
  };
}

/** Hono's `/v1/agents/:id` as the catalog writes it, `/v1/agents/{id}`; null for a middleware's pattern. */
export function catalogPath(honoPath: string): string | null {
  if (honoPath.includes('*')) return null;
  return honoPath.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}');
}

/**
 * Step 3, after `authorize`: hands every audited request to the hook once it is answered, with the
 * status, the route and its parameters. A request `authorize` refused (401, 403, 404) never reaches it.
 */
export function auditRequests(options: {
  audit: RequestAudit;
  logger: Logger;
  now: () => Date;
}): MiddlewareHandler<ApiEnv> {
  return async (c, next) => {
    await next();
    const method = c.req.method.toUpperCase() as RouteMethod;
    const group = c.get('routeGroup');
    const actAs = c.get('actAs') === true;
    if (!isAudited({ method, group, actAs })) return;
    // After `next()`, Hono's request points at the handler that answered: its pattern and parameters.
    const route = catalogPath(c.req.routePath);
    const request: AuditedRequest = {
      caller: c.get('caller'),
      orgId: c.get('orgId'),
      actAs,
      method,
      path: c.req.path,
      route,
      params: route === null ? {} : c.req.param(),
      group,
      status: c.res.status,
      at: options.now(),
    };
    try {
      await options.audit.record(request);
    } catch (error) {
      options.logger.error('audit write failed', {
        method,
        path: request.path,
        status: request.status,
        error: (error as Error).stack ?? String(error),
      });
      const replacement = failedAudit(c.res, internalErrorResponse(c));
      c.res = undefined;
      c.res = replacement;
    }
  };
}

/** Headers that still hold on the 500 that replaces an answer: CORS and the rate limit, never the answer's own. */
function keptOnFailure(name: string): boolean {
  return (
    name.startsWith('access-control-') || name === 'vary' || name.startsWith('ratelimit') || name === 'retry-after'
  );
}

/**
 * The 500 that replaces an answer whose audit failed. Hono's setter would copy every header of the
 * answer onto it (an ETag, a Location), so the response is reset first and only `keptOnFailure`
 * headers are carried over, so a browser can still read the error.
 */
function failedAudit(answered: Response, failure: Response): Response {
  const headers = new Headers(failure.headers);
  for (const [name, value] of answered.headers) if (keptOnFailure(name)) headers.set(name, value);
  return new Response(failure.body, { status: failure.status, headers });
}

// How a /v1 or /v1/ops route is declared (10.8: "Every route is declared through `@hono/zod-openapi`"
// and "Every route has auth middleware with a declared scope"). `defineRoute` takes the route group
// from the contracts (`ROUTE_GROUPS`) beside the usual `createRoute` config and:
// - refuses a path its group doesn't cover, or a method the group has no rule for, when the module
//   loads, so a route can't be declared without a scope;
// - adds what every route of its kind carries: the bearer security, `Idempotency-Key` on a POST,
//   `DR-Act-As` where the group allows it, `If-Match` on a change to one resource, and the
//   problem+json answers;
// - writes the group's rule into the document as `x-voice-scope`, and the permissions a handler
//   checks beyond it as `x-voice-extra-permissions` (brief F4, request 2), so clients and the
//   package that builds the handler both see them.

import {
  ACT_AS_HEADER,
  ROUTE_SCOPES,
  type PlanFeature,
  type RouteGroup,
  type RouteMethod,
  requiredScope,
  routeGroupForPath,
  isReadMethod,
  type ScopeRule,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import { createRoute, type RouteConfig, z } from '@hono/zod-openapi';
import { IDEMPOTENCY_KEY_HEADER } from './idempotency.ts';
import { PROBLEM_CONTENT_TYPE, ProblemSchema } from './problem.ts';

/** The security scheme every route names: the kit's bearer token (10.4 "Auth"). */
export const KIT_TOKEN_SECURITY_SCHEME = 'kitToken';

/**
 * A permission a handler checks beyond the group's rule, with `extraPermissionAllowed` (contracts
 * permissions.ts). `table` names the contracts constant that holds it.
 */
export interface ExtraPermission {
  table:
    | 'UPLOAD_KIND_PERMISSIONS'
    | 'VENDOR_SWITCH_EXTRA_PERMISSIONS'
    | 'APPOINTMENT_FIELD_EXTRA_PERMISSIONS'
    | 'OPS_ORG_CHANGE_EXTRA_PERMISSIONS';
  /** When it applies, in words, such as "`kind` is `knowledge_document`". */
  when: string;
  permission: VoicePermission;
}

/** What `defineRoute` knows about a route beyond its OpenAPI config. */
export interface VoiceRouteMeta {
  group: RouteGroup;
  method: RouteMethod;
  /** The OpenAPI path template, such as `/v1/agents/{id}`. */
  path: string;
  /** The rule without `DR-Act-As`: never null, or `defineRoute` would have refused the route. */
  rule: ScopeRule;
  /** The rule with `DR-Act-As`, or null when the header is refused on this route. */
  actAsRule: ScopeRule | null;
  extraPermissions: readonly ExtraPermission[];
  /** The feature the organization's tier must have, or null (plan-gate.ts). */
  planFeature: PlanFeature | null;
}

const META = new WeakMap<object, VoiceRouteMeta>();

/**
 * The scope `defineRoute` recorded for a route, or undefined for a route it didn't make. Keyed by the
 * route's `responses` object, which `defineRoute` makes anew for each route and which a router's
 * registry keeps by reference when it copies the route.
 */
export function voiceRouteMeta(route: { responses: object }): VoiceRouteMeta | undefined {
  return META.get(route.responses);
}

export interface VoiceRouteOptions {
  group: RouteGroup;
  /** Declares `If-Match` (a change to one resource; etag.ts). */
  ifMatch?: boolean;
  extraPermissions?: readonly ExtraPermission[];
  /**
   * The feature the organization's tier must have (docs/design/billing-design.md, section 3): on what
   * creates, changes or uses it. Never on a GET, a DELETE, or what stops or blocks something.
   */
  planFeature?: PlanFeature;
}

function ruleJson(rule: ScopeRule | null): unknown {
  if (rule === null) return null;
  return rule.kind === 'token' ? { kind: 'token' } : { kind: rule.kind, permissions: [...rule.permissions] };
}

const problemContent = { [PROBLEM_CONTENT_TYPE]: { schema: ProblemSchema } };

function problem(description: string) {
  return { description, content: problemContent };
}

/** Header schemas are matched by lower-case name (Hono reads headers in lower case). */
function headerSchema(config: RouteConfig, extra: Record<string, z.ZodType>): z.ZodObject | undefined {
  const existing = config.request?.headers;
  if (existing !== undefined && !(existing instanceof z.ZodObject)) {
    throw new Error(`${config.method.toUpperCase()} ${config.path}: declare request.headers as one z.object`);
  }
  const shape = { ...(existing?.shape ?? {}), ...extra };
  return Object.keys(shape).length === 0 ? undefined : z.object(shape);
}

/** Declares a route with its scope. Throws at load for a path or method its group doesn't cover. */
export function defineRoute<const R extends RouteConfig>(options: VoiceRouteOptions, config: R): R {
  const method = config.method.toUpperCase() as RouteMethod;
  const label = `${method} ${config.path}`;
  const covering = routeGroupForPath(config.path);
  if (covering !== options.group) {
    throw new Error(
      `${label}: declared in group ${options.group}, but the contracts put its path in ${covering ?? 'no group'}`,
    );
  }
  const rule = requiredScope(method, options.group);
  if (rule === null) {
    throw new Error(`${label}: group ${options.group} has no rule for ${method} (contracts ROUTE_SCOPES)`);
  }
  const scope = ROUTE_SCOPES[options.group];
  const actAsRule = requiredScope(method, options.group, { actAs: true, path: config.path });
  const extraPermissions = options.extraPermissions ?? [];
  const planFeature = options.planFeature ?? null;
  if (planFeature !== null && (isReadMethod(method) || method === 'DELETE')) {
    throw new Error(`${label}: reading and deleting work on every tier, so it names no plan feature`);
  }

  const headers: Record<string, z.ZodType> = {};
  if (method === 'POST') {
    headers[IDEMPOTENCY_KEY_HEADER.toLowerCase()] = z
      .string()
      .min(1)
      .max(255)
      .regex(/^[\x21-\x7E]+$/)
      .meta({
        description: 'Unique per request, such as a UUID. A retry with the same key and body gets the first answer.',
      });
  }
  if (actAsRule !== null) {
    headers[ACT_AS_HEADER.toLowerCase()] = z
      .string()
      .min(1)
      .max(128)
      .optional()
      .meta({ description: 'Operators only: the kit ID of the organization to act as. Every use is audited.' });
  }
  if (options.ifMatch === true) {
    headers['if-match'] = z
      .string()
      .min(1)
      .optional()
      .meta({ description: 'The ETag read before the change. A change made since answers 412.' });
  }

  const responses: RouteConfig['responses'] = {
    ...config.responses,
    401: problem('No token, or an invalid or expired one.'),
    403: problem(
      planFeature === null
        ? 'The token lacks the permissions this request needs.'
        : "The token lacks the permissions this request needs, or the organization's plan lacks the feature (`plan_required`, with the lowest plan that has it).",
    ),
    429: problem('Too many requests from this token source; see Retry-After.'),
    default: problem('Any other error, as problem+json.'),
  };
  if (method === 'POST' || config.request !== undefined || actAsRule !== null) {
    responses[422] ??= problem('The request failed validation, or a header is missing or malformed; see errors.');
  }
  if (method === 'POST') responses[409] ??= problem('A request with this Idempotency-Key is still running.');
  if (options.ifMatch === true) responses[412] ??= problem('If-Match names a version that is no longer current.');

  const declared = createRoute({
    ...config,
    request: { ...config.request, headers: headerSchema(config, headers) },
    responses,
    security: [{ [KIT_TOKEN_SECURITY_SCHEME]: [] }],
    'x-voice-scope': {
      group: options.group,
      rule: ruleJson(rule),
      act_as: scope.actAs,
      act_as_rule: ruleJson(actAsRule),
    },
    ...(extraPermissions.length === 0 ? {} : { 'x-voice-extra-permissions': extraPermissions.map((p) => ({ ...p })) }),
    ...(planFeature === null ? {} : { 'x-voice-plan-feature': planFeature }),
  } as R);
  META.set(declared.responses, {
    group: options.group,
    method,
    path: config.path,
    rule,
    actAsRule,
    extraPermissions,
    planFeature,
  });
  return declared;
}

// Response helpers ----------------------------------------------------------------------------------

/** A JSON answer. */
export function jsonResponse<T extends z.ZodType>(schema: T, description: string) {
  return { description, content: { 'application/json': { schema } } } as const;
}

/** An answer with no body. */
export function emptyResponse(description: string) {
  return { description } as const;
}

/** A 302 to a short-lived signed URL (10.4: recordings, document files). */
export function redirectResponse(description: string) {
  return {
    description,
    headers: z.object({
      location: z.string().meta({ description: 'A signed URL, valid for a few minutes, served as an attachment.' }),
    }),
  } as const;
}

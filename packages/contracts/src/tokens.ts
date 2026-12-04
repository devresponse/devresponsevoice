// The two tokens Voice checks (20.1 row 9):
// - the kit's token on /v1 and /v1/ops (6.4, 10.4, 10.8, 10.9, 12): Ed25519 JWTs that DevResponse
//   Kit mints for the `devresponse-voice` audience. `spec/kit-token.json` is the same contract as
//   plain JSON for the kit's own tests (W1-KIT); test/tokens.test.ts proves the two agree, by
//   comparing that file's schemas with `z.toJSONSchema` of `KIT_TOKEN_SPEC_SCHEMAS`.
// - the call token on /mcp and /tools (6.3, 10.3): an HS256 JWT that Voice mints and checks itself.
//
// Kit-facing JSON is a tolerant reader: unknown claims, parameters and fields are allowed, so either
// side can add one without breaking the other (RFC 7519 4, RFC 6749 3.1). The call token is strict,
// because only Voice writes it.

import { z } from 'zod';
import type { KitUserId, OrgId } from './common.ts';
import { IdSchema } from './common.ts';
import { CALL_TOKEN_LIMITS, KIT_TOKEN_LIMITS } from './constants.ts';
import { VOICE_PERMISSIONS, type VoicePermission } from './permissions.ts';
import { TOOLS, type ToolName, ToolNameSchema } from './tools.ts';

// The kit token: constants ------------------------------------------------------------------------

/** 10.4 "Auth": the audience of every token the kit mints for Voice. Never the kit's own API audience. */
export const KIT_TOKEN_AUDIENCE = 'devresponse-voice';

/** 10.4, 12 "Kit tokens": "Ed25519 only, checked against the kit's JWKS". */
export const KIT_TOKEN_ALGORITHM = 'EdDSA';
/** The only curve kit keys use (12 "Kit tokens"). */
export const KIT_TOKEN_CURVE = 'Ed25519';

/** The kit endpoints Voice and its clients use, on the kit's public origin (10.4, 10.9, 6.4). */
export const KIT_API_PATHS = {
  /** `POST`: mints Voice tokens from a session, an API key or OAuth client credentials (10.9). */
  TOKEN: '/api/v1/auth/token',
  /** `GET`: the public keys tokens are verified with; refetched on an unknown `kid` (12). */
  JWKS: '/api/v1/jwks.json',
  /** `GET`: one organization's name, status and owners, for Voice's organization sync (6.4, 10.9). */
  ORGANIZATION: '/api/v1/organizations/{id}',
} as const;

/** 10.9 "Kit changes": a token request names `resource=<voice>/v1`, Voice's public origin plus this path. */
export const VOICE_RESOURCE_PATH = '/v1';

/** The kit permission Voice's platform OAuth client holds to read organizations (6.4). */
export const KIT_ORGANIZATIONS_SCOPE = 'admin.orgs.read';

// The kit token: claims ---------------------------------------------------------------------------

/**
 * The `scope` claim and parameter: permission keys separated by single spaces, as OAuth writes scopes
 * (RFC 6749 3.3). Empty when the token holds no permission, which still opens `/v1/me` (10.4).
 */
export const KIT_SCOPE_PATTERN = /^(?:[\x21\x23-\x5B\x5D-\x7E]+(?: [\x21\x23-\x5B\x5D-\x7E]+)*)?$/;
export const KitScopeSchema = z
  .string()
  .regex(KIT_SCOPE_PATTERN)
  .describe(
    'Space-separated voice.* permission keys from the kit roles, exact keys only (no wildcards). Voice ignores any other value.',
  );

/**
 * Where a token came from (10.4 "Rate limits": "Per token source (session or credential)"; 8
 * `audit_log`: "the token's source credential"): the user's kit session (Voice UI), a kit API key
 * (CLI, integrations) or an OAuth client's credentials (integrations).
 */
export const KIT_TOKEN_SOURCES = ['session', 'api_key', 'oauth_client'] as const;
export const KitTokenSourceSchema = z.enum(KIT_TOKEN_SOURCES);
export type KitTokenSource = z.infer<typeof KitTokenSourceSchema>;

/** The `cid` claim: `<source>:<id>`, the kit's own claim for the credential a token was minted from. */
export const KIT_TOKEN_SOURCE_PATTERN = /^(?:session|api_key|oauth_client):\S{1,128}$/;

/** The JOSE header of a kit token. */
export const KitTokenHeaderSchema = z.looseObject({
  alg: z.literal(KIT_TOKEN_ALGORITHM).describe('Ed25519 signatures only (12).'),
  kid: z.string().min(1).max(256).describe('Names the JWKS key that signed the token.'),
  typ: z.literal('JWT'),
});
export type KitTokenHeader = z.infer<typeof KitTokenHeaderSchema>;

/**
 * The claims of a kit token for Voice (6.4, 10.4). `exp` minus `iat` is at most
 * `KIT_TOKEN_LIMITS.MAX_LIFETIME_SECONDS`; JSON Schema can't say that, so the JSON spec states it as
 * `max_lifetime_seconds`. Signature, issuer and expiry against the clock are checked by the verifier
 * (F4), not by this schema.
 */
export const KitTokenClaimsSchema = z
  .looseObject({
    iss: z
      .url()
      .describe("The kit's issuer, its public origin. Voice compares it with the issuer it is configured with."),
    sub: IdSchema.describe(
      'The kit user. For an API key or OAuth client, the user the credential belongs to, as the kit sets it today.',
    ),
    aud: z.literal(KIT_TOKEN_AUDIENCE).describe('Exactly devresponse-voice, as a string, never an array.'),
    iat: z.number().int().nonnegative().describe('Issued at, in seconds since the epoch.'),
    exp: z
      .number()
      .int()
      .positive()
      .describe(
        `Expires at, in seconds since the epoch: after iat, and at most ${KIT_TOKEN_LIMITS.MAX_LIFETIME_SECONDS} s after it.`,
      ),
    jti: IdSchema.describe('A unique token ID, for audit.'),
    org: IdSchema.describe('The kit organization the token acts in. Required: a Voice token always names one.'),
    scope: KitScopeSchema,
    cid: z
      .string()
      .regex(KIT_TOKEN_SOURCE_PATTERN)
      .describe('Where the token came from: session:<kit session id>, api_key:<key id> or oauth_client:<client id>.'),
  })
  .superRefine((claims, ctx) => {
    if (claims.exp <= claims.iat) {
      ctx.addIssue({ code: 'custom', path: ['exp'], message: 'exp must be after iat' });
    } else if (claims.exp - claims.iat > KIT_TOKEN_LIMITS.MAX_LIFETIME_SECONDS) {
      ctx.addIssue({
        code: 'custom',
        path: ['exp'],
        message: `a Voice token lives at most ${KIT_TOKEN_LIMITS.MAX_LIFETIME_SECONDS} seconds (10.4)`,
      });
    }
  });
export type KitTokenClaims = z.infer<typeof KitTokenClaimsSchema>;

/**
 * The `voice.*` permissions a `scope` claim grants, once each, in catalog order. Anything else is
 * ignored and grants nothing: another kit scope, an unknown `voice.*` key, or a wildcard such as
 * `voice.*`, which the kit expands before minting a Voice token.
 */
export function parseKitScope(scope: string): VoicePermission[] {
  const listed: ReadonlySet<string> = new Set(scope.split(' '));
  return VOICE_PERMISSIONS.filter((permission) => listed.has(permission));
}

/** The `scope` value for these permissions, once each, in catalog order. */
export function formatKitScope(permissions: readonly VoicePermission[]): string {
  return VOICE_PERMISSIONS.filter((permission) => permissions.includes(permission)).join(' ');
}

/** A token's source credential, from its `cid` claim. */
export interface KitTokenSourceRef {
  kind: KitTokenSource;
  /** The kit's ID of the session, API key or OAuth client. */
  id: string;
}

/** Reads a `cid` claim, or null when it isn't `<source>:<id>`. */
export function parseKitTokenSource(cid: string): KitTokenSourceRef | null {
  if (!KIT_TOKEN_SOURCE_PATTERN.test(cid)) return null;
  const colon = cid.indexOf(':');
  const kind = KitTokenSourceSchema.safeParse(cid.slice(0, colon));
  return kind.success ? { kind: kind.data, id: cid.slice(colon + 1) } : null;
}

/** Who is calling the API, from a verified kit token: what F4 hands to routes and to the audit log (8). */
export interface KitCaller {
  /** The kit user (`sub`). Voice stores kit user IDs only (6.4). */
  userId: KitUserId;
  /** The kit organization the token acts in (`org`). `DR-Act-As` may name another one (10.4). */
  orgId: OrgId;
  permissions: VoicePermission[];
  /** The rate limit key (10.4) and the audit log's source credential (8). */
  source: KitTokenSourceRef;
  /** `jti`. */
  tokenId: string;
  issuedAt: Date;
  /** The events stream closes at this time (10.9 "Auth"). */
  expiresAt: Date;
}

/** Turns claims that `KitTokenClaimsSchema` accepted into the caller. */
export function kitCallerFromClaims(claims: KitTokenClaims): KitCaller {
  const source = parseKitTokenSource(claims.cid);
  if (source === null) throw new TypeError('the token has no valid cid claim; parse it with KitTokenClaimsSchema');
  return {
    userId: claims.sub,
    orgId: claims.org,
    permissions: parseKitScope(claims.scope),
    source,
    tokenId: claims.jti,
    issuedAt: new Date(claims.iat * 1000),
    expiresAt: new Date(claims.exp * 1000),
  };
}

// The kit token: requests and responses ----------------------------------------------------------

/** `resource` (RFC 8707): Voice's public origin followed by `/v1`, with no query, fragment or trailing slash. */
const VoiceResourceSchema = z
  .string()
  .regex(/^https?:\/\/[^\s/?#]+(?:\/[^\s?#]*)?\/v1$/)
  .describe("Voice's API: its public origin followed by /v1. The kit maps it to the devresponse-voice audience.");

const NarrowingScopeSchema = KitScopeSchema.optional().describe(
  "Narrows the token to these permissions; never widens it past the user's or credential's own.",
);

/**
 * 10.9 "Kit changes": "A session grant on the token endpoint, for the kit's own first-party
 * satellites". The Voice UI's server sends the kit session it received from the browser and gets a
 * Voice token back (10.8 "Sign-in for the Voice UI"). Sent as a form or as JSON, like the kit's other grants.
 */
export const KitSessionGrantRequestSchema = z.looseObject({
  grant_type: z.literal('session'),
  session_token: z
    .string()
    .min(1)
    .max(4096)
    .describe("The kit session cookie's value, unchanged, as the browser sent it to the Voice UI."),
  organization_id: IdSchema.describe(
    'The kit organization the token is for. The user must be an active member of it, and it must be active.',
  ),
  resource: VoiceResourceSchema,
  scope: NarrowingScopeSchema,
});
export type KitSessionGrantRequest = z.infer<typeof KitSessionGrantRequestSchema>;

/** 10.4, 10.7: the CLI and integrations exchange a kit API key, with Voice as the resource. */
export const KitApiKeyGrantRequestSchema = z.looseObject({
  grant_type: z.literal('api_key'),
  api_key: z.string().min(1).max(512).describe('A kit API key.'),
  resource: VoiceResourceSchema,
  scope: NarrowingScopeSchema,
});
export type KitApiKeyGrantRequest = z.infer<typeof KitApiKeyGrantRequestSchema>;

/** 10.4: integrations exchange OAuth client credentials, with Voice as the resource. */
export const KitClientCredentialsGrantRequestSchema = z.looseObject({
  grant_type: z.literal('client_credentials'),
  client_id: z.string().min(1).max(256),
  client_secret: z.string().min(1).max(512),
  resource: VoiceResourceSchema,
  scope: NarrowingScopeSchema,
});
export type KitClientCredentialsGrantRequest = z.infer<typeof KitClientCredentialsGrantRequestSchema>;

/** Any request for a Voice token. */
export const KitTokenRequestSchema = z.discriminatedUnion('grant_type', [
  KitSessionGrantRequestSchema,
  KitApiKeyGrantRequestSchema,
  KitClientCredentialsGrantRequestSchema,
]);
export type KitTokenRequest = z.infer<typeof KitTokenRequestSchema>;

/** What the token endpoint returns for every grant, as it does today (RFC 6749 5.1), served with `Cache-Control: no-store`. */
export const KitTokenResponseSchema = z.looseObject({
  access_token: z
    .string()
    .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    .describe('The Voice token: a signed JWT in compact form.'),
  token_type: z.literal('Bearer'),
  expires_in: z
    .number()
    .int()
    .min(1)
    .max(KIT_TOKEN_LIMITS.MAX_LIFETIME_SECONDS)
    .describe('Seconds until exp. The Voice UI repeats the exchange before then (10.8).'),
  scope: KitScopeSchema,
});
export type KitTokenResponse = z.infer<typeof KitTokenResponseSchema>;

// The kit's organizations endpoint (6.4, 10.9) ------------------------------------------------------

/**
 * An organization's status as Voice reads it (6.4). The kit maps its own statuses: `active` stays
 * `active`; `pending`, `suspended` and `archived` are `suspended`, because the organization confers
 * nothing in the kit; `deleted` is an organization the kit deleted. Voice suspends only on an
 * explicit `suspended` or `deleted`, never on a timeout or an error, and purges a deleted
 * organization's data after its retention period.
 */
export const KitOrganizationStatusSchema = z.enum(['active', 'suspended', 'deleted']);
export type KitOrganizationStatus = z.infer<typeof KitOrganizationStatusSchema>;

/** One organization: 10.9 "Kit changes": "`GET /api/v1/organizations/{id}` (name, status, owners)". */
export const KitOrganizationSchema = z.looseObject({
  id: IdSchema.describe("The kit's organization ID, which Voice uses unchanged as org_id."),
  name: z.string().min(1).max(200).describe("The organization's name; for a deleted one, its last name."),
  status: KitOrganizationStatusSchema,
  owners: z
    .array(
      z.looseObject({
        user_id: IdSchema.describe('A kit user ID, the same value a token carries in sub.'),
      }),
    )
    .describe(
      "The organization's owners, who are emailed about credentials (7.5). Emails come from /api/v1/users (6.4).",
    ),
});
export type KitOrganization = z.infer<typeof KitOrganizationSchema>;

/**
 * `GET /api/v1/organizations/{id}`, read with a kit API token (the kit's own audience) from Voice's
 * platform OAuth client holding `admin.orgs.read` (6.4). An organization the kit deleted answers 200
 * with status `deleted`; 404 means an ID the kit never had, which Voice treats as an error.
 */
export const KitOrganizationResponseSchema = z.looseObject({ organization: KitOrganizationSchema });
export type KitOrganizationResponse = z.infer<typeof KitOrganizationResponseSchema>;

// The kit's JWKS -----------------------------------------------------------------------------------

/** One public key. The kit publishes only Ed25519 signing keys: its current key and, while rotating, the previous one. */
export const KitJwkSchema = z.looseObject({
  kty: z.literal('OKP'),
  crv: z.literal(KIT_TOKEN_CURVE),
  x: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .describe('The 32-byte public key, base64url without padding.'),
  kid: z.string().min(1).max(256),
  alg: z.literal(KIT_TOKEN_ALGORITHM),
  use: z.literal('sig'),
});
export type KitJwk = z.infer<typeof KitJwkSchema>;

/** `GET /api/v1/jwks.json`. Empty when the kit mints no tokens. Voice keeps the last-known keys when a refetch fails (6.4). */
export const KitJwksSchema = z.looseObject({ keys: z.array(KitJwkSchema) });
export type KitJwks = z.infer<typeof KitJwksSchema>;

/** The schemas `spec/kit-token.json` publishes under `schemas`, by name. */
export const KIT_TOKEN_SPEC_SCHEMAS = {
  token_header: KitTokenHeaderSchema,
  token_claims: KitTokenClaimsSchema,
  session_grant_request: KitSessionGrantRequestSchema,
  api_key_grant_request: KitApiKeyGrantRequestSchema,
  client_credentials_grant_request: KitClientCredentialsGrantRequestSchema,
  token_response: KitTokenResponseSchema,
  organization_response: KitOrganizationResponseSchema,
  jwks: KitJwksSchema,
} as const;

// The call token (6.3) -------------------------------------------------------------------------------

/**
 * 6.3: "HS256 is deliberate: the same service signs and checks the token, and nothing outside Voice
 * verifies it, so there is no public key to publish."
 */
export const CALL_TOKEN_ALGORITHM = 'HS256';

/** 6.3: "two live keys": `kid` names the one that signed. */
export const CallTokenHeaderSchema = z.strictObject({
  alg: z.literal(CALL_TOKEN_ALGORITHM),
  typ: z.literal('JWT'),
  kid: z.string().min(1).max(64),
});
export type CallTokenHeader = z.infer<typeof CallTokenHeaderSchema>;

const callTokenBase = {
  /** Issued at, in seconds since the epoch. */
  iat: z.number().int().nonnegative(),
  /** The call's limit plus 5 minutes (`callTokenExpiresAt`), in seconds since the epoch. */
  exp: z.number().int().positive(),
  org: IdSchema,
  agent: IdSchema,
  call: IdSchema,
  /** The tools this call may use (10.3), each offered in the call's direction. */
  tools: z.array(ToolNameSchema),
};

/**
 * The claims of a call token (6.3): the organization, agent, call, direction, allowed tools and, on an
 * outbound call only, its task (L-5, 9.2; `CallContext` in common.ts). "A leaked token opens only one
 * organization's allowed tools on one call", and it is revoked when the call ends: the tool server
 * refuses a token whose call has ended, whatever its `exp`.
 */
export const CallTokenClaimsSchema = z
  .discriminatedUnion('direction', [
    z.strictObject({ ...callTokenBase, direction: z.literal('inbound') }),
    z.strictObject({ ...callTokenBase, direction: z.literal('outbound'), task: IdSchema }),
  ])
  .superRefine((claims, ctx) => {
    if (claims.exp <= claims.iat) ctx.addIssue({ code: 'custom', path: ['exp'], message: 'exp must be after iat' });
    const seen = new Set<ToolName>();
    claims.tools.forEach((tool, i) => {
      if (seen.has(tool)) ctx.addIssue({ code: 'custom', path: ['tools', i], message: `${tool} is listed twice` });
      seen.add(tool);
      if (TOOLS[tool][claims.direction] === 'no') {
        ctx.addIssue({
          code: 'custom',
          path: ['tools', i],
          message: `${tool} is not offered on ${claims.direction} calls (10.3)`,
        });
      }
    });
  });
export type CallTokenClaims = z.infer<typeof CallTokenClaimsSchema>;

/** 6.3: a call token "expires at the call's limit plus 5 minutes". */
export function callTokenExpiresAt(callStartedAt: Date, callLimitSeconds: number): Date {
  if (!Number.isFinite(callLimitSeconds) || callLimitSeconds < 0) {
    throw new RangeError('callLimitSeconds must be a finite number of seconds, zero or more');
  }
  const seconds = callLimitSeconds + CALL_TOKEN_LIMITS.EXPIRY_AFTER_CALL_LIMIT_SECONDS;
  return new Date(callStartedAt.getTime() + seconds * 1000);
}

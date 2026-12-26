// Who is calling a connector (design 10.11). An app such as Claude sends the access token the kit gave
// it when a person approved it (kit ADR-0004). That token names the person and the connector, and holds
// no organization and no permission, so it is good for one thing: Voice exchanges it at the kit for a
// Voice token of that person (contracts `spec/kit-token.json` rules 9 and 10), which /v1 then checks as
// it checks every other.
//
// The app's token is verified here first, against the kit's published keys. A made-up token therefore
// never costs the kit a request, whose token endpoint limits how often one address may ask.

import { createHash } from 'node:crypto';
import {
  CONNECTOR_PATHS,
  CONNECTOR_SCOPES,
  type ConnectorKind,
  KIT_API_PATHS,
  KIT_APP_AUTH_PATHS,
  type KitConnectedAppOrganization,
  KitConnectedAppTokenResponseSchema,
  KitOrganizationRequiredSchema,
  VOICE_PERMISSIONS,
  VOICE_RESOURCE_PATH,
  type VoicePermission,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { z } from 'zod';

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface SignInOptions {
  /** The kit's origin, the API kit's `KIT_URL`. */
  kitUrl: string;
  /** Voice's own origin, `VOICE_PUBLIC_ORIGIN`. */
  publicOrigin: string;
  /** Voice's platform client in the kit, the only one that may exchange. */
  clientId: string;
  clientSecret: string;
  logger: Logger;
  fetch?: Fetch;
  now?: () => Date;
}

/** An app's verified token: which approval it comes from is the kit's business. */
export interface AppToken {
  raw: string;
  /** The person's sign-in ID in the kit, and the app's, for the log only. */
  subject: string;
  clientId: string;
  canWrite: boolean;
  /** Milliseconds since 1970. */
  expiresAt: number;
}

/** A Voice token for one organization, and where else the person could work. */
export interface VoiceSession {
  token: string;
  permissions: readonly VoicePermission[];
  organization: KitConnectedAppOrganization;
  organizations: readonly KitConnectedAppOrganization[];
}

export type SessionAnswer =
  | { ok: true; session: VoiceSession }
  /** The person has to name one of these; with none, they can use Voice nowhere. */
  | { ok: false; reason: 'organization_required'; organizations: readonly KitConnectedAppOrganization[] }
  /** The approval ended, or the person or the organization isn't active any more. */
  | { ok: false; reason: 'refused' }
  /** The kit couldn't answer now. */
  | { ok: false; reason: 'unavailable'; retryAfterSeconds: number };

export interface SignIn {
  /** The app's token, or null for anything this connector must refuse. */
  verify(token: string, connector: ConnectorKind): Promise<AppToken | null>;
  /** The person's Voice token, for the organization with this ID or their only one. */
  session(app: AppToken, organizationId?: string): Promise<SessionAnswer>;
}

/** The exact address of a connector: what the app connects to, and the `aud` of its tokens. */
export function connectorUrl(publicOrigin: string, connector: ConnectorKind): string {
  return `${new URL(publicOrigin).origin}${CONNECTOR_PATHS[connector]}`;
}

const CLOCK_SKEW_SECONDS = 30;
const KEYS_REFETCH_INTERVAL_MS = 30_000;
const KIT_TIMEOUT_MS = 5_000;
/** A Voice token is replaced this long before it ends, so none ends while a tool runs. */
const RENEW_MARGIN_MS = 60_000;
/** How long the kit's "name an organization" is remembered. */
const ORGANIZATIONS_MS = 60_000;
/** The most answers kept; the oldest goes first. */
const MAX_KEPT = 5_000;
const MAX_TOKEN_LENGTH = 8_192;

const HeaderSchema = z.looseObject({ alg: z.literal('EdDSA'), kid: z.string().min(1).max(256) });
const ClaimsSchema = z.looseObject({
  iss: z.string(),
  aud: z.union([z.string(), z.tuple([z.string()])]),
  sub: z.string().min(1).max(256),
  client_id: z.string().min(1).max(2048),
  exp: z.number(),
  iat: z.number(),
  scope: z.string().default(''),
});
const KeysSchema = z.looseObject({
  keys: z.array(
    z.looseObject({
      kty: z.string(),
      crv: z.string().optional(),
      x: z.string().optional(),
      kid: z.string().optional(),
    }),
  ),
});

type PublicKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

function json(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function createSignIn(options: SignInOptions): SignIn {
  const doFetch: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const now = () => (options.now?.() ?? new Date()).getTime();
  const { logger } = options;
  const kit = new URL(options.kitUrl).origin;
  const issuer = `${kit}${KIT_APP_AUTH_PATHS.ISSUER}`;

  let keys = new Map<string, PublicKey>();
  let fetchedAt: number | null = null;
  let fetching: Promise<void> | null = null;

  async function refreshKeys(): Promise<void> {
    fetchedAt = now();
    try {
      const res = await doFetch(`${kit}${KIT_APP_AUTH_PATHS.JWKS}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(KIT_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`HTTP ${res.status}`);
      }
      const next = new Map<string, PublicKey>();
      for (const key of KeysSchema.parse(await res.json()).keys) {
        if (key.kty !== 'OKP' || key.crv !== 'Ed25519' || key.x === undefined || key.kid === undefined) continue;
        const jwk = { kty: key.kty, crv: key.crv, x: key.x };
        next.set(key.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, ['verify']));
      }
      keys = next;
    } catch (error) {
      logger.warn('connector: the kit keys for approved apps could not be read; keeping the last ones', {
        error: (error as Error).message,
        keys: keys.size,
      });
    }
  }

  async function keyFor(kid: string): Promise<PublicKey | undefined> {
    const known = keys.get(kid);
    if (known !== undefined) return known;
    if (fetching === null && (fetchedAt === null || now() - fetchedAt >= KEYS_REFETCH_INTERVAL_MS)) {
      fetching = refreshKeys().finally(() => {
        fetching = null;
      });
    }
    if (fetching !== null) await fetching;
    return keys.get(kid);
  }

  /** Answers by app token and organization, never under the token itself. */
  const kept = new Map<string, { until: number; answer: Promise<SessionAnswer> }>();
  const keyOf = (app: AppToken, organizationId = '') =>
    createHash('sha256').update(`${app.raw}\n${organizationId}`).digest('base64url');

  function keep(key: string, until: number, answer: Promise<SessionAnswer>): void {
    kept.delete(key);
    kept.set(key, { until, answer });
    for (const oldest of kept.keys()) {
      if (kept.size <= MAX_KEPT) break;
      kept.delete(oldest);
    }
  }

  async function exchange(app: AppToken, organizationId: string | undefined, key: string): Promise<SessionAnswer> {
    const unavailable = (retryAfterSeconds = 5): SessionAnswer => ({
      ok: false,
      reason: 'unavailable',
      retryAfterSeconds,
    });
    let res: Response;
    let body: unknown;
    try {
      res = await doFetch(`${kit}${KIT_API_PATHS.TOKEN}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
          client_id: options.clientId,
          client_secret: options.clientSecret,
          subject_token: app.raw,
          subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
          resource: `${new URL(options.publicOrigin).origin}${VOICE_RESOURCE_PATH}`,
          ...(organizationId === undefined ? {} : { organization_id: organizationId }),
        }).toString(),
        signal: AbortSignal.timeout(KIT_TIMEOUT_MS),
      });
      body = await res.json().catch(() => null);
    } catch (error) {
      logger.warn('connector: the kit could not be reached for an exchange', { error: (error as Error).name });
      return unavailable();
    }
    if (res.ok) {
      const parsed = KitConnectedAppTokenResponseSchema.safeParse(body);
      if (!parsed.success) {
        logger.error('connector: the kit answered an exchange with something Voice cannot read');
        return unavailable();
      }
      const { access_token, expires_in, scope, organization, organizations } = parsed.data;
      const granted = new Set(scope.split(' '));
      const answer: SessionAnswer = {
        ok: true,
        session: {
          token: access_token,
          permissions: VOICE_PERMISSIONS.filter((permission) => granted.has(permission)),
          organization,
          organizations,
        },
      };
      const until = now() + Math.max(0, expires_in * 1000 - RENEW_MARGIN_MS);
      for (const each of new Set([key, keyOf(app, organization.id)])) keep(each, until, Promise.resolve(answer));
      return answer;
    }
    const required = KitOrganizationRequiredSchema.safeParse(body);
    if (res.status === 400 && required.success) {
      const answer: SessionAnswer = {
        ok: false,
        reason: 'organization_required',
        organizations: required.data.organizations,
      };
      keep(key, now() + ORGANIZATIONS_MS, Promise.resolve(answer));
      return answer;
    }
    const code = z.looseObject({ code: z.string() }).safeParse(body).data?.code;
    if (res.status === 400 && code === 'invalid_grant') return { ok: false, reason: 'refused' };
    const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
    // Anything else is Voice's or the kit's own fault, not the person's: a wrong client secret, a limit, an outage.
    logger.error('connector: the kit refused an exchange', { status: res.status, code: code ?? null });
    return unavailable(Number.isInteger(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 300) : undefined);
  }

  return {
    async verify(token, connector) {
      const parts = token.split('.');
      if (token.length > MAX_TOKEN_LENGTH || parts.length !== 3) return null;
      const [headerPart, claimsPart, signaturePart] = parts as [string, string, string];
      const header = HeaderSchema.safeParse(json(headerPart));
      const claims = ClaimsSchema.safeParse(json(claimsPart));
      if (!header.success || !claims.success) return null;
      const { iss, aud, sub, client_id, exp, iat, scope } = claims.data;
      const seconds = now() / 1000;
      if (iss !== issuer || String(aud) !== connectorUrl(options.publicOrigin, connector)) return null;
      if (exp <= seconds || iat - CLOCK_SKEW_SECONDS > seconds) return null;
      const scopes = scope.split(' ');
      if (!scopes.includes(CONNECTOR_SCOPES.read) && !scopes.includes(CONNECTOR_SCOPES.write)) return null;
      const key = await keyFor(header.data.kid);
      if (key === undefined) return null;
      const signature = new Uint8Array(Buffer.from(signaturePart, 'base64url'));
      const signed = new TextEncoder().encode(`${headerPart}.${claimsPart}`);
      if (signature.length !== 64 || !(await crypto.subtle.verify({ name: 'Ed25519' }, key, signature, signed))) {
        return null;
      }
      return {
        raw: token,
        subject: sub,
        clientId: client_id,
        canWrite: scopes.includes(CONNECTOR_SCOPES.write),
        expiresAt: exp * 1000,
      };
    },
    session(app, organizationId) {
      const key = keyOf(app, organizationId);
      const known = kept.get(key);
      if (known !== undefined && known.until > now()) return known.answer;
      const answer = exchange(app, organizationId, key);
      // Requests that arrive while the kit answers wait for the one exchange.
      keep(key, now() + KIT_TIMEOUT_MS, answer);
      const settled = answer.then((result) => {
        if (!result.ok && result.reason !== 'organization_required') kept.delete(key);
        return result;
      });
      return settled;
    },
  };
}

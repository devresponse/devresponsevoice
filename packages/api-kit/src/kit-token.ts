// Verifies the kit's tokens on /v1 and /v1/ops (10.4 "Auth", 12 "Kit tokens"): Ed25519 JWTs for the
// `devresponse-voice` audience, checked against the kit's JWKS, at most 15 minutes long. The rules
// come from the contracts (`src/tokens.ts`, `spec/kit-token.json` version 3); nothing here
// restates them: the header and claims schemas, the audience, the operator-key rule in
// `kitCallerFromClaims` and the token's source all come from there.
//
// The JWKS is fetched when a token names a key not yet known, at most once per refetch interval,
// and the last keys that were fetched are kept when a refetch fails (20.5 F4; 6.4), so a kit outage
// doesn't sign everyone out while their keys are still the kit's.

import {
  KIT_API_PATHS,
  type KitCaller,
  KitJwksSchema,
  KitTokenClaimsSchema,
  KitTokenHeaderSchema,
  KitTokenRefusedError,
  kitCallerFromClaims,
  type OrgId,
} from '@devresponse/voice-contracts';
import { createLogger, type Logger } from '@devresponse/voice-core';

/** Why a token was refused. Only the log sees the reason; the client gets one 401 `unauthorized` with `error="invalid_token"`. */
export type KitTokenFailure =
  | 'malformed'
  | 'bad_header'
  | 'unknown_key'
  | 'bad_signature'
  | 'bad_claims'
  | 'wrong_issuer'
  | 'expired'
  | 'not_yet_valid'
  | 'refused';

export class KitTokenError extends Error {
  readonly reason: KitTokenFailure;
  constructor(reason: KitTokenFailure, message: string) {
    super(message);
    this.name = 'KitTokenError';
    this.reason = reason;
  }
}

export interface KitTokenVerifier {
  /** The caller, or a `KitTokenError` for any token Voice must refuse. */
  verify(token: string): Promise<KitCaller>;
}

/** Fetches the kit's JWKS document; any value, which is then checked against `KitJwksSchema`. */
export type JwksFetcher = () => Promise<unknown>;

export interface KitTokenVerifierOptions {
  /** The kit's public origin: the `iss` every token must carry, and where the JWKS is (QUESTIONS.md Q61 in contracts). */
  issuer: string;
  /** The kit ID of the operator's own organization, or null (contracts Q204; `kitCallerFromClaims`). */
  operatorOrgId: OrgId | null;
  /** Defaults to a GET of `<issuer>/api/v1/jwks.json`. */
  fetchJwks?: JwksFetcher;
  now?: () => Date;
  /** How far the verifier's clock and the kit's may disagree (QUESTIONS.md Q3). */
  clockSkewSeconds?: number;
  /** The least time between two JWKS fetches, so unknown `kid`s can't make Voice hammer the kit. */
  jwksRefetchIntervalMs?: number;
  logger?: Logger;
}

/** QUESTIONS.md Q3. */
export const DEFAULT_CLOCK_SKEW_SECONDS = 30;
/** QUESTIONS.md Q3. */
export const DEFAULT_JWKS_REFETCH_INTERVAL_MS = 30_000;
/** A JWKS fetch that takes longer than this fails, and the last keys stay. */
export const JWKS_FETCH_TIMEOUT_MS = 5_000;
/** A compact JWT longer than this is refused before any parsing. */
export const MAX_TOKEN_LENGTH = 8_192;

/** A public key the Web Crypto API imported. */
type PublicKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

const SEGMENT = /^[A-Za-z0-9_-]+$/;

function decodeSegment(segment: string): Uint8Array {
  return new Uint8Array(Buffer.from(segment, 'base64url'));
}

function decodeJson(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    throw new KitTokenError('malformed', 'a token segment is not base64url JSON');
  }
}

/** The JWKS URL on the kit's origin. */
export function jwksUrl(issuer: string): string {
  return new URL(KIT_API_PATHS.JWKS, issuer).toString();
}

function httpJwksFetcher(url: string): JwksFetcher {
  return async () => {
    const res = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`the kit's JWKS answered HTTP ${res.status}`);
    }
    return res.json();
  };
}

/** Creates the verifier the API's auth middleware uses. */
export function createKitTokenVerifier(options: KitTokenVerifierOptions): KitTokenVerifier {
  const now = options.now ?? (() => new Date());
  const skew = options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS;
  const refetchMs = options.jwksRefetchIntervalMs ?? DEFAULT_JWKS_REFETCH_INTERVAL_MS;
  const logger = options.logger ?? createLogger();
  const fetchJwks = options.fetchJwks ?? httpJwksFetcher(jwksUrl(options.issuer));

  /** The last keys fetched, by `kid`. Kept when a refetch fails (6.4). */
  let keys = new Map<string, PublicKey>();
  let lastFetchAt: number | null = null;
  let inFlight: Promise<void> | null = null;

  async function refresh(): Promise<void> {
    lastFetchAt = now().getTime();
    try {
      const parsed = KitJwksSchema.safeParse(await fetchJwks());
      if (!parsed.success) throw new Error(`the kit's JWKS is not a valid key set: ${parsed.error.message}`);
      const next = new Map<string, PublicKey>();
      for (const jwk of parsed.data.keys) {
        const key = await crypto.subtle.importKey(
          'jwk',
          { kty: jwk.kty, crv: jwk.crv, x: jwk.x },
          { name: 'Ed25519' },
          false,
          ['verify'],
        );
        next.set(jwk.kid, key);
      }
      keys = next;
    } catch (error) {
      logger.warn('kit JWKS refresh failed; keeping the last-known keys', {
        error: (error as Error).message,
        keys: keys.size,
      });
    }
  }

  async function keyFor(kid: string): Promise<PublicKey | undefined> {
    const known = keys.get(kid);
    if (known !== undefined) return known;
    const due = lastFetchAt === null || now().getTime() - lastFetchAt >= refetchMs;
    if (due && inFlight === null) {
      inFlight = refresh().finally(() => {
        inFlight = null;
      });
    }
    if (inFlight !== null) await inFlight;
    return keys.get(kid);
  }

  return {
    async verify(token: string): Promise<KitCaller> {
      if (token.length > MAX_TOKEN_LENGTH) throw new KitTokenError('malformed', 'the token is too long');
      const parts = token.split('.');
      if (parts.length !== 3 || !parts.every((part) => SEGMENT.test(part))) {
        throw new KitTokenError('malformed', 'not a compact JWT');
      }
      const [headerPart, claimsPart, signaturePart] = parts as [string, string, string];

      const header = KitTokenHeaderSchema.safeParse(decodeJson(headerPart));
      if (!header.success) throw new KitTokenError('bad_header', 'the header is not an Ed25519 JWT header');

      const key = await keyFor(header.data.kid);
      if (key === undefined) throw new KitTokenError('unknown_key', 'no kit key has this kid');

      const signature = decodeSegment(signaturePart);
      const signed = new TextEncoder().encode(`${headerPart}.${claimsPart}`);
      const valid =
        signature.length === 64 && (await crypto.subtle.verify({ name: 'Ed25519' }, key, signature, signed));
      if (!valid) throw new KitTokenError('bad_signature', 'the signature does not verify');

      const claims = KitTokenClaimsSchema.safeParse(decodeJson(claimsPart));
      if (!claims.success) throw new KitTokenError('bad_claims', claims.error.message);
      if (claims.data.iss !== options.issuer)
        throw new KitTokenError('wrong_issuer', 'the token is from another issuer');
      const nowSeconds = Math.floor(now().getTime() / 1000);
      if (claims.data.exp + skew <= nowSeconds) throw new KitTokenError('expired', 'the token has expired');
      if (claims.data.iat - skew > nowSeconds)
        throw new KitTokenError('not_yet_valid', 'the token is issued in the future');

      try {
        return kitCallerFromClaims(claims.data, { operatorOrgId: options.operatorOrgId });
      } catch (error) {
        if (error instanceof KitTokenRefusedError) {
          // The kit minted a token the contract forbids: refuse it whole and say so (brief F4, request 4).
          logger.error('kit token refused', {
            reason: error.reason,
            org: claims.data.org,
            sub: claims.data.sub,
            jti: claims.data.jti,
            cid: claims.data.cid,
          });
          throw new KitTokenError('refused', error.message);
        }
        throw error;
      }
    },
  };
}

// The call token (6.3): an HS256 JWT that call setup mints for each call and the tool server checks on
// every request to /mcp and /tools/{name} (10.3). The same service signs and checks it, so the key is a
// shared secret, with two live keys for rotation: `CALL_TOKEN_KEYS` lists them newest first, the first
// signs, and both verify (runbook.md "Rotating the call token keys").
//
// api-kit implements it because it checks every request's credentials (contracts QUESTIONS.md Q259):
// `callTokenAuth` (call-routes.ts) checks the bearer before a tool route runs, and call setup and the
// dialer mint with `domain(services, 'callTokens').sign(claims)`. The claims are the contracts'
// (`CallTokenClaimsSchema`); signing and checking use only WebCrypto, so Bun and Node agree.
//
// Not checked here: whether the call has ended. 6.3 revokes the token when the call ends, so the tool
// server refuses a token whose call is over, in the transaction that runs the tool.

import { Buffer } from 'node:buffer';
import {
  CALL_TOKEN_ALGORITHM,
  type CallTokenClaims,
  CallTokenClaimsSchema,
  CallTokenHeaderSchema,
  Secret,
} from '@devresponse/voice-contracts';

/** Why a call token was refused. Never says more to the caller than 401; the reason is for the logs. */
export type CallTokenRefusal = 'malformed' | 'unknown_key' | 'bad_signature' | 'expired' | 'invalid_claims';

export class CallTokenError extends Error {
  override readonly name = 'CallTokenError';
  readonly reason: CallTokenRefusal;

  constructor(reason: CallTokenRefusal, message: string) {
    super(message);
    this.reason = reason;
  }
}

/** One signing key. `kid` names it in the token's header, so a token says which key to check it with. */
export interface CallTokenKey {
  kid: string;
  secret: Secret;
}

/** Signs and checks call tokens. One per process, built from `CALL_TOKEN_KEYS`. */
export interface CallTokens {
  /**
   * The token for these claims, signed with the newest key. Claims that break `CallTokenClaimsSchema`
   * (a tool the direction doesn't offer, `exp` before `iat`) throw a TypeError: the caller's bug.
   * Call setup sets `exp` with the contracts' `callTokenExpiresAt` (the call's limit plus 5 minutes).
   */
  sign(claims: CallTokenClaims): Promise<string>;
  /**
   * The claims of a token that one of the keys signed and that hasn't expired, allowing
   * CALL_TOKEN_CLOCK_SKEW_SECONDS between copies' clocks. Throws CallTokenError otherwise.
   */
  verify(token: string): Promise<CallTokenClaims>;
}

/** A key's name: letters, digits, `_` and `-`. */
export const CALL_TOKEN_KID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/**
 * A key's secret: at least 43 base64 or base64url characters, 32 random bytes or more, such as
 * `openssl rand -base64 32` prints. Its text is the HMAC key, as UTF-8.
 */
export const CALL_TOKEN_SECRET_PATTERN = /^[A-Za-z0-9+/_-]{43,512}={0,2}$/;
/** 6.3: "two live keys". */
export const MAX_CALL_TOKEN_KEYS = 2;
/** Longer than any token we sign: tools are at most 14 names. */
export const MAX_CALL_TOKEN_LENGTH = 4_096;
/** The difference allowed between the clock that signed and the one that checks. */
export const CALL_TOKEN_CLOCK_SKEW_SECONDS = 30;

const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** Web Crypto's key type; Node's typings declare `CryptoKey` as a value only. */
type HmacKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
const encoder = new TextEncoder();

/**
 * The keys in `CALL_TOKEN_KEYS`: `kid:secret` pairs separated by commas, newest first, one or two of
 * them, each kid once. Throws a RangeError that names a key by its position only, never by its text: a
 * pair written the wrong way round puts the secret where the kid goes.
 */
export function parseCallTokenKeys(text: string): CallTokenKey[] {
  const entries = text.split(',').map((entry) => entry.trim());
  if (entries.length === 0 || entries.length > MAX_CALL_TOKEN_KEYS || entries.some((entry) => entry === '')) {
    throw new RangeError(`CALL_TOKEN_KEYS lists one or two keys as kid:secret, separated by a comma`);
  }
  const keys: CallTokenKey[] = [];
  entries.forEach((entry, i) => {
    const colon = entry.indexOf(':');
    const kid = colon < 0 ? '' : entry.slice(0, colon);
    const secret = colon < 0 ? '' : entry.slice(colon + 1);
    if (!CALL_TOKEN_KID_PATTERN.test(kid)) {
      throw new RangeError(`CALL_TOKEN_KEYS key ${i + 1}: the kid before ":" is 1 to 64 letters, digits, _ or -`);
    }
    if (!CALL_TOKEN_SECRET_PATTERN.test(secret)) {
      throw new RangeError(
        `CALL_TOKEN_KEYS key ${i + 1}: the secret after ":" is at least 43 base64 characters, such as openssl rand -base64 32 prints`,
      );
    }
    if (keys.some((key) => key.kid === kid)) throw new RangeError('CALL_TOKEN_KEYS names the same kid twice');
    keys.push({ kid, secret: new Secret(secret) });
  });
  return keys;
}

export interface CallTokensOptions {
  /** Newest first: the first signs, every one verifies. One or two (6.3). */
  keys: readonly CallTokenKey[];
  /** Default: the system clock. */
  now?: () => Date;
  /** Default CALL_TOKEN_CLOCK_SKEW_SECONDS. */
  clockSkewSeconds?: number;
}

/** Call tokens with these keys (`CALL_TOKEN_KEYS`, parsed with parseCallTokenKeys). */
export function createCallTokens(options: CallTokensOptions): CallTokens {
  const keys = [...options.keys];
  const signing = keys[0];
  if (signing === undefined || keys.length > MAX_CALL_TOKEN_KEYS) {
    throw new RangeError('Call tokens need one or two keys (6.3)');
  }
  keys.forEach((key, i) => {
    if (!CALL_TOKEN_KID_PATTERN.test(key.kid) || !CALL_TOKEN_SECRET_PATTERN.test(key.secret.reveal())) {
      throw new RangeError(`Call token key ${i + 1}: a kid and a secret as parseCallTokenKeys takes them`);
    }
  });
  if (new Set(keys.map((key) => key.kid)).size !== keys.length) throw new RangeError('Two call token keys share a kid');
  const now = options.now ?? (() => new Date());
  const skew = options.clockSkewSeconds ?? CALL_TOKEN_CLOCK_SKEW_SECONDS;
  const imported = new Map<string, Promise<HmacKey>>();
  const cryptoKey = (key: CallTokenKey): Promise<HmacKey> => {
    let found = imported.get(key.kid);
    if (found === undefined) {
      found = crypto.subtle.importKey(
        'raw',
        encoder.encode(key.secret.reveal()),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign', 'verify'],
      );
      imported.set(key.kid, found);
    }
    return found;
  };

  return {
    async sign(claims) {
      const checked = CallTokenClaimsSchema.safeParse(claims);
      if (!checked.success) {
        throw new TypeError(
          `Call token claims break the contracts: ${checked.error.issues.map((issue) => `${issue.path.join('.') || '(claims)'} ${issue.message}`).join('; ')}`,
        );
      }
      const header = base64url(JSON.stringify({ alg: CALL_TOKEN_ALGORITHM, typ: 'JWT', kid: signing.kid }));
      const payload = base64url(JSON.stringify(checked.data));
      const signed = `${header}.${payload}`;
      const signature = await crypto.subtle.sign('HMAC', await cryptoKey(signing), encoder.encode(signed));
      return `${signed}.${Buffer.from(signature).toString('base64url')}`;
    },

    async verify(token) {
      if (typeof token !== 'string' || token.length > MAX_CALL_TOKEN_LENGTH) {
        throw new CallTokenError('malformed', 'Not a call token');
      }
      const parts = token.split('.');
      const [headerPart, payloadPart, signaturePart] = parts;
      if (
        parts.length !== 3 ||
        headerPart === undefined ||
        payloadPart === undefined ||
        signaturePart === undefined ||
        !parts.every((part) => BASE64URL.test(part))
      ) {
        throw new CallTokenError('malformed', 'Not a compact JWT');
      }
      const header = CallTokenHeaderSchema.safeParse(decodeJson(headerPart));
      if (!header.success) throw new CallTokenError('malformed', 'Not a call token header');
      const key = keys.find((candidate) => candidate.kid === header.data.kid);
      if (key === undefined) throw new CallTokenError('unknown_key', 'Signed with a key that is no longer live');
      const signature = decodeBytes(signaturePart);
      const valid =
        signature !== null &&
        (await crypto.subtle.verify(
          'HMAC',
          await cryptoKey(key),
          signature,
          encoder.encode(`${headerPart}.${payloadPart}`),
        ));
      if (!valid) throw new CallTokenError('bad_signature', 'The signature does not match');
      const claims = CallTokenClaimsSchema.safeParse(decodeJson(payloadPart));
      if (!claims.success) throw new CallTokenError('invalid_claims', 'The claims break the contracts');
      if (claims.data.exp + skew <= Math.floor(now().getTime() / 1000)) {
        throw new CallTokenError('expired', 'The call token has expired');
      }
      return claims.data;
    },
  };
}

function base64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url');
}

/** The bytes of a canonical base64url part, or null: a part that decodes loosely is refused. */
function decodeBytes(part: string): Uint8Array | null {
  const bytes = Buffer.from(part, 'base64url');
  if (bytes.toString('base64url') !== part) return null;
  return new Uint8Array(bytes);
}

/** The JSON a canonical base64url part holds, or undefined. */
function decodeJson(part: string): unknown {
  const bytes = decodeBytes(part);
  if (bytes === null) return undefined;
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

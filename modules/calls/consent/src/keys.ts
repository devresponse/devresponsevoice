// The do-not-call HMAC keys (design 8 `do_not_call`: "HMAC-SHA-256 with a secret key"; contracts
// QUESTIONS.md Q162; briefs QUESTIONS.md Q39). `DO_NOT_CALL_HMAC_KEYS` holds `kid:secret` pairs
// separated by commas, newest first, written as the API kit's `CALL_TOKEN_KEYS` is but with no limit on
// how many. The first key makes every new HMAC; a lookup tries every key. A number is never stored or
// logged in the clear: only its HMAC leaves this file, and the secrets stay in the `Secret` wrapper.

import type { Buffer } from 'node:buffer';
import { createHmac } from 'node:crypto';
import { CALL_TOKEN_KID_PATTERN, CALL_TOKEN_SECRET_PATTERN } from '@devresponse/voice-api-kit';
import { type E164, Secret } from '@devresponse/voice-contracts';

/** One key of `DO_NOT_CALL_HMAC_KEYS`. */
export interface DoNotCallKey {
  /** Stored in `do_not_call.key_id` and `dncl_scrubs.key_id` beside each HMAC it made. */
  kid: string;
  secret: Secret;
}

/** A number's HMAC under one key. */
export interface NumberDigest {
  kid: string;
  /** HMAC-SHA-256 of the E.164 string: 32 bytes. */
  hmac: Buffer;
}

/**
 * The keys in `DO_NOT_CALL_HMAC_KEYS`: `kid:secret` pairs separated by commas, newest first, at least
 * one, each kid once; a kid is 1 to 64 letters, digits, `_` or `-`, a secret at least 43 base64
 * characters (`openssl rand -base64 32`). Throws a RangeError that names a key by its position only,
 * never by its text: a pair written the wrong way round puts the secret where the kid goes.
 */
export function parseDoNotCallKeys(text: string): DoNotCallKey[] {
  const entries = text.split(',').map((entry) => entry.trim());
  if (entries.some((entry) => entry === '')) {
    throw new RangeError('DO_NOT_CALL_HMAC_KEYS lists one or more keys as kid:secret, separated by commas');
  }
  const keys: DoNotCallKey[] = [];
  entries.forEach((entry, i) => {
    const colon = entry.indexOf(':');
    const kid = colon < 0 ? '' : entry.slice(0, colon);
    const secret = colon < 0 ? '' : entry.slice(colon + 1);
    if (!CALL_TOKEN_KID_PATTERN.test(kid)) {
      throw new RangeError(`DO_NOT_CALL_HMAC_KEYS key ${i + 1}: the kid before ":" is 1 to 64 letters, digits, _ or -`);
    }
    if (!CALL_TOKEN_SECRET_PATTERN.test(secret)) {
      throw new RangeError(
        `DO_NOT_CALL_HMAC_KEYS key ${i + 1}: the secret after ":" is at least 43 base64 characters, such as openssl rand -base64 32 prints`,
      );
    }
    if (keys.some((key) => key.kid === kid)) throw new RangeError('DO_NOT_CALL_HMAC_KEYS names the same kid twice');
    keys.push({ kid, secret: new Secret(secret) });
  });
  return keys;
}

/** Checks keys given in code as parseDoNotCallKeys checks the variable: at least one, valid, each kid once. */
export function checkDoNotCallKeys(keys: readonly DoNotCallKey[]): readonly DoNotCallKey[] {
  if (keys.length === 0) throw new RangeError('The do-not-call list needs at least one HMAC key');
  keys.forEach((key, i) => {
    if (!CALL_TOKEN_KID_PATTERN.test(key.kid) || !CALL_TOKEN_SECRET_PATTERN.test(key.secret.reveal())) {
      throw new RangeError(`Do-not-call key ${i + 1}: a kid and a secret as parseDoNotCallKeys takes them`);
    }
  });
  if (new Set(keys.map((key) => key.kid)).size !== keys.length) {
    throw new RangeError('Two do-not-call keys share a kid');
  }
  return keys;
}

/** The number's HMAC under every key, newest first: the first is the one a new row is stored under. */
export function digestsOf(keys: readonly DoNotCallKey[], phone: E164): NumberDigest[] {
  return keys.map((key) => ({
    kid: key.kid,
    hmac: createHmac('sha256', key.secret.reveal()).update(phone, 'utf8').digest(),
  }));
}

/** The kids of the keys, for the purge's count of rows no key can find. */
export function kidsOf(keys: readonly DoNotCallKey[]): string[] {
  return keys.map((key) => key.kid);
}

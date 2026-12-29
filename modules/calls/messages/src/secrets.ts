// How PINs and texted codes are kept (W1-APPT brief: "A code is kept only as a hash, and a PIN only
// as a slow hash"; QUESTIONS.md Q15). Only `node:` APIs, so the same code runs on Bun and Node 24.
//
// - A PIN: scrypt with a random 16-byte salt, stored as `scrypt$<log2 N>$<r>$<p>$<salt>$<hash>`
//   (base64url), so a later cost can be read back from the hash itself.
// - A texted code: SHA-256 over a random salt and the code, as `sha256$<salt>$<hash>`. A code lives
//   only for its call, and the call's attempts and the cap bound guessing, so a fast hash is enough.

import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';

/** scrypt's cost as log2 N: 2^14 with r 8 uses 16 MiB and tens of milliseconds a check. */
export const PIN_HASH_LOG2_N = 14;
const PIN_HASH_R = 8;
const PIN_HASH_P = 1;
const PIN_HASH_BYTES = 32;

function scryptAsync(secret: string, salt: Buffer, log2N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(secret, salt, PIN_HASH_BYTES, { N: 2 ** log2N, r, p, maxmem: 256 * 2 ** log2N * r }, (error, key) => {
      // Bun passes `undefined` for no error, Node `null`.
      if (error) reject(error);
      else resolve(key);
    });
  });
}

/** A slow hash of the PIN, for `contact_pins.pin_hash`. */
export async function hashPin(pin: string, log2N: number = PIN_HASH_LOG2_N): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(pin, salt, log2N, PIN_HASH_R, PIN_HASH_P);
  return ['scrypt', log2N, PIN_HASH_R, PIN_HASH_P, salt.toString('base64url'), key.toString('base64url')].join('$');
}

/** Whether the digits are the PIN the hash was made from; false for a hash it can't read. */
export async function pinMatches(digits: string, stored: string): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || salt === undefined || hash === undefined) return false;
  const [log2N, rounds, lanes] = [Number(n), Number(r), Number(p)];
  const usable = (value: number) => Number.isSafeInteger(value) && value > 0;
  // A cost it can't read, or one far above ours, answers false rather than throwing or stalling.
  if (!usable(log2N) || !usable(rounds) || !usable(lanes) || log2N > 20 || rounds > 32 || lanes > 16) return false;
  const expected = Buffer.from(hash, 'base64url');
  let key: Buffer;
  try {
    key = await scryptAsync(digits, Buffer.from(salt, 'base64url'), log2N, rounds, lanes);
  } catch {
    return false;
  }
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** A new six-digit code, from the system's secure random source. */
export function newTextCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** A code as the caller reads it back, ignoring the spaces and dashes a transcript may add. */
export function spokenCode(code: string): string {
  return code.replace(/[\s-]+/g, '');
}

export function hashCode(code: string): string {
  const salt = randomBytes(16).toString('base64url');
  return `sha256$${salt}$${sha256(salt, spokenCode(code))}`;
}

export function codeMatches(value: string, stored: string): boolean {
  const [kind, salt, hash] = stored.split('$');
  if (kind !== 'sha256' || salt === undefined || hash === undefined) return false;
  const actual = Buffer.from(sha256(salt, spokenCode(value)), 'base64url');
  const expected = Buffer.from(hash, 'base64url');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function sha256(salt: string, code: string): string {
  return createHash('sha256').update(`${salt}:${code}`).digest('base64url');
}

// Webhook signing secrets (design 10.5; brief W1-EVT "Signing secrets"; QUESTIONS.md Q3).
//
// A secret is Standard Webhooks' form, `whsec_` and 32 random bytes in base64, shown once when the
// endpoint is created. It is kept in `webhook_endpoints.secret_ciphertext` as an envelope: a fresh
// 256-bit data key per row encrypts it with AES-256-GCM, and the contracts' KeyWrapper wraps that
// key with the row's ID in its context, as organization credentials are kept (7.5).
//
// Envelope layout, version 1 (all lengths big-endian):
//   1 byte   version (1)
//   2 bytes  key ID length n, then n bytes of the wrapping key's ID (UTF-8)
//   4 bytes  wrapped data key length m, then m bytes of the wrapped data key
//   12 bytes nonce
//   rest     AES-256-GCM ciphertext of the secret (UTF-8), with its 16-byte tag;
//            additional data: `webhook_endpoints:<endpoint id>`

import type { KeyWrapper } from '@devresponse/voice-contracts';

export const SECRET_PREFIX = 'whsec_';
const SECRET_BYTES = 32;
const DATA_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const VERSION = 1;
const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/** The KeyWrapper context of an endpoint's data key: it binds the key to that row. */
export function secretContext(endpointId: string): Record<string, string> {
  return { table: 'webhook_endpoints', id: endpointId };
}

/** A new signing secret. */
export function newSigningSecret(): string {
  return SECRET_PREFIX + Buffer.from(crypto.getRandomValues(new Uint8Array(SECRET_BYTES))).toString('base64');
}

function additionalData(endpointId: string): Uint8Array<ArrayBuffer> {
  return utf8.encode(`webhook_endpoints:${endpointId}`);
}

async function aesKey(raw: Uint8Array) {
  return crypto.subtle.importKey('raw', new Uint8Array(raw), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** Encrypts a secret for one endpoint row. */
export async function sealSecret(wrapper: KeyWrapper, endpointId: string, secret: string): Promise<Uint8Array> {
  const dataKey = crypto.getRandomValues(new Uint8Array(DATA_KEY_BYTES));
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  try {
    const wrapped = await wrapper.wrap(dataKey, secretContext(endpointId));
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: additionalData(endpointId) },
        await aesKey(dataKey),
        utf8.encode(secret),
      ),
    );
    const keyId = utf8.encode(wrapped.keyId);
    if (keyId.length > 0xffff) throw new RangeError('the wrapping key ID is too long');
    const out = new Uint8Array(1 + 2 + keyId.length + 4 + wrapped.ciphertext.length + NONCE_BYTES + sealed.length);
    const view = new DataView(out.buffer);
    let at = 0;
    out[at] = VERSION;
    at += 1;
    view.setUint16(at, keyId.length);
    at += 2;
    out.set(keyId, at);
    at += keyId.length;
    view.setUint32(at, wrapped.ciphertext.length);
    at += 4;
    out.set(wrapped.ciphertext, at);
    at += wrapped.ciphertext.length;
    out.set(nonce, at);
    at += NONCE_BYTES;
    out.set(sealed, at);
    return out;
  } finally {
    dataKey.fill(0);
  }
}

/** Decrypts an endpoint's secret. Throws when the envelope was altered or belongs to another row. */
export async function openSecret(wrapper: KeyWrapper, endpointId: string, envelope: Uint8Array): Promise<string> {
  const bytes = new Uint8Array(envelope);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const malformed = (): Error => new Error('webhook secret envelope is malformed');
  if (bytes.length < 1 + 2 || bytes[0] !== VERSION) throw malformed();
  let at = 1;
  const keyIdLength = view.getUint16(at);
  at += 2;
  if (bytes.length < at + keyIdLength + 4) throw malformed();
  const keyId = fromUtf8.decode(bytes.subarray(at, at + keyIdLength));
  at += keyIdLength;
  const wrappedLength = view.getUint32(at);
  at += 4;
  if (bytes.length < at + wrappedLength + NONCE_BYTES + 16) throw malformed();
  const wrapped = bytes.slice(at, at + wrappedLength);
  at += wrappedLength;
  const nonce = bytes.slice(at, at + NONCE_BYTES);
  at += NONCE_BYTES;
  const sealed = bytes.slice(at);
  const dataKey = await wrapper.unwrap({ keyId, ciphertext: wrapped }, secretContext(endpointId));
  try {
    const opened = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: additionalData(endpointId) },
      await aesKey(dataKey),
      sealed,
    );
    return fromUtf8.decode(opened);
  } finally {
    dataKey.fill(0);
  }
}

/** The last four characters of a secret, which GET shows. */
export function lastFour(secret: string): string {
  return secret.slice(-4);
}

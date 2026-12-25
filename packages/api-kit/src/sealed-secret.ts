// A secret kept in a table's row, such as a webhook's signing secret or a messaging app's key: a fresh
// 256-bit data key per secret encrypts it with AES-256-GCM, and the contracts' KeyWrapper wraps that
// key. Both are bound to the row, so a value copied to another row doesn't open.
//
// Envelope layout, version 1 (all lengths big-endian):
//   1 byte   version (1)
//   2 bytes  key ID length n, then n bytes of the wrapping key's ID (UTF-8)
//   4 bytes  wrapped data key length m, then m bytes of the wrapped data key
//   12 bytes nonce
//   rest     AES-256-GCM ciphertext of the secret (UTF-8), with its 16-byte tag;
//            additional data: `<table>:<id>`

import type { KeyWrapper } from '@devresponse/voice-contracts';

const DATA_KEY_BYTES = 32;
const NONCE_BYTES = 12;
const VERSION = 1;
const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/** The row a secret belongs to. A type rather than an interface, so it is a KeyWrapper context as it is. */
export type SecretRow = { table: string; id: string };

async function aesKey(raw: Uint8Array) {
  return crypto.subtle.importKey('raw', new Uint8Array(raw), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

const boundTo = (row: SecretRow): Uint8Array<ArrayBuffer> => utf8.encode(`${row.table}:${row.id}`);

/** Encrypts a secret for one row. */
export async function sealRowSecret(wrapper: KeyWrapper, row: SecretRow, secret: string): Promise<Uint8Array> {
  const dataKey = crypto.getRandomValues(new Uint8Array(DATA_KEY_BYTES));
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  try {
    const wrapped = await wrapper.wrap(dataKey, { ...row });
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: boundTo(row) },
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

/** Decrypts a row's secret. Throws when the envelope was altered or belongs to another row. */
export async function openRowSecret(wrapper: KeyWrapper, row: SecretRow, envelope: Uint8Array): Promise<string> {
  const bytes = new Uint8Array(envelope);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const malformed = (): Error => new Error('the sealed secret is malformed');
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
  const dataKey = await wrapper.unwrap({ keyId, ciphertext: wrapped }, { ...row });
  try {
    const opened = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: boundTo(row) },
      await aesKey(dataKey),
      sealed,
    );
    return fromUtf8.decode(opened);
  } finally {
    dataKey.fill(0);
  }
}

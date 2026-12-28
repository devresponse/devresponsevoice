// Envelope encryption of a credential row (design 7.5, 12): a fresh 256-bit data key per row seals
// the row's secrets with AES-256-GCM, and the key wrapper (AWS KMS) wraps the data key, bound to the
// row by its context. Web Crypto only, so Bun and Node 24 run the same code.

import type { KeyWrapper, WrappedKey } from '@devresponse/voice-contracts';

export const DATA_KEY_BYTES = 32;
const IV_BYTES = 12;
/** The first byte of every sealed value, so a later format can be told apart. */
const FORMAT = 1;
const utf8 = new TextEncoder();

/** Web Crypto's key type; Node's typings declare `CryptoKey` as a value only. */
export type AesKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** What binds a wrapped data key to its row: the KMS encryption context (7.5). */
export interface RowContext {
  orgId: string;
  credentialId: string;
  version: number;
  vendor: string;
}

/** The context as the key wrapper takes it. A different row's context fails to unwrap. */
export function wrapContext(row: RowContext): Record<string, string> {
  return {
    org_id: row.orgId,
    credential_id: row.credentialId,
    version: String(row.version),
    vendor: row.vendor,
    purpose: 'voice.credentials',
  };
}

/** A fresh random data key. */
export function newDataKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(DATA_KEY_BYTES));
}

export function importDataKey(dataKey: Uint8Array): Promise<AesKey> {
  if (dataKey.length !== DATA_KEY_BYTES) throw new TypeError(`a data key has ${DATA_KEY_BYTES} bytes`);
  return crypto.subtle.importKey('raw', new Uint8Array(dataKey), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/**
 * Seals `plaintext` with the data key. `label` names the field and the row (such as
 * `cred_1#2#secret`) and is authenticated, so a sealed value moved to another field or row fails.
 */
export async function seal(key: AesKey, label: string, plaintext: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8.encode(label) },
    key,
    utf8.encode(plaintext),
  );
  const out = new Uint8Array(1 + IV_BYTES + sealed.byteLength);
  out[0] = FORMAT;
  out.set(iv, 1);
  out.set(new Uint8Array(sealed), 1 + IV_BYTES);
  return out;
}

/** Opens what `seal` made with the same key and label. Throws when either differs or a byte changed. */
export async function open(key: AesKey, label: string, sealed: Uint8Array): Promise<string> {
  if (sealed.length <= 1 + IV_BYTES || sealed[0] !== FORMAT) throw new Error('not a sealed credential value');
  const opened = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: sealed.slice(1, 1 + IV_BYTES), additionalData: utf8.encode(label) },
    key,
    sealed.slice(1 + IV_BYTES),
  );
  return new TextDecoder().decode(opened);
}

/** The label of one sealed field of one row. */
export function fieldLabel(credentialId: string, version: number, field: 'secret' | 'webhook'): string {
  return `${credentialId}#${version}#${field}`;
}

/** Wraps a fresh data key for a row; returns the data key and its wrapped form. */
export async function newRowKey(
  wrapper: KeyWrapper,
  row: RowContext,
): Promise<{ dataKey: Uint8Array; wrapped: WrappedKey }> {
  const dataKey = newDataKey();
  const wrapped = await wrapper.wrap(dataKey, wrapContext(row));
  return { dataKey, wrapped };
}

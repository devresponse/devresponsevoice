// The local key wrapper (design 7.5): a KeyWrapper whose key comes from CREDENTIALS_LOCAL_KEY, for
// development and tests without AWS KMS. It must never run in production: it refuses to be built
// where NODE_ENV is `production`, which the image sets in every deployment (Dockerfile), staging
// included, so only a checkout run by hand or in CI can use it (QUESTIONS.md Q3).
//
// It wraps with AES-256-GCM, the context authenticated as a map, as KMS reads it.

import type { KeyWrapper, WrappedKey } from '@devresponse/voice-contracts';
import { VendorError } from '@devresponse/voice-contracts';
import type { AesKey } from './envelope.ts';

export const LOCAL_WRAPPER_ID = 'local';
const KEY_ID_PREFIX = 'local:';
const IV_BYTES = 12;
const DATA_KEY_BYTES = 32;
const FORMAT = 1;
const utf8 = new TextEncoder();

/** Thrown when the local wrapper is asked for where it must not run. */
export class LocalWrapperRefusedError extends Error {
  override readonly name = 'LocalWrapperRefusedError';
}

export interface LocalKeyWrapperOptions {
  /** The wrapping keys by name, each 32 bytes. Rows name the key that wrapped them. */
  keys: Readonly<Record<string, Uint8Array>>;
  /** The key that wraps new data keys: one of `keys`. */
  current: string;
  /** `process.env.NODE_ENV`, or the env value. `production` refuses. */
  nodeEnv: string | undefined;
}

export class LocalKeyWrapper implements KeyWrapper {
  readonly id = LOCAL_WRAPPER_ID;
  readonly #material = new Map<string, Uint8Array>();
  readonly #keys = new Map<string, Promise<AesKey>>();
  #current: string;

  constructor(options: LocalKeyWrapperOptions) {
    if (options.nodeEnv === 'production') {
      throw new LocalWrapperRefusedError(
        'The local key wrapper never runs in production (NODE_ENV=production): set CREDENTIALS_KEY_WRAPPER=kms',
      );
    }
    for (const [name, key] of Object.entries(options.keys)) this.addKey(name, key);
    if (!this.#material.has(options.current)) throw new TypeError(`LocalKeyWrapper: no key named ${options.current}`);
    this.#current = options.current;
  }

  /** Adds a key, so rows it wrapped can be read. */
  addKey(name: string, key: Uint8Array): void {
    if (key.length !== DATA_KEY_BYTES) throw new TypeError(`LocalKeyWrapper: key ${name} must have 32 bytes`);
    this.#material.set(name, new Uint8Array(key));
  }

  /** Later wraps use this key, which must have been added; rows wrapped before still unwrap. */
  rotateTo(name: string): string {
    if (!this.#material.has(name)) throw new TypeError(`LocalKeyWrapper: no key named ${name}`);
    this.#current = name;
    return `${KEY_ID_PREFIX}${name}`;
  }

  async wrap(dataKey: Uint8Array, context: Readonly<Record<string, string>>): Promise<WrappedKey> {
    if (dataKey.length !== DATA_KEY_BYTES) throw this.#invalid('a data key has 32 bytes');
    const name = this.#current;
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: contextBytes(context) },
      await this.#key(name),
      new Uint8Array(dataKey),
    );
    const ciphertext = new Uint8Array(1 + IV_BYTES + sealed.byteLength);
    ciphertext[0] = FORMAT;
    ciphertext.set(iv, 1);
    ciphertext.set(new Uint8Array(sealed), 1 + IV_BYTES);
    return { keyId: `${KEY_ID_PREFIX}${name}`, ciphertext };
  }

  async unwrap(wrapped: WrappedKey, context: Readonly<Record<string, string>>): Promise<Uint8Array> {
    if (!wrapped.keyId.startsWith(KEY_ID_PREFIX)) throw this.#invalid('not wrapped by the local wrapper');
    const name = wrapped.keyId.slice(KEY_ID_PREFIX.length);
    if (!this.#material.has(name)) throw this.#invalid('the key that wrapped it is not loaded');
    const { ciphertext } = wrapped;
    if (ciphertext.length <= 1 + IV_BYTES || ciphertext[0] !== FORMAT) throw this.#invalid('not a wrapped key');
    try {
      const opened = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: ciphertext.slice(1, 1 + IV_BYTES), additionalData: contextBytes(context) },
        await this.#key(name),
        ciphertext.slice(1 + IV_BYTES),
      );
      return new Uint8Array(opened);
    } catch {
      throw this.#invalid('the ciphertext or its context does not match');
    }
  }

  #key(name: string): Promise<AesKey> {
    let key = this.#keys.get(name);
    if (key === undefined) {
      const material = this.#material.get(name);
      if (material === undefined) return Promise.reject(this.#invalid('unknown key'));
      key = crypto.subtle.importKey('raw', new Uint8Array(material), { name: 'AES-GCM' }, false, [
        'encrypt',
        'decrypt',
      ]);
      this.#keys.set(name, key);
    }
    return key;
  }

  #invalid(message: string): VendorError {
    return new VendorError({ kind: 'invalid_request', adapter: this.id, status: 400, message });
  }
}

/** Builds the local wrapper from CREDENTIALS_LOCAL_KEY (base64), under the key name `env`. */
export function localKeyWrapperFromEnv(values: {
  CREDENTIALS_LOCAL_KEY?: string | undefined;
  NODE_ENV?: string | undefined;
}): LocalKeyWrapper {
  if (values.NODE_ENV === 'production') {
    throw new LocalWrapperRefusedError(
      'The local key wrapper never runs in production (NODE_ENV=production): set CREDENTIALS_KEY_WRAPPER=kms',
    );
  }
  if (values.CREDENTIALS_LOCAL_KEY === undefined) {
    throw new TypeError('CREDENTIALS_KEY_WRAPPER=local needs CREDENTIALS_LOCAL_KEY, 32 random bytes in base64');
  }
  const key = Uint8Array.from(atob(values.CREDENTIALS_LOCAL_KEY), (c) => c.charCodeAt(0));
  return new LocalKeyWrapper({ keys: { env: key }, current: 'env', nodeEnv: values.NODE_ENV });
}

/** The context as KMS reads it: a map, whatever the order of its entries. */
function contextBytes(context: Readonly<Record<string, string>>): Uint8Array<ArrayBuffer> {
  const entries = Object.entries(context).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return utf8.encode(JSON.stringify(entries));
}

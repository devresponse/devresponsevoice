// A local KeyWrapper (7.5): the key management service that wraps each credential row's data key,
// for tests of organization credentials (W1-CRED) without AWS KMS.

import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';
import type { KeyWrapper, WrappedKey } from '../vendors/key-wrapper.ts';

export interface FakeKeyWrapperOptions {
  /** The adapter ID. Default `fake-kms`. */
  id?: string;
  /** The key that wraps new data keys. Default `fake-key-1`. */
  keyId?: string;
}

type WrapperMethod = 'wrap' | 'unwrap';

/** Web Crypto's key type; Node's typings declare `CryptoKey` as a value only. */
type WrappingKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

const VERSION = 1;
const IV_BYTES = 12;
const DATA_KEY_BYTES = 32;
const utf8 = new TextEncoder();

/**
 * Wraps with real AES-256-GCM through Web Crypto, so a wrapped key reveals nothing and any change is
 * caught. Each key ID derives its own key, so a fresh instance (a restarted process) unwraps what an
 * earlier one wrapped, and a rotated key still unwraps old rows. The encryption context is the
 * authenticated data, read as a map: unwrapping with a different context, or a ciphertext that was
 * altered, fails with VendorError `invalid_request`, as KMS's InvalidCiphertextException does
 * (7.5). Data keys are 256 bits (`invalid_request` otherwise). IVs come from a counter: the fake is
 * deterministic and secures nothing.
 *
 * Test controls: `rotateTo`, `wrapCount`, `unwrapCount`, `failNext`, `failAlways`, `recover`.
 */
export class FakeKeyWrapper implements KeyWrapper {
  readonly id: string;
  #keyId: string;
  #ivCounter = 0;
  #wraps = 0;
  #unwraps = 0;
  readonly #keys = new Map<string, Promise<WrappingKey>>();
  readonly #failures = new FailurePlan<WrapperMethod>();

  constructor(options: FakeKeyWrapperOptions = {}) {
    this.id = options.id ?? 'fake-kms';
    this.#keyId = options.keyId ?? 'fake-key-1';
  }

  async wrap(dataKey: Uint8Array, context: Readonly<Record<string, string>>): Promise<WrappedKey> {
    this.#wraps += 1;
    this.#failures.throwIfPlanned(this.id, 'wrap');
    if (dataKey.length !== DATA_KEY_BYTES) throw this.#invalid(`a data key has ${DATA_KEY_BYTES} bytes`);
    const keyId = this.#keyId;
    this.#ivCounter += 1;
    const iv = new Uint8Array(IV_BYTES);
    new DataView(iv.buffer).setBigUint64(IV_BYTES - 8, BigInt(this.#ivCounter));
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: contextBytes(context) },
      await this.#key(keyId),
      new Uint8Array(dataKey),
    );
    const ciphertext = new Uint8Array(1 + IV_BYTES + sealed.byteLength);
    ciphertext[0] = VERSION;
    ciphertext.set(iv, 1);
    ciphertext.set(new Uint8Array(sealed), 1 + IV_BYTES);
    return { keyId, ciphertext };
  }

  async unwrap(wrapped: WrappedKey, context: Readonly<Record<string, string>>): Promise<Uint8Array> {
    this.#unwraps += 1;
    this.#failures.throwIfPlanned(this.id, 'unwrap');
    const { keyId, ciphertext } = wrapped;
    if (ciphertext.length <= 1 + IV_BYTES || ciphertext[0] !== VERSION) throw this.#invalid('not a wrapped key');
    try {
      const opened = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: ciphertext.slice(1, 1 + IV_BYTES), additionalData: contextBytes(context) },
        await this.#key(keyId),
        ciphertext.slice(1 + IV_BYTES),
      );
      return new Uint8Array(opened);
    } catch {
      throw this.#invalid('the ciphertext or its context does not match');
    }
  }

  /** Test control: later wraps use `keyId`; keys wrapped before still unwrap, as after a KMS key rotation. */
  rotateTo(keyId: string): void {
    this.#keyId = keyId;
  }

  /** Test control: how many times `wrap` was called, failed calls included. */
  get wrapCount(): number {
    return this.#wraps;
  }

  /** Test control: how many times `unwrap` was called, failed calls included: the credential cache should keep it low (7.5). */
  get unwrapCount(): number {
    return this.#unwraps;
  }

  /**
   * Test control: the next `times` calls (default 1; of `method` only, when given) throw `failure`:
   * a VendorError of that kind naming this adapter, or the given error itself.
   */
  failNext(
    failure: VendorFailureKind | VendorError = 'unavailable',
    options: { times?: number; method?: WrapperMethod } = {},
  ): void {
    this.#failures.add(failure, options.method, options.times ?? 1);
  }

  /** Test control: every call (of `method` only, when given) throws `failure` until `recover()`. */
  failAlways(failure: VendorFailureKind | VendorError = 'unavailable', options: { method?: WrapperMethod } = {}): void {
    this.#failures.add(failure, options.method, Number.POSITIVE_INFINITY);
  }

  /** Test control: cancels every planned failure. */
  recover(): void {
    this.#failures.clear();
  }

  #key(keyId: string): Promise<WrappingKey> {
    let key = this.#keys.get(keyId);
    if (key === undefined) {
      key = crypto.subtle
        .digest('SHA-256', utf8.encode(`fake-key-wrapper\n${keyId}`))
        .then((material) =>
          crypto.subtle.importKey('raw', material, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
        );
      this.#keys.set(keyId, key);
    }
    return key;
  }

  #invalid(message: string): VendorError {
    return new VendorError({ kind: 'invalid_request', adapter: this.id, status: 400, message });
  }
}

/** The context as KMS reads it: a map, whatever the order of its entries. */
function contextBytes(context: Readonly<Record<string, string>>): Uint8Array<ArrayBuffer> {
  const entries = Object.entries(context).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return utf8.encode(JSON.stringify(entries));
}

/** Planned failures (a test control): the first rule that matches a call throws, until it runs out. */
class FailurePlan<M extends string> {
  #rules: Array<{ failure: VendorFailureKind | VendorError; method: M | undefined; left: number }> = [];

  add(failure: VendorFailureKind | VendorError, method: M | undefined, times: number): void {
    this.#rules.push({ failure, method, left: times });
  }

  clear(): void {
    this.#rules = [];
  }

  throwIfPlanned(adapter: string, method: M): void {
    const rule = this.#rules.find((r) => r.left > 0 && (r.method === undefined || r.method === method));
    if (rule === undefined) return;
    rule.left -= 1;
    if (typeof rule.failure !== 'string') throw rule.failure;
    throw new VendorError({ kind: rule.failure, adapter, message: `injected ${rule.failure} failure in ${method}` });
  }
}

// A deterministic Embedder for tests (10.6; embeddings at 1024 dimensions, 7.1). Like every vendor
// fake it is provisional until phase 0's recorded traffic replaces it (20.1 row 1).
//
// Credentials (7.5; Q17). With a `vendor`, as the OpenAI adapter has, an instance runs on the
// credential it is bound with (CredentialBinding): an organization's, read with `credentialFor` at each
// request; exactly the credential given; or, unbound, the operator's default. With none, as the Cohere
// and Voyage adapters, it ignores the binding and runs on the platform's own key. The account never
// changes the model: every instance embeds alike. One vendor side serves every instance `bound()`
// makes, as one vendor serves every adapter instance: the planned failures, the credentials it refuses,
// and the log of requests, each with the credential it carried. Every version of a credential works
// until the test refuses it (`refuseCredential`), as a revoked key or a disabled project is refused; a
// refused one fails as `auth`, its request logged first, until `acceptCredential` (7.5 "On failure").

import { EMBEDDING_DIMENSIONS } from '../constants.ts';
import type { CredentialRef, CredentialResolver, DefaultCredentialId, Vendor } from '../vendors/credentials.ts';
import { credentialRef } from '../vendors/credentials.ts';
import type { CredentialBinding } from '../vendors/dependency.ts';
import type { Embedder, EmbedOptions } from '../vendors/embedder.ts';
import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';

type EmbedderMethod = 'embed' | 'check';

/** One request the fake vendor side received (a test control): its method, and the credential it carried. */
export interface FakeEmbedderRequest {
  method: EmbedderMethod;
  /** Null for the platform's own key, when the fake has no `vendor`. */
  credential: CredentialRef | null;
}

export interface FakeEmbedderOptions {
  /** The adapter ID. Default `fake`. */
  id?: string;
  /**
   * Default `{id}:hashed-words:1024`. The vectors depend on it, as they do on a real model, so two
   * fingerprints never give comparable vectors (7.6, "Generations").
   */
  fingerprint?: string;
  /**
   * The vendor whose organization credentials it runs on, as the OpenAI adapter's `openai`; null, the
   * default, for one that holds none, as Cohere's and Voyage's (Embedder.vendor; Q17).
   */
  vendor?: Vendor | null;
  /**
   * The credentials (7.5): an instance bound to an organization reads its credential with
   * `credentialFor` at each request, and an unbound one the operator's default with
   * `byId('env:<vendor>')`. A CredentialResolver, such as FakeCredentialResolver, fits. Default: every
   * organization is on the operator's default, `env:<vendor>` at version 1.
   */
  credentials?: Pick<CredentialResolver, 'credentialFor' | 'byId'>;
  /** Whose credential this instance's requests use (CredentialBinding; Q4). Default: the operator's. */
  bind?: CredentialBinding;
}

/** The fake vendor's side, shared by every instance `bound()` makes. */
interface VendorSide {
  calls: Array<{ texts: string[]; inputType: EmbedOptions['inputType'] }>;
  log: FakeEmbedderRequest[];
  failures: FailurePlan<EmbedderMethod>;
  /** The refused credentials, as `id#version`. */
  refused: Set<string>;
  checks: number;
}

/**
 * Embeds each text as a hashed bag of its words (lower-cased NFKC letters and digits), seeded with
 * the fingerprint: EMBEDDING_DIMENSIONS numbers of unit length, the same vector for the same text,
 * and texts that share words closer than texts that don't. A text with no words hashes as a whole.
 * An empty text is refused as `invalid_request`, as OpenAI's API refuses it. `inputType` is recorded
 * and otherwise ignored, as an adapter for a model that embeds documents and queries alike ignores
 * it (Q10).
 *
 * Every call, a check's included, is one request, logged with the credential it carried (see the
 * file's header); a credential of another vendor is refused as `invalid_request` before it reaches
 * the vendor. After the log, a planned failure throws, then a refused credential fails as `auth`.
 * `check` embeds nothing (13.4); it fails only so.
 *
 * Test controls: `bound`, `calls`, `vendorRequests`, `checkCount`, `failNext`, `failAlways`, `recover`,
 * `refuseCredential`, `acceptCredential`.
 */
export class FakeEmbedder implements Embedder {
  readonly id: string;
  readonly vendor: Vendor | null;
  readonly fingerprint: string;
  readonly #credentials: Pick<CredentialResolver, 'credentialFor' | 'byId'> | undefined;
  readonly #binding: CredentialBinding | undefined;
  #side: VendorSide = {
    calls: [],
    log: [],
    failures: new FailurePlan<EmbedderMethod>(),
    refused: new Set(),
    checks: 0,
  };

  constructor(options: FakeEmbedderOptions = {}) {
    this.id = options.id ?? 'fake';
    this.vendor = options.vendor ?? null;
    this.fingerprint = options.fingerprint ?? `${this.id}:hashed-words:${EMBEDDING_DIMENSIONS}`;
    this.#credentials = options.credentials;
    this.#binding = options.bind;
  }

  async embed(texts: string[], options: EmbedOptions = {}): Promise<number[][]> {
    const credential = await this.#credential();
    this.#side.calls.push({ texts: [...texts], inputType: options.inputType });
    this.#side.log.push({ method: 'embed', credential });
    this.#side.failures.throwIfPlanned(this.id, 'embed');
    this.#throwIfRefused(credential);
    if (texts.some((text) => text.length === 0)) {
      throw new VendorError({
        kind: 'invalid_request',
        adapter: this.id,
        status: 400,
        message: 'an empty text has nothing to embed',
      });
    }
    return texts.map((text) => hashedBagOfWords(text, this.fingerprint));
  }

  async check(): Promise<void> {
    this.#side.checks += 1;
    const credential = await this.#credential();
    this.#side.log.push({ method: 'check', credential });
    this.#side.failures.throwIfPlanned(this.id, 'check');
    this.#throwIfRefused(credential);
  }

  /**
   * Test control: this embedder as the adapter lookup returns it for `binding` (CredentialBinding;
   * Q4), with the same id, vendor, fingerprint and credentials, over the same vendor side.
   */
  bound(binding?: CredentialBinding): FakeEmbedder {
    const instance = new FakeEmbedder({
      id: this.id,
      fingerprint: this.fingerprint,
      vendor: this.vendor,
      ...(this.#credentials === undefined ? {} : { credentials: this.#credentials }),
      ...(binding === undefined ? {} : { bind: binding }),
    });
    instance.#side = this.#side;
    return instance;
  }

  /** Test control: every call to `embed`, oldest first, including calls that failed. */
  get calls(): Array<{ texts: string[]; inputType: EmbedOptions['inputType'] }> {
    return this.#side.calls.map((call) => ({ texts: [...call.texts], inputType: call.inputType }));
  }

  /** Test control: every request the vendor side received, checks included, oldest first, with the credential it carried. */
  get vendorRequests(): FakeEmbedderRequest[] {
    return this.#side.log.map((entry) => ({
      method: entry.method,
      credential: entry.credential === null ? null : { ...entry.credential },
    }));
  }

  /** Test control: how many times `check` was called, failed calls included (13.4). */
  get checkCount(): number {
    return this.#side.checks;
  }

  /**
   * Test control: the next `times` calls (default 1; of `method` only, when given) throw `failure`:
   * a VendorError of that kind naming this adapter, or the given error itself.
   */
  failNext(
    failure: VendorFailureKind | VendorError = 'unavailable',
    options: { times?: number; method?: EmbedderMethod } = {},
  ): void {
    this.#side.failures.add(failure, options.method, options.times ?? 1);
  }

  /** Test control: every call (of `method` only, when given) throws `failure` until `recover()`. */
  failAlways(
    failure: VendorFailureKind | VendorError = 'unavailable',
    options: { method?: EmbedderMethod } = {},
  ): void {
    this.#side.failures.add(failure, options.method, Number.POSITIVE_INFINITY);
  }

  /** Test control: cancels every planned failure. Refused credentials stay refused. */
  recover(): void {
    this.#side.failures.clear();
  }

  /**
   * Test control: the vendor refuses this credential, at this version, from now on: every request that
   * carries it, a check's included, is logged and fails as `auth` (7.5 "On failure"). Other versions
   * and other credentials keep working.
   */
  refuseCredential(credential: CredentialRef): void {
    this.#side.refused.add(refusalKey(credential));
  }

  /** Test control: the vendor accepts this credential, at this version, again, as once its owner sets the account right. */
  acceptCredential(credential: CredentialRef): void {
    this.#side.refused.delete(refusalKey(credential));
  }

  #throwIfRefused(credential: CredentialRef | null): void {
    if (credential === null || !this.#side.refused.has(refusalKey(credential))) return;
    throw new VendorError({
      kind: 'auth',
      adapter: this.id,
      status: 401,
      message: `the vendor refused ${credential.id} at version ${credential.version}`,
    });
  }

  /** The credential this instance's next request carries (7.5): null when the fake has no vendor. */
  async #credential(): Promise<CredentialRef | null> {
    const vendor = this.vendor;
    if (vendor === null) return null;
    const binding = this.#binding;
    if (binding !== undefined && 'credential' in binding) {
      if (binding.credential.vendor !== vendor) {
        throw new VendorError({
          kind: 'invalid_request',
          adapter: this.id,
          message: `a ${binding.credential.vendor} credential can't be used at ${vendor}`,
        });
      }
      return credentialRef(binding.credential);
    }
    if (binding !== undefined && this.#credentials !== undefined) {
      return credentialRef(await this.#credentials.credentialFor(binding.orgId, vendor));
    }
    const id: DefaultCredentialId = `env:${vendor}`;
    if (this.#credentials === undefined) return { id, version: 1 };
    const fallback = await this.#credentials.byId(id);
    if (fallback === null) throw new Error(`the credentials hold no operator default ${id}`);
    return credentialRef(fallback);
  }
}

function refusalKey(credential: CredentialRef): string {
  return `${credential.id}#${credential.version}`;
}

const WORD = /[\p{L}\p{N}]+/gu;

function hashedBagOfWords(text: string, seed: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const words = text.normalize('NFKC').toLowerCase().match(WORD) ?? [];
  for (const term of words.length > 0 ? words : [text]) {
    const hash = hash32(`${seed}\u0000${term}`);
    const index = hash % EMBEDDING_DIMENSIONS;
    vector[index] = (vector[index] ?? 0) + (hash & 0x80000000 ? -1 : 1);
  }
  let norm = Math.hypot(...vector);
  if (norm === 0) {
    // Every word cancelled out in a shared bucket: fall back to the whole text, which can't cancel.
    vector[hash32(`${seed}\u0001${text}`) % EMBEDDING_DIMENSIONS] = 1;
    norm = 1;
  }
  return vector.map((value) => value / norm);
}

/** FNV-1a, finished with murmur3's mixer so that every bit depends on the whole input. */
function hash32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
  return (hash ^ (hash >>> 16)) >>> 0;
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

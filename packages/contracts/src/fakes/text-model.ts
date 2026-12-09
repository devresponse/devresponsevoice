// A scripted TextModel for tests (10.6; LLM jobs such as call summaries, 7.1). Like every vendor
// fake it is provisional until phase 0's recorded traffic replaces it (20.1 row 1).
//
// Credentials (7.5; Q17). With a `vendor`, as the OpenAI adapter has, an instance runs on the
// credential it is bound with (CredentialBinding): an organization's, read with `credentialFor` at each
// request; exactly the credential given; or, unbound, the operator's default. With none, as Anthropic's
// adapter, it ignores the binding and runs on the platform's own key. One vendor side serves every
// instance `bound()` makes, as one vendor serves every adapter instance: the queued replies, the planned
// failures, the credentials it refuses, and the log of requests, each with the credential it carried.
// Every version of a credential works until the test refuses it (`refuseCredential`), as a revoked key
// or a disabled project is refused; a refused one fails as `auth`, its request logged first, until
// `acceptCredential` (7.5 "On failure").

import type { CredentialRef, CredentialResolver, DefaultCredentialId, Vendor } from '../vendors/credentials.ts';
import { credentialRef } from '../vendors/credentials.ts';
import type { CredentialBinding } from '../vendors/dependency.ts';
import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';
import type { TextModel, TextRequest } from '../vendors/text-model.ts';

type TextModelMethod = 'complete' | 'check';

/** One scripted answer: the text itself, or a function of the request that makes it. */
export type FakeTextReply = string | ((request: TextRequest) => string | Promise<string>);

/** One request the fake vendor side received (a test control). */
export interface FakeTextModelRequest {
  method: TextModelMethod;
  /** The credential it carried; null for the platform's own key, when the fake has no `vendor`. */
  credential: CredentialRef | null;
  /** The completion asked for; null for a check. */
  request: TextRequest | null;
}

export interface FakeTextModelOptions {
  /** The adapter ID. Default `fake`. */
  id?: string;
  /**
   * The vendor whose organization credentials it runs on, as the OpenAI adapter's `openai`; null, the
   * default, for one that holds none, as Anthropic's (TextModel.vendor; Q17).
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
  /**
   * Answers a request when no scripted reply is queued. Default: `{}` when the request asks for
   * `json`, otherwise `fake reply to {purpose}`.
   */
  respond?: (request: TextRequest) => string | Promise<string>;
}

/** The fake vendor's side, shared by every instance `bound()` makes. */
interface VendorSide {
  respond: (request: TextRequest) => string | Promise<string>;
  queue: FakeTextReply[];
  log: FakeTextModelRequest[];
  failures: FailurePlan<TextModelMethod>;
  /** The refused credentials, as `id#version`. */
  refused: Set<string>;
  checks: number;
}

/**
 * Answers with scripted replies, in order, then with its responder. It refuses a request the
 * vendors would refuse (`invalid_request`): an empty prompt, `maxOutputTokens` below 1 or a
 * `timeoutMs` that isn't positive. It doesn't cut replies at `maxOutputTokens`.
 *
 * Every request, a check's included, is logged with the credential it carried (see the file's
 * header); a credential of another vendor is refused as `invalid_request` before it reaches the
 * vendor. After the log, a planned failure throws, then a refused credential fails as `auth`.
 * `check` asks the model nothing (13.4); it fails only so.
 *
 * Test controls: `bound`, `reply`, `respondWith`, `requests`, `vendorRequests`, `checkCount`,
 * `failNext`, `failAlways`, `recover`, `refuseCredential`, `acceptCredential`.
 */
export class FakeTextModel implements TextModel {
  readonly id: string;
  readonly vendor: Vendor | null;
  readonly #credentials: Pick<CredentialResolver, 'credentialFor' | 'byId'> | undefined;
  readonly #binding: CredentialBinding | undefined;
  #side: VendorSide;

  constructor(options: FakeTextModelOptions = {}) {
    this.id = options.id ?? 'fake';
    this.vendor = options.vendor ?? null;
    this.#credentials = options.credentials;
    this.#binding = options.bind;
    this.#side = {
      respond: options.respond ?? defaultReply,
      queue: [],
      log: [],
      failures: new FailurePlan<TextModelMethod>(),
      refused: new Set(),
      checks: 0,
    };
  }

  async complete(request: TextRequest): Promise<string> {
    const credential = await this.#credential();
    this.#side.log.push({ method: 'complete', credential, request: { ...request } });
    this.#side.failures.throwIfPlanned(this.id, 'complete');
    this.#throwIfRefused(credential);
    const problem = requestProblem(request);
    if (problem !== null) {
      throw new VendorError({ kind: 'invalid_request', adapter: this.id, status: 400, message: problem });
    }
    const next = this.#side.queue.shift();
    if (next === undefined) return await this.#side.respond(request);
    return typeof next === 'string' ? next : await next(request);
  }

  async check(): Promise<void> {
    this.#side.checks += 1;
    const credential = await this.#credential();
    this.#side.log.push({ method: 'check', credential, request: null });
    this.#side.failures.throwIfPlanned(this.id, 'check');
    this.#throwIfRefused(credential);
  }

  /**
   * Test control: this model as the adapter lookup returns it for `binding` (CredentialBinding; Q4),
   * with the same id, vendor and credentials, over the same vendor side.
   */
  bound(binding?: CredentialBinding): FakeTextModel {
    const instance = new FakeTextModel({
      id: this.id,
      vendor: this.vendor,
      ...(this.#credentials === undefined ? {} : { credentials: this.#credentials }),
      ...(binding === undefined ? {} : { bind: binding }),
    });
    instance.#side = this.#side;
    return instance;
  }

  /** Test control: queues replies, used one per call in order before the responder. */
  reply(...replies: FakeTextReply[]): void {
    this.#side.queue.push(...replies);
  }

  /** Test control: replaces the responder used when no reply is queued. */
  respondWith(respond: (request: TextRequest) => string | Promise<string>): void {
    this.#side.respond = respond;
  }

  /** Test control: every request `complete` received, oldest first, including those that failed. */
  get requests(): TextRequest[] {
    return this.#side.log.flatMap((entry) => (entry.request === null ? [] : [{ ...entry.request }]));
  }

  /** Test control: every request the vendor side received, checks included, oldest first, with the credential it carried. */
  get vendorRequests(): FakeTextModelRequest[] {
    return this.#side.log.map((entry) => ({
      method: entry.method,
      credential: entry.credential === null ? null : { ...entry.credential },
      request: entry.request === null ? null : { ...entry.request },
    }));
  }

  /** Test control: how many times `check` was called, failed calls included (13.4). */
  get checkCount(): number {
    return this.#side.checks;
  }

  /**
   * Test control: the next `times` calls (default 1; of `method` only, when given) throw `failure`:
   * a VendorError of that kind naming this adapter, or the given error itself. A failed call uses no
   * queued reply.
   */
  failNext(
    failure: VendorFailureKind | VendorError = 'unavailable',
    options: { times?: number; method?: TextModelMethod } = {},
  ): void {
    this.#side.failures.add(failure, options.method, options.times ?? 1);
  }

  /** Test control: every call (of `method` only, when given) throws `failure` until `recover()`. */
  failAlways(
    failure: VendorFailureKind | VendorError = 'unavailable',
    options: { method?: TextModelMethod } = {},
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

function defaultReply(request: TextRequest): string {
  return request.format === 'json' ? '{}' : `fake reply to ${request.purpose}`;
}

function requestProblem(request: TextRequest): string | null {
  if (request.prompt.length === 0) return 'the prompt is empty';
  if (!Number.isInteger(request.maxOutputTokens) || request.maxOutputTokens < 1) {
    return 'maxOutputTokens must be a whole number of at least 1';
  }
  if (!(request.timeoutMs > 0)) return 'timeoutMs must be positive';
  return null;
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

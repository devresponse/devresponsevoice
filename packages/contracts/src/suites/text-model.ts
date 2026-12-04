// The TextModel contract (10.6; LLM jobs, 7.1). Every LLM jobs adapter passes it (W1-SUPA), and so
// does FakeTextModel.
//
// The suite uses only the interface and the driver of the subject's vendor side and the credentials
// around it (7.5), which does what the interface can't express: bind the adapter as the lookup does,
// save a new organization key, script the model's answer, read what the vendor received and with which
// credential, fail the vendor's next answer. `options.create()` returns a fresh subject, unbound (the
// operator's default credential, Q4), and its driver for every test.

import { describe, expect } from '@devresponse/voice-testing';
import type { OrgId } from '../common.ts';
import { CREDENTIAL_VENDORS, type Credential, type CredentialRef, credentialRef } from '../vendors/credentials.ts';
import type { CredentialBinding } from '../vendors/dependency.ts';
import { VENDOR_FAILURE_KINDS, type VendorFailureKind } from '../vendors/errors.ts';
import type { TextModel, TextRequest } from '../vendors/text-model.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The credentials around the subject (7.5), with different keys: the operator's default (source
 * `default`, orgId null) and one organization's own (source `org`, valid, at its current version),
 * which the resolver the subject's adapters read holds. Of the subject's vendor; when the subject's
 * `vendor` is null, of any credential vendor: the suite binds with them and expects them ignored.
 */
export interface TextModelContractCredentials {
  default: Credential;
  org: Credential;
}

/** One request the vendor side received from the subject, or from an instance `bound` made over it. */
export interface TextModelVendorRequest {
  /** `complete`, or the read-only request `check` makes. */
  method: 'complete' | 'check';
  /**
   * The credential it carried, by ID and version: the vendor side tells versions apart by their keys
   * (7.5). Null for the platform's own key, of a vendor that holds no organization credentials (Q17).
   */
  credential: CredentialRef | null;
  /** A completion as the vendor received it, read back into a TextRequest's terms; null for `check`. */
  received: Pick<TextRequest, 'system' | 'prompt' | 'maxOutputTokens' | 'temperature' | 'format'> | null;
}

/**
 * The suite's optional features (README "Optional features"; SkipOption). Each needs a driver method
 * an implementation may not give, such as a run against a live sandbox; one that can't lists the
 * feature in `skip`.
 * - `scripted-replies`: `scriptReply`, a model whose next answer the test decides.
 * - `vendor-requests`: `requests`, what the vendor received and with which credential.
 * - `failures`: `failNext`, a vendor that fails on demand.
 */
export type TextModelFeature = 'scripted-replies' | 'vendor-requests' | 'failures';

/**
 * The model's vendor side and the credentials around it, bound to the subject. An adapter implements
 * it over its HTTP-level vendor fake and a test resolver; FakeTextModel's run implements it over the
 * fake's controls. Optional methods belong to the suite's features (TextModelFeature). Commands may
 * return a promise, which the suite awaits; their results are not used unless typed.
 */
export interface TextModelDriver {
  /** The credentials around the subject: see TextModelContractCredentials. */
  credentials(): Awaitable<TextModelContractCredentials>;
  /**
   * The subject as the adapter lookup returns it for this binding (CredentialBinding; Q4), over the
   * same vendor side and credentials: bound to an organization, to exactly one credential, or to
   * nothing, the operator's default.
   */
  bound(binding?: CredentialBinding): Awaitable<TextModel>;
  /**
   * The organization saves a new key (7.5): the next version of `credentials().org`, with a new key,
   * which `credentialFor` returns from now on. The vendor still takes the old key. Returns it.
   */
  saveNewKey(): Awaitable<Credential>;
  /** Feature `scripted-replies`: makes the model's next answer exactly `text`. */
  scriptReply?(text: string): unknown;
  /** Feature `vendor-requests`: every request the vendor side received, oldest first. */
  requests?(): Awaitable<readonly TextModelVendorRequest[]>;
  /**
   * Feature `failures`: makes the vendor fail the subject's next request, whatever it is (`complete`
   * or `check`), in the way `kind` names: 503 for `unavailable`; no answer within the request's time
   * for `timeout`; for `quota`, an exhausted quota or credit in the form the vendor sends it (such as
   * a 402, a 429 whose body names the quota as OpenAI's `insufficient_quota` does, or another status
   * whose body says so; Q6, Q194); a plain 429 for `rate_limited`; 401 for `auth`.
   */
  failNext?(kind: VendorFailureKind): unknown;
}

/** How textModelContract reaches the model under test, and the features it can't support. */
export interface TextModelContractOptions extends SkipOption<TextModelFeature> {
  /** A fresh model, unbound, and its driver for every test; `dispose` runs after the test. */
  create: CreateInstance<TextModel, TextModelDriver>;
  /** Milliseconds allowed per test, for runs against a live sandbox. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<TextModel, TextModelDriver>;

/**
 * The failures a vendor causes: every VendorFailureKind except `invalid_request` and `not_found`,
 * which come from our own requests. `quota` is one (Q6): an adapter that reports a vendor's exhausted
 * quota as `rate_limited` fails.
 */
const VENDOR_FAILURES: readonly VendorFailureKind[] = VENDOR_FAILURE_KINDS.filter(
  (kind) => kind !== 'invalid_request' && kind !== 'not_found',
);

const PING: TextRequest = {
  purpose: 'contract.test',
  system: 'You answer with one word.',
  prompt: 'Reply with the single word: pong',
  maxOutputTokens: 16,
  temperature: 0,
  format: 'text',
  timeoutMs: 30_000,
};

export function textModelContract(name: string, options: TextModelContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  /**
   * One test, skipped when one of its features is in `options.skip`. `create` gives a fresh instance;
   * every instance the test made is disposed of after it.
   */
  const test = (
    title: string,
    body: (create: () => Promise<Instance>) => Promise<void>,
    ...features: TextModelFeature[]
  ): void => {
    const skipped = features.find((feature) => options.skip?.includes(feature) === true) ?? null;
    testOrSkip(
      options.skip,
      skipped,
      title,
      async () => {
        const instances: Instance[] = [];
        try {
          await body(async () => {
            const instance = await options.create();
            instances.push(instance);
            return instance;
          });
        } finally {
          for (const instance of instances.reverse()) await instance.dispose?.();
        }
      },
      timeout,
    );
  };

  describe(`TextModel contract: ${name}`, () => {
    test('has an id (7.1)', async (create) => {
      const { subject } = await create();
      expect(typeof subject.id).toBe('string');
      expect(subject.id.length).toBeGreaterThan(0);
    });

    test('names the vendor whose organization credentials it runs on, or none (7.5; Q17)', async (create) => {
      const { subject } = await create();
      expect([null, ...CREDENTIAL_VENDORS]).toContain(subject.vendor);
    });

    test('answers a prompt with text (10.6)', async (create) => {
      const { subject } = await create();
      const reply = await subject.complete(PING);
      expect(typeof reply).toBe('string');
      expect(reply.trim().length).toBeGreaterThan(0);
    });

    test(
      "returns the model's reply as it is (10.6)",
      async (create) => {
        const { subject, driver } = await create();
        const text = 'The caller booked a teeth cleaning for Tuesday at 10.';
        await driverMethod(driver, 'scriptReply')(text);
        expect(await subject.complete({ ...PING, purpose: 'call.summary', prompt: 'Summarize the call.' })).toBe(text);
      },
      'scripted-replies',
    );

    test(
      'returns a JSON reply for format json, for the caller to validate (10.6)',
      async (create) => {
        const { subject, driver } = await create();
        await driverMethod(driver, 'scriptReply')('{"summary":"Booked a cleaning","follow_up":false}');
        const reply = await subject.complete({ ...PING, prompt: 'Summarize the call as JSON.', format: 'json' });
        expect(JSON.parse(reply)).toEqual({ summary: 'Booked a cleaning', follow_up: false });
      },
      'scripted-replies',
    );

    test(
      'sends the system prompt, the prompt, the token limit, the temperature and the format (10.6)',
      async (create) => {
        const { subject, driver } = await create();
        const requests = driverMethod(driver, 'requests');
        const request: TextRequest = {
          purpose: 'call.summary',
          system: 'You summarize phone calls in one sentence.',
          prompt: 'Caller: I would like to book a cleaning on Tuesday.',
          maxOutputTokens: 200,
          temperature: 0,
          format: 'json',
          timeoutMs: 30_000,
        };
        await subject.complete(request);
        const completions = (await requests()).filter((made) => made.method === 'complete');
        expect(completions.at(-1)?.received).toMatchObject({
          system: request.system,
          prompt: request.prompt,
          maxOutputTokens: request.maxOutputTokens,
          temperature: request.temperature,
          format: request.format,
        });
      },
      'vendor-requests',
    );

    for (const kind of VENDOR_FAILURES) {
      test(
        `reports a vendor ${kind} failure as a VendorError of that kind, naming the adapter (7.3; Q6)`,
        async (create) => {
          const { subject, driver } = await create();
          await driverMethod(driver, 'failNext')(kind);
          expect(await rejection(subject.complete({ ...PING, timeoutMs: 1000 }))).toEqual({
            name: 'VendorError',
            kind,
            adapter: subject.id,
          });
        },
        'failures',
      );
    }

    test(
      'answers again after a failed call (7.3)',
      async (create) => {
        const { subject, driver } = await create();
        await driverMethod(driver, 'failNext')('unavailable');
        expect(await rejection(subject.complete(PING))).not.toBeNull();
        expect((await subject.complete(PING)).trim().length).toBeGreaterThan(0);
      },
      'failures',
    );

    test('check resolves while the vendor answers (13.4; Q13)', async (create) => {
      const { subject } = await create();
      expect(await subject.check()).toBeUndefined();
    });

    test(
      'check asks the model nothing: it is read-only (13.4; Q13)',
      async (create) => {
        const { subject, driver } = await create();
        const requests = driverMethod(driver, 'requests');
        const before = (await requests()).length;
        await subject.check();
        const made = (await requests()).slice(before);
        expect(made.map((request) => request.method).filter((method) => method !== 'check')).toEqual([]);
        expect(made.map((request) => request.received)).toEqual(made.map(() => null));
      },
      'vendor-requests',
    );

    for (const kind of VENDOR_FAILURES) {
      test(
        `check reports a vendor ${kind} failure as a VendorError of that kind, naming the adapter (13.4; Q13)`,
        async (create) => {
          const { subject, driver } = await create();
          await driverMethod(driver, 'failNext')(kind);
          expect(await rejection(subject.check())).toEqual({ name: 'VendorError', kind, adapter: subject.id });
        },
        'failures',
      );
    }

    test(
      'check resolves again once the vendor recovers: it keeps no failure (7.3, "one probe is allowed through")',
      async (create) => {
        const { subject, driver } = await create();
        await driverMethod(driver, 'failNext')('unavailable');
        expect(await rejection(subject.check())).not.toBeNull();
        expect(await subject.check()).toBeUndefined();
      },
      'failures',
    );

    test('an instance bound to an organization or to a credential keeps the id and the vendor, and answers (Q4)', async (create) => {
      const { subject, driver } = await create();
      const credentials = await contractCredentials(subject, driver);
      for (const binding of bindingsOf(credentials)) {
        const bound = await driver.bound(binding);
        expect({ id: bound.id, vendor: bound.vendor }).toEqual({ id: subject.id, vendor: subject.vendor });
        expect((await bound.complete(PING)).trim().length).toBeGreaterThan(0);
        expect(await bound.check()).toBeUndefined();
      }
    });

    test(
      "runs on the bound credential: the organization's, exactly the one given, or the operator's default; with no vendor, on the platform's own key whatever the binding (7.5; Q4, Q17)",
      async (create) => {
        const { subject, driver } = await create();
        const credentials = await contractCredentials(subject, driver);
        const madeBy = requestsMadeBy(driverMethod(driver, 'requests'));
        const carried = carriedBy(subject);
        const cases: Array<{ binding: CredentialBinding | undefined; through: Credential }> = [
          { binding: { orgId: orgOf(credentials) }, through: credentials.org },
          { binding: { credential: credentials.org }, through: credentials.org },
          { binding: { credential: credentials.default }, through: credentials.default },
          { binding: undefined, through: credentials.default },
        ];
        for (const { binding, through } of cases) {
          const bound = await driver.bound(binding);
          const made = await madeBy(async () => {
            await bound.complete(PING);
            await bound.check();
          });
          expectAllCarried(made, carried(through), ['complete', 'check']);
        }
      },
      'vendor-requests',
    );

    test(
      'an instance bound to an organization reads its credential at each request, so a saved key applies from the next job, while one bound to a credential keeps it (7.5 "Cache"; Q4)',
      async (create) => {
        const { subject, driver } = await create();
        const credentials = await contractCredentials(subject, driver);
        const madeBy = requestsMadeBy(driverMethod(driver, 'requests'));
        const carried = carriedBy(subject);
        const forOrg = await driver.bound({ orgId: orgOf(credentials) });
        const pinned = await driver.bound({ credential: credentials.org });
        expectAllCarried(await madeBy(() => forOrg.complete(PING)), carried(credentials.org), ['complete']);
        const saved = await driver.saveNewKey();
        expect(saved.id).toBe(credentials.org.id);
        expect(saved.version).toBeGreaterThan(credentials.org.version);
        expectAllCarried(await madeBy(() => forOrg.complete(PING)), carried(saved), ['complete']);
        expectAllCarried(await madeBy(() => pinned.complete(PING)), carried(credentials.org), ['complete']);
      },
      'vendor-requests',
    );
  });
}

/** The driver's credentials, checked: a default and an organization's own, of the subject's vendor unless it has none. */
async function contractCredentials(subject: TextModel, driver: TextModelDriver): Promise<TextModelContractCredentials> {
  const credentials = await driver.credentials();
  expect({ default: credentials.default.source, org: credentials.org.source }).toEqual({
    default: 'default',
    org: 'org',
  });
  if (subject.vendor !== null) {
    expect({ default: credentials.default.vendor, org: credentials.org.vendor }).toEqual({
      default: subject.vendor,
      org: subject.vendor,
    });
  }
  return credentials;
}

function orgOf(credentials: TextModelContractCredentials): OrgId {
  const { orgId } = credentials.org;
  if (orgId === null) throw new Error("credentials().org is an organization's own credential: its orgId is set");
  return orgId;
}

/** The bindings an adapter lookup gives (CredentialBinding): to the organization, to each credential, and none. */
function bindingsOf(credentials: TextModelContractCredentials): Array<CredentialBinding | undefined> {
  return [
    { orgId: orgOf(credentials) },
    { credential: credentials.org },
    { credential: credentials.default },
    undefined,
  ];
}

/** What a request through a credential carries: the credential, or nothing for a subject whose vendor holds no organization credentials. */
function carriedBy(subject: TextModel): (credential: Credential) => CredentialRef | null {
  return (credential) => (subject.vendor === null ? null : credentialRef(credential));
}

/** The requests the vendor side received while `work` ran. */
function requestsMadeBy(
  requests: () => Awaitable<readonly TextModelVendorRequest[]>,
): (work: () => Promise<unknown>) => Promise<TextModelVendorRequest[]> {
  return async (work) => {
    const before = (await requests()).length;
    await work();
    return (await requests()).slice(before);
  };
}

/** Every request carried `expected`, and each of `methods` made at least one. */
function expectAllCarried(
  made: readonly TextModelVendorRequest[],
  expected: CredentialRef | null,
  methods: ReadonlyArray<TextModelVendorRequest['method']>,
): void {
  expect([...new Set(made.map((request) => request.method))].sort()).toEqual([...methods].sort());
  expect(made.map((request) => request.credential)).toEqual(made.map(() => expected));
}

/** What a call threw, as plain values that both runtimes compare alike; null when it resolved. */
async function rejection(promise: Promise<unknown>): Promise<Record<string, unknown> | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (typeof error !== 'object' || error === null) return { thrown: error };
    const { name, kind, adapter } = error as { name?: unknown; kind?: unknown; adapter?: unknown };
    return { name, kind, adapter };
  }
}

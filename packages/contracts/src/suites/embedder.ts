// The Embedder contract (10.6; embeddings, 7.1 and 7.6). Every embeddings adapter passes it
// (W1-SUPB), and so does FakeEmbedder.
//
// The suite uses only the interface and the driver of the subject's vendor side and the credentials
// around it (7.5), which does what the interface can't express: bind the adapter as the lookup does,
// save a new organization key, read which credential each request carried, fail the vendor's next
// answer. `options.create()` returns a fresh subject, unbound (the operator's default credential, Q4),
// and its driver for every test.

import { describe, expect } from '@devresponse/voice-testing';
import type { OrgId } from '../common.ts';
import { EMBEDDING_DIMENSIONS } from '../constants.ts';
import { CREDENTIAL_VENDORS, type Credential, type CredentialRef, credentialRef } from '../vendors/credentials.ts';
import type { CredentialBinding } from '../vendors/dependency.ts';
import type { Embedder } from '../vendors/embedder.ts';
import { VENDOR_FAILURE_KINDS, type VendorFailureKind } from '../vendors/errors.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The credentials around the subject (7.5), with different keys: the operator's default (source
 * `default`, orgId null) and one organization's own (source `org`, valid, at its current version),
 * which the resolver the subject's adapters read holds. Of the subject's vendor; when the subject's
 * `vendor` is null, of any credential vendor: the suite binds with them and expects them ignored.
 */
export interface EmbedderContractCredentials {
  default: Credential;
  org: Credential;
}

/** One request the vendor side received from the subject, or from an instance `bound` made over it. */
export interface EmbedderVendorRequest {
  /** `embed`, one of the requests a batch is split into, or the read-only request `check` makes. */
  method: 'embed' | 'check';
  /**
   * The credential it carried, by ID and version: the vendor side tells versions apart by their keys
   * (7.5). Null for the platform's own key, of a vendor that holds no organization credentials (Q17).
   */
  credential: CredentialRef | null;
}

/**
 * The suite's optional features (README "Optional features"; SkipOption). Each needs a driver method
 * an implementation may not give, such as a run against a live sandbox; one that can't lists the
 * feature in `skip`.
 * - `vendor-requests`: `requests`, which credential each request the vendor received carried.
 * - `failures`: `failNext`, a vendor that fails on demand.
 */
export type EmbedderFeature = 'vendor-requests' | 'failures';

/**
 * The embedder's vendor side and the credentials around it, bound to the subject. An adapter
 * implements it over its HTTP-level vendor fake and a test resolver; FakeEmbedder's run implements it
 * over the fake's controls. Optional methods belong to the suite's features (EmbedderFeature).
 * Commands may return a promise, which the suite awaits; their results are not used unless typed.
 */
export interface EmbedderDriver {
  /** The credentials around the subject: see EmbedderContractCredentials. */
  credentials(): Awaitable<EmbedderContractCredentials>;
  /**
   * The subject as the adapter lookup returns it for this binding (CredentialBinding; Q4), over the
   * same vendor side and credentials: bound to an organization, to exactly one credential, or to
   * nothing, the operator's default.
   */
  bound(binding?: CredentialBinding): Awaitable<Embedder>;
  /**
   * The organization saves a new key (7.5): the next version of `credentials().org`, with a new key,
   * which `credentialFor` returns from now on. The vendor still takes the old key. Returns it.
   */
  saveNewKey(): Awaitable<Credential>;
  /** Feature `vendor-requests`: every request the vendor side received, oldest first. */
  requests?(): Awaitable<readonly EmbedderVendorRequest[]>;
  /**
   * Feature `failures`: makes the vendor fail the subject's next request, whatever it is (`embed` or
   * `check`), in the way `kind` names: 503 for `unavailable`; no answer in time for `timeout`; for
   * `quota`, an exhausted quota or credit in the form the vendor sends it (such as a 402, a 429 whose
   * body names the quota as OpenAI's `insufficient_quota` does, or another status whose body says so;
   * Q6, Q194); a plain 429 for `rate_limited`; 401 for `auth`.
   */
  failNext?(kind: VendorFailureKind): unknown;
}

/** How embedderContract reaches the embedder under test, and the features it can't support. */
export interface EmbedderContractOptions extends SkipOption<EmbedderFeature> {
  /** A fresh embedder, unbound, and its driver for every test; `dispose` runs after the test. */
  create: CreateInstance<Embedder, EmbedderDriver>;
  /** Milliseconds allowed per test, for runs against a live sandbox. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<Embedder, EmbedderDriver>;

/**
 * The failures a vendor causes: every VendorFailureKind except `invalid_request` and `not_found`,
 * which come from our own requests. `quota` is one (Q6): an adapter that reports a vendor's exhausted
 * quota as `rate_limited` fails.
 */
const VENDOR_FAILURES: readonly VendorFailureKind[] = VENDOR_FAILURE_KINDS.filter(
  (kind) => kind !== 'invalid_request' && kind !== 'not_found',
);

/** More texts than one vendor request takes (OpenAI's limit is 2,048), so the adapter must batch. */
const LARGE_BATCH = 2100;

export function embedderContract(name: string, options: EmbedderContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  /**
   * One test, skipped when one of its features is in `options.skip`. `create` gives a fresh instance;
   * every instance the test made is disposed of after it.
   */
  const test = (
    title: string,
    body: (create: () => Promise<Instance>) => Promise<void>,
    ...features: EmbedderFeature[]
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

  describe(`Embedder contract: ${name}`, () => {
    test('has an id and a fingerprint that names its model (7.6, "Generations")', async (create) => {
      const { subject } = await create();
      expect(typeof subject.id).toBe('string');
      expect(subject.id.length).toBeGreaterThan(0);
      expect(typeof subject.fingerprint).toBe('string');
      expect(subject.fingerprint.length).toBeGreaterThan(0);
    });

    test('names the vendor whose organization credentials it runs on, or none (7.5; Q17)', async (create) => {
      const { subject } = await create();
      expect([null, ...CREDENTIAL_VENDORS]).toContain(subject.vendor);
    });

    test('returns one vector of EMBEDDING_DIMENSIONS finite numbers per text (7.1)', async (create) => {
      const { subject } = await create();
      const vectors = await subject.embed([PRICE, HOURS, PARKING]);
      expect(vectors).toHaveLength(3);
      for (const vector of vectors) {
        expect(vector).toHaveLength(EMBEDDING_DIMENSIONS);
        expect(vector.every((value) => typeof value === 'number' && Number.isFinite(value))).toBe(true);
      }
    });

    test('returns vectors of unit length, so that cosine and inner product rank alike (7.6, "Search")', async (create) => {
      const { subject } = await create();
      for (const vector of await subject.embed([PRICE, 'Bonjour', '?'])) {
        expect(Math.abs(norm(vector) - 1)).toBeLessThan(1e-3);
      }
    });

    test('returns no vectors for no texts (10.6)', async (create) => {
      const { subject } = await create();
      expect(await subject.embed([])).toEqual([]);
    });

    test('returns the vectors in the order of the texts (10.6)', async (create) => {
      const { subject } = await create();
      const texts = [PRICE, HOURS, PARKING];
      const batch = await subject.embed(texts);
      const alone = await Promise.all(texts.map(async (text) => (await subject.embed([text]))[0] ?? []));
      batch.forEach((vector, i) => {
        expect(nearest(vector, alone)).toBe(i);
        expect(cosine(vector, alone[i] ?? [])).toBeGreaterThan(0.99);
      });
    });

    test(`keeps the order of ${LARGE_BATCH} texts, more than one vendor request takes (10.6)`, async (create) => {
      const { subject } = await create();
      const texts = Array.from(
        { length: LARGE_BATCH },
        (_, i) => `Item ${i}: ${TOPICS[i % TOPICS.length]} ${i * 7919}`,
      );
      const vectors = await subject.embed(texts);
      expect(vectors).toHaveLength(LARGE_BATCH);
      expect(vectors.every((vector) => vector.length === EMBEDDING_DIMENSIONS)).toBe(true);
      const sample = [0, 1, 1023, 2047, 2048, LARGE_BATCH - 1];
      const alone = await subject.embed(sample.map((i) => texts[i] ?? ''));
      sample.forEach((i, j) => {
        const vector = vectors[i] ?? [];
        expect(nearest(vector, alone)).toBe(j);
        expect(cosine(vector, alone[j] ?? [])).toBeGreaterThan(0.99);
      });
    });

    test('gives the same vector for the same text (7.6)', async (create) => {
      const { subject } = await create();
      const [first, again] = await subject.embed([HOURS, HOURS]);
      const [later] = await subject.embed([HOURS]);
      expect(cosine(first ?? [], again ?? [])).toBeGreaterThan(0.99);
      expect(cosine(first ?? [], later ?? [])).toBeGreaterThan(0.99);
    });

    test('places a question nearer to a passage that answers it than to an unrelated one (7.6, "Search")', async (create) => {
      const { subject } = await create();
      const [question, answer, unrelated] = await subject.embed([QUESTION, PRICE, PARKING]);
      expect(cosine(question ?? [], answer ?? [])).toBeGreaterThan(cosine(question ?? [], unrelated ?? []));
    });

    test('embeds documents and queries at EMBEDDING_DIMENSIONS each (7.1; Q10, inputType)', async (create) => {
      const { subject } = await create();
      const [document] = await subject.embed([PRICE], { inputType: 'document' });
      const [query] = await subject.embed([QUESTION], { inputType: 'query' });
      expect(document).toHaveLength(EMBEDDING_DIMENSIONS);
      expect(query).toHaveLength(EMBEDDING_DIMENSIONS);
    });

    test('places a query nearer to the document that answers it, across input types (7.6, "Search"; Q10)', async (create) => {
      const { subject } = await create();
      const [query] = await subject.embed([QUESTION], { inputType: 'query' });
      const [answer, unrelated] = await subject.embed([PRICE, PARKING], { inputType: 'document' });
      expect(cosine(query ?? [], answer ?? [])).toBeGreaterThan(cosine(query ?? [], unrelated ?? []));
    });

    for (const kind of VENDOR_FAILURES) {
      test(
        `reports a vendor ${kind} failure as a VendorError of that kind, naming the adapter (7.3; Q6)`,
        async (create) => {
          const { subject, driver } = await create();
          await driverMethod(driver, 'failNext')(kind);
          expect(await rejection(subject.embed([PRICE]))).toEqual({ name: 'VendorError', kind, adapter: subject.id });
        },
        'failures',
      );
    }

    test(
      'answers again after a failed call (7.3)',
      async (create) => {
        const { subject, driver } = await create();
        await driverMethod(driver, 'failNext')('unavailable');
        expect(await rejection(subject.embed([PRICE]))).not.toBeNull();
        const [vector] = await subject.embed([PRICE]);
        expect(vector).toHaveLength(EMBEDDING_DIMENSIONS);
      },
      'failures',
    );

    test('check resolves while the vendor answers (13.4; Q13)', async (create) => {
      const { subject } = await create();
      expect(await subject.check()).toBeUndefined();
    });

    test(
      'check embeds nothing: it is read-only (13.4; Q13)',
      async (create) => {
        const { subject, driver } = await create();
        const requests = driverMethod(driver, 'requests');
        const before = (await requests()).length;
        await subject.check();
        const made = (await requests()).slice(before);
        expect(made.map((request) => request.method).filter((method) => method !== 'check')).toEqual([]);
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

    test('an instance bound to an organization or to a credential keeps the id, the vendor and the fingerprint, and gives the same vectors: the account never changes the model (7.6; Q4, Q17)', async (create) => {
      const { subject, driver } = await create();
      const credentials = await contractCredentials(subject, driver);
      const [unbound] = await subject.embed([PRICE], { inputType: 'document' });
      for (const binding of bindingsOf(credentials)) {
        const bound = await driver.bound(binding);
        expect({ id: bound.id, vendor: bound.vendor, fingerprint: bound.fingerprint }).toEqual({
          id: subject.id,
          vendor: subject.vendor,
          fingerprint: subject.fingerprint,
        });
        const [vector] = await bound.embed([PRICE], { inputType: 'document' });
        expect(cosine(vector ?? [], unbound ?? [])).toBeGreaterThan(0.99);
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
            await bound.embed([PRICE, HOURS], { inputType: 'document' });
            await bound.embed([QUESTION], { inputType: 'query' });
            await bound.check();
          });
          expectAllCarried(made, carried(through), ['check', 'embed']);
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
        expectAllCarried(await madeBy(() => forOrg.embed([PRICE])), carried(credentials.org), ['embed']);
        const saved = await driver.saveNewKey();
        expect(saved.id).toBe(credentials.org.id);
        expect(saved.version).toBeGreaterThan(credentials.org.version);
        expectAllCarried(await madeBy(() => forOrg.embed([PRICE])), carried(saved), ['embed']);
        expectAllCarried(await madeBy(() => pinned.embed([PRICE])), carried(credentials.org), ['embed']);
      },
      'vendor-requests',
    );
  });
}

const PRICE = 'Teeth cleaning costs 120 dollars.';
const HOURS = 'We are open Monday to Friday, from 9 to 5.';
const PARKING = 'Free parking is available behind the building.';
const QUESTION = 'How much does a teeth cleaning cost?';
const TOPICS = ['cleaning', 'whitening', 'parking', 'hours', 'insurance', 'emergencies', 'braces', 'x-rays'];

/** The driver's credentials, checked: a default and an organization's own, of the subject's vendor unless it has none. */
async function contractCredentials(subject: Embedder, driver: EmbedderDriver): Promise<EmbedderContractCredentials> {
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

function orgOf(credentials: EmbedderContractCredentials): OrgId {
  const { orgId } = credentials.org;
  if (orgId === null) throw new Error("credentials().org is an organization's own credential: its orgId is set");
  return orgId;
}

/** The bindings an adapter lookup gives (CredentialBinding): to the organization, to each credential, and none. */
function bindingsOf(credentials: EmbedderContractCredentials): Array<CredentialBinding | undefined> {
  return [
    { orgId: orgOf(credentials) },
    { credential: credentials.org },
    { credential: credentials.default },
    undefined,
  ];
}

/** What a request through a credential carries: the credential, or nothing for a subject whose vendor holds no organization credentials. */
function carriedBy(subject: Embedder): (credential: Credential) => CredentialRef | null {
  return (credential) => (subject.vendor === null ? null : credentialRef(credential));
}

/** The requests the vendor side received while `work` ran. */
function requestsMadeBy(
  requests: () => Awaitable<readonly EmbedderVendorRequest[]>,
): (work: () => Promise<unknown>) => Promise<EmbedderVendorRequest[]> {
  return async (work) => {
    const before = (await requests()).length;
    await work();
    return (await requests()).slice(before);
  };
}

/** Every request carried `expected`, and each of `methods` made at least one. */
function expectAllCarried(
  made: readonly EmbedderVendorRequest[],
  expected: CredentialRef | null,
  methods: ReadonlyArray<EmbedderVendorRequest['method']>,
): void {
  expect([...new Set(made.map((request) => request.method))].sort()).toEqual([...methods].sort());
  expect(made.map((request) => request.credential)).toEqual(made.map(() => expected));
}

function norm(vector: number[]): number {
  return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
}

function cosine(a: number[], b: number[]): number {
  const length = norm(a) * norm(b);
  if (length === 0) return 0;
  return a.reduce((sum, value, i) => sum + value * (b[i] ?? 0), 0) / length;
}

/** The index of the candidate most similar to `vector`. */
function nearest(vector: number[], candidates: number[][]): number {
  let best = -1;
  let bestScore = Number.NEGATIVE_INFINITY;
  candidates.forEach((candidate, i) => {
    const score = cosine(vector, candidate);
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  });
  return best;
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

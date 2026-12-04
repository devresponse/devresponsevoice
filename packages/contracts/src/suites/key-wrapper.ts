// The KeyWrapper contract (7.5; organization credentials). The AWS KMS adapter and W1-CRED's local
// fake pass it, and so does FakeKeyWrapper.
//
// The suite uses only the interface and the driver of the subject's key service, which does what the
// interface can't express: rotate the key, fail the service's next answer. `options.create()` returns
// a fresh subject and its driver for every test.

import { describe, expect } from '@devresponse/voice-testing';
import { VENDOR_FAILURE_KINDS, type VendorFailureKind } from '../vendors/errors.ts';
import type { KeyWrapper } from '../vendors/key-wrapper.ts';
import { type CreateInstance, driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The optional features of keyWrapperContract (SkipOption): `rotation`, a key the driver can rotate
 * (`rotateKey`); `failures`, injected service failures (`failNext`).
 */
export type KeyWrapperFeature = 'rotation' | 'failures';

/**
 * The wrapper's key service, bound to the subject. An adapter implements it over its HTTP-level fake
 * of the service; FakeKeyWrapper's run implements it over the fake's controls. Each method belongs to
 * a feature: a test that needs a missing one fails, naming it, unless its feature is in `skip`. A
 * method may return a promise, which the suite awaits.
 */
export interface KeyWrapperDriver {
  /**
   * Rotates the service's key, as a KMS key rotation does: the subject's later wraps use the new key,
   * whose ID it returns, and keys wrapped before still unwrap (`rotation`).
   */
  rotateKey?(): Awaitable<string>;
  /**
   * Makes the service fail the subject's next request in the way `kind` names: 503 for `unavailable`;
   * no answer in time for `timeout`; for `quota`, an exhausted quota or credit in the form the service
   * sends it (such as a 402, a 429 whose body names the quota as OpenAI's `insufficient_quota` does,
   * or another status whose body says so; Q6, Q194); a plain 429 for `rate_limited`; 401 for `auth`
   * (`failures`). Its result is not used.
   */
  failNext?(kind: VendorFailureKind): unknown;
}

/** How keyWrapperContract reaches the wrapper under test, and the features it can't support. */
export interface KeyWrapperContractOptions extends SkipOption<KeyWrapperFeature> {
  /**
   * A fresh wrapper and its driver for every test; `dispose` runs after the test. Two wrappers from
   * `create` share their key, as two processes using the same KMS key do: one unwraps what the other
   * wrapped.
   */
  create: CreateInstance<KeyWrapper, KeyWrapperDriver>;
  /** Milliseconds allowed per test, for runs against a live service. Default: the runner's. */
  testTimeoutMs?: number;
}

type Instance = SuiteInstance<KeyWrapper, KeyWrapperDriver>;

/**
 * The failures a vendor causes: every VendorFailureKind except `invalid_request` and `not_found`,
 * which come from our own requests. `quota` is one (Q6): an adapter that reports a vendor's exhausted
 * quota as `rate_limited` fails.
 */
const VENDOR_FAILURES: readonly VendorFailureKind[] = VENDOR_FAILURE_KINDS.filter(
  (kind) => kind !== 'invalid_request' && kind !== 'not_found',
);

/** A credential row's context, as W1-CRED binds it (7.5). */
const ROW = { org_id: 'org_contract', credential_id: 'cred_contract_1', vendor: 'openai' } as const;

export function keyWrapperContract(name: string, options: KeyWrapperContractOptions): void {
  const timeout = options.testTimeoutMs === undefined ? undefined : { timeout: options.testTimeoutMs };
  /**
   * One test, skipped when one of its features is in `options.skip`. `create` gives a fresh instance;
   * every instance the test made is disposed of after it.
   */
  const test = (
    title: string,
    body: (create: () => Promise<Instance>) => Promise<void>,
    ...features: KeyWrapperFeature[]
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

  describe(`KeyWrapper contract: ${name}`, () => {
    test('has an id (7.5)', async (create) => {
      const { subject } = await create();
      expect(typeof subject.id).toBe('string');
      expect(subject.id.length).toBeGreaterThan(0);
    });

    test('unwraps what it wrapped, given the same context (7.5)', async (create) => {
      const { subject } = await create();
      const key = dataKey(1);
      expect(bytes(await subject.unwrap(await subject.wrap(key, ROW), { ...ROW }))).toEqual(bytes(key));
    });

    test('names the key that wrapped it, so a rotated key still unwraps old rows (7.5)', async (create) => {
      const { subject } = await create();
      const wrapped = await subject.wrap(dataKey(2), ROW);
      expect(typeof wrapped.keyId).toBe('string');
      expect(wrapped.keyId.length).toBeGreaterThan(0);
    });

    test('never shows the data key in the wrapped key (7.5)', async (create) => {
      const { subject } = await create();
      const key = dataKey(3);
      const { ciphertext } = await subject.wrap(key, ROW);
      expect(contains(ciphertext, key)).toBe(false);
    });

    test('refuses to unwrap when a context value differs (7.5)', async (create) => {
      const { subject } = await create();
      const wrapped = await subject.wrap(dataKey(4), ROW);
      expect(await rejection(subject.unwrap(wrapped, { ...ROW, credential_id: 'cred_contract_2' }))).toMatchObject({
        name: 'VendorError',
        adapter: subject.id,
      });
    });

    test('refuses to unwrap with an extra or a missing context entry (7.5)', async (create) => {
      const { subject } = await create();
      const wrapped = await subject.wrap(dataKey(5), ROW);
      const { vendor: _vendor, ...missing } = ROW;
      expect(await rejection(subject.unwrap(wrapped, { ...ROW, purpose: 'other' }))).toMatchObject({
        name: 'VendorError',
      });
      expect(await rejection(subject.unwrap(wrapped, missing))).toMatchObject({ name: 'VendorError' });
      expect(await rejection(subject.unwrap(wrapped, {}))).toMatchObject({ name: 'VendorError' });
    });

    test('reads the context as a map, whatever the order of its entries (7.5)', async (create) => {
      const { subject } = await create();
      const key = dataKey(6);
      const wrapped = await subject.wrap(key, ROW);
      const reordered = { vendor: ROW.vendor, credential_id: ROW.credential_id, org_id: ROW.org_id };
      expect(bytes(await subject.unwrap(wrapped, reordered))).toEqual(bytes(key));
    });

    test('refuses a wrapped key that was altered (7.5)', async (create) => {
      const { subject } = await create();
      const wrapped = await subject.wrap(dataKey(7), ROW);
      const altered = wrapped.ciphertext.slice();
      const last = altered.length - 1;
      altered[last] = (altered[last] ?? 0) ^ 0x01;
      expect(await rejection(subject.unwrap({ ...wrapped, ciphertext: altered }, ROW))).toMatchObject({
        name: 'VendorError',
      });
    });

    test('keeps two rows apart: each key unwraps with its own context only (7.5)', async (create) => {
      const { subject } = await create();
      const first = dataKey(8);
      const second = dataKey(9);
      const other = { ...ROW, credential_id: 'cred_contract_2' };
      const wrappedFirst = await subject.wrap(first, ROW);
      const wrappedSecond = await subject.wrap(second, other);
      expect(bytes(await subject.unwrap(wrappedFirst, ROW))).toEqual(bytes(first));
      expect(bytes(await subject.unwrap(wrappedSecond, other))).toEqual(bytes(second));
      expect(await rejection(subject.unwrap(wrappedSecond, ROW))).not.toBeNull();
    });

    test('unwraps a key that another instance wrapped, as after a restart (7.5)', async (create) => {
      const before = await create();
      const after = await create();
      const key = dataKey(10);
      expect(bytes(await after.subject.unwrap(await before.subject.wrap(key, ROW), ROW))).toEqual(bytes(key));
    });

    test(
      'after its key rotates, wraps with the new key and names it, and still unwraps keys wrapped before (7.5)',
      async (create) => {
        const { subject, driver } = await create();
        const rotateKey = driverMethod(driver, 'rotateKey');
        const oldKey = dataKey(13);
        const newKey = dataKey(14);
        const before = await subject.wrap(oldKey, ROW);
        const rotatedTo = await rotateKey();
        expect(typeof rotatedTo).toBe('string');
        const after = await subject.wrap(newKey, ROW);
        expect(after.keyId).toBe(rotatedTo);
        expect(bytes(await subject.unwrap(before, ROW))).toEqual(bytes(oldKey));
        expect(bytes(await subject.unwrap(after, ROW))).toEqual(bytes(newKey));
        expect(await rejection(subject.unwrap(after, { ...ROW, credential_id: 'cred_contract_2' }))).toMatchObject({
          name: 'VendorError',
          adapter: subject.id,
        });
      },
      'rotation',
    );

    for (const kind of VENDOR_FAILURES) {
      test(
        `reports a service ${kind} failure in wrap or unwrap as a VendorError of that kind, naming the adapter (7.3; Q6)`,
        async (create) => {
          const { subject, driver } = await create();
          const failNext = driverMethod(driver, 'failNext');
          const failure = { name: 'VendorError', kind, adapter: subject.id };
          const wrapped = await subject.wrap(dataKey(11), ROW);
          await failNext(kind);
          expect(await rejection(subject.unwrap(wrapped, ROW))).toEqual(failure);
          await failNext(kind);
          expect(await rejection(subject.wrap(dataKey(11), ROW))).toEqual(failure);
        },
        'failures',
      );
    }

    test(
      'answers again after a failed call (7.3)',
      async (create) => {
        const { subject, driver } = await create();
        const failNext = driverMethod(driver, 'failNext');
        const key = dataKey(12);
        const wrapped = await subject.wrap(key, ROW);
        await failNext('unavailable');
        expect(await rejection(subject.unwrap(wrapped, ROW))).not.toBeNull();
        expect(bytes(await subject.unwrap(wrapped, ROW))).toEqual(bytes(key));
        await failNext('unavailable');
        expect(await rejection(subject.wrap(key, ROW))).not.toBeNull();
        expect(bytes(await subject.unwrap(await subject.wrap(key, ROW), ROW))).toEqual(bytes(key));
      },
      'failures',
    );
  });
}

/** A 256-bit data key with a pattern of its own (the real ones are random, 7.5). */
function dataKey(seed: number): Uint8Array {
  return Uint8Array.from({ length: 32 }, (_, i) => (seed * 31 + i * 7 + 1) & 0xff);
}

/** Plain numbers, which both runtimes compare alike whether an adapter returns a Uint8Array or a Buffer. */
function bytes(value: Uint8Array): number[] {
  return Array.from(value);
}

function contains(haystack: Uint8Array, needle: Uint8Array): boolean {
  outer: for (let start = 0; start + needle.length <= haystack.length; start += 1) {
    for (let i = 0; i < needle.length; i += 1) {
      if (haystack[start + i] !== needle[i]) continue outer;
    }
    return true;
  }
  return false;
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

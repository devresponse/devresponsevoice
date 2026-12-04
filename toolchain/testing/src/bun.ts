// Bun's side of @devresponse/voice-testing: bun:test, with one fix. Checked against ./index.ts by
// tsconfig.bun.json. This is the only file in the repository allowed to import a bun: module.

import * as bunTest from 'bun:test';
import type * as Api from './index.ts';

export const describe: typeof Api.describe = bunTest.describe;
export const it: typeof Api.it = bunTest.it;
export const test: typeof Api.test = bunTest.test;
export const beforeAll: typeof Api.beforeAll = bunTest.beforeAll;
export const afterAll: typeof Api.afterAll = bunTest.afterAll;
export const beforeEach: typeof Api.beforeEach = bunTest.beforeEach;
export const afterEach: typeof Api.afterEach = bunTest.afterEach;

// The fix: Bun 1.4.4's toMatchObject treats any two Dates as equal, at the top level, nested or in
// arrays ({ a: new Date(0) } matches { a: new Date(1) }), while Node's expect compares their times.
// So the wrapper first compares every Date in the expected object with the value at the same place,
// then lets bun:test match the rest. toEqual, toStrictEqual, toContainEqual and toHaveProperty compare
// Dates on Bun already.

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** As Node's expect compares Dates: by their times, so an invalid Date matches nothing. */
function sameTime(actual: Date, expected: Date): boolean {
  return actual.getTime() === expected.getTime();
}

/** The first Date in `expected` that `actual` doesn't match, described; null when all match. */
function dateMismatch(actual: unknown, expected: unknown, path: string): string | null {
  if (expected instanceof Date) {
    if (actual instanceof Date && sameTime(actual, expected)) return null;
    const received = actual instanceof Date ? `the Date ${actual.getTime()}` : String(actual);
    return `${path === '' ? 'the value' : path}: expected the Date ${expected.getTime()} (ms), received ${received}`;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return null;
    for (const [i, item] of expected.entries()) {
      const mismatch = dateMismatch(actual[i], item, `${path}[${i}]`);
      if (mismatch !== null) return mismatch;
    }
    return null;
  }
  if (isPlainObject(expected)) {
    if (typeof actual !== 'object' || actual === null) return null;
    const record = actual as Record<string, unknown>;
    for (const [key, item] of Object.entries(expected)) {
      const mismatch = dateMismatch(record[key], item, path === '' ? key : `${path}.${key}`);
      if (mismatch !== null) return mismatch;
    }
  }
  return null;
}

type Matchers = Record<PropertyKey, unknown> & { toMatchObject(expected: object): unknown; not: Matchers };

function withDateAwareMatch(matchers: Matchers, actual: unknown, negated: boolean): Matchers {
  return new Proxy(matchers, {
    get(target, property) {
      if (property === 'not') return withDateAwareMatch(target.not, actual, !negated);
      if (property === 'toMatchObject') {
        return (expected: object): unknown => {
          const mismatch = dateMismatch(actual, expected, '');
          if (mismatch === null) return target.toMatchObject(expected);
          // A Date that differs already makes the objects differ.
          if (negated) return undefined;
          throw new Error(`expect(received).toMatchObject(expected): ${mismatch}`);
        };
      }
      // Bun's matchers need their own object as `this`.
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// bun-types declare `.resolves` and `.rejects` matchers as returning void; at run time they return
// promises, as ./index.ts declares. That and the proxy are the casts in this file.
export const expect: typeof Api.expect = new Proxy(bunTest.expect, {
  apply(target, thisArg, args: unknown[]) {
    const matchers = Reflect.apply(target, thisArg, args) as unknown as Matchers;
    return withDateAwareMatch(matchers, args[0], false);
  },
}) as unknown as typeof Api.expect;

// The test API every package uses (AGENTS.md: tests run on Bun and Node 24, design 20.3.1 rule 7).
// Types only: at run time Bun loads ./bun.ts (the "bun" export condition) and Node loads ./node.ts.
// Both files are checked against these declarations, so a test that compiles runs on both runtimes.

export type TestFn = () => void | Promise<void>;
export type HookFn = () => void | Promise<void>;

export interface TestOptions {
  /** Milliseconds before the test fails. */
  timeout?: number;
}

export interface DescribeFn {
  (name: string, fn: () => void): void;
  skip(name: string, fn: () => void): void;
  only(name: string, fn: () => void): void;
}

export interface ItFn {
  (name: string, fn: TestFn, options?: TestOptions): void;
  skip(name: string, fn: TestFn, options?: TestOptions): void;
  only(name: string, fn: TestFn, options?: TestOptions): void;
  todo(name: string): void;
}

/** The matchers both runtimes implement the same way. Add one only after checking both. */
export interface Matchers<R> {
  readonly not: Matchers<R>;
  readonly resolves: Matchers<Promise<R>>;
  readonly rejects: Matchers<Promise<R>>;
  toBe(expected: unknown): R;
  toEqual(expected: unknown): R;
  toStrictEqual(expected: unknown): R;
  toMatchObject(expected: object): R;
  toBeDefined(): R;
  toBeUndefined(): R;
  toBeNull(): R;
  toBeTruthy(): R;
  toBeFalsy(): R;
  toBeInstanceOf(expected: abstract new (...args: never[]) => unknown): R;
  toBeGreaterThan(expected: number | bigint): R;
  toBeGreaterThanOrEqual(expected: number | bigint): R;
  toBeLessThan(expected: number | bigint): R;
  toBeLessThanOrEqual(expected: number | bigint): R;
  toBeCloseTo(expected: number, precision?: number): R;
  toContain(expected: unknown): R;
  toContainEqual(expected: unknown): R;
  toHaveLength(expected: number): R;
  toHaveProperty(path: string | string[], value?: unknown): R;
  toMatch(expected: string | RegExp): R;
  toThrow(expected?: string | RegExp | Error | (new (...args: never[]) => Error)): R;
}

export interface ExpectFn {
  <T>(actual: T): Matchers<void>;
  /** Asserts that exactly this many assertions run in the current test. */
  assertions(count: number): void;
}

export declare const describe: DescribeFn;
export declare const it: ItFn;
export declare const test: ItFn;
export declare const expect: ExpectFn;
export declare const beforeAll: (fn: HookFn) => void;
export declare const afterAll: (fn: HookFn) => void;
export declare const beforeEach: (fn: HookFn) => void;
export declare const afterEach: (fn: HookFn) => void;

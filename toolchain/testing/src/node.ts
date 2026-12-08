// Node 24's side of @devresponse/voice-testing: node:test for structure, Jest's expect for
// assertions. Checked against ./index.ts like the Bun side.

import * as nodeTest from 'node:test';
import { expect as jestExpect } from 'expect';
import type * as Api from './index.ts';

type Suite = (name: string, fn: () => void) => void;
type Case = (name: string, fn: Api.TestFn, options?: Api.TestOptions) => void;
type NodeSuite = (name: string, fn: () => void) => unknown;
type NodeCase = (name: string, options: { timeout?: number }, fn: () => Promise<void>) => unknown;

// How deep the describe being registered is. node:test runs a describe's body as soon as describe is
// called, so a hook registered while this is 0 is registered at the file's top level.
let suiteDepth = 0;

function suite(run: NodeSuite): Suite {
  return (name, fn) => {
    void run(name, () => {
      suiteDepth += 1;
      try {
        fn();
      } finally {
        suiteDepth -= 1;
      }
    });
  };
}

// Jest's expect only records what expect.assertions(count) asked for; a test runner has to compare
// it with the number of assertions that ran, and node:test knows nothing of it. So every test is
// wrapped: the record is cleared before the test and checked after it, as bun:test does on Bun.
// The record is one per process, which is safe because node:test runs the tests of a file one at
// a time and each file in its own process.
function clearAssertionRecord(): void {
  jestExpect.extractExpectedAssertionsErrors();
}

/** Throws when the test that just ran declared a number of assertions and ran another number. */
function checkAssertionRecord(): void {
  const [first] = jestExpect.extractExpectedAssertionsErrors();
  if (first !== undefined) throw first.error;
}

function testCase(run: NodeCase): Case {
  return (name, fn, options) => {
    const timeout = options?.timeout;
    void run(name, timeout === undefined ? {} : { timeout }, async () => {
      clearAssertionRecord();
      try {
        await fn();
      } catch (error) {
        clearAssertionRecord();
        throw error;
      }
      checkAssertionRecord();
    });
  };
}

function makeDescribe(): Api.DescribeFn {
  return Object.assign(suite(nodeTest.describe), {
    skip: suite(nodeTest.describe.skip),
    only: suite(nodeTest.describe.only),
  });
}

function makeIt(): Api.ItFn {
  return Object.assign(testCase(nodeTest.it), {
    skip: testCase(nodeTest.it.skip),
    only: testCase(nodeTest.it.only),
    todo: (name: string) => {
      void nodeTest.it.todo(name);
    },
  });
}

function hook(run: (fn: () => Promise<void>) => void): (fn: Api.HookFn) => void {
  return (fn) => {
    run(async () => {
      await fn();
    });
  };
}

// node:test starts a `before` hook registered at a file's top level the moment it is registered, so
// two top-level beforeAll hooks run at the same time. Bun, and node:test inside a describe, run each
// one after the one before it has finished. Chaining the top-level ones keeps that order on Node, so
// a hook can use what an earlier one made, such as a test database. After one fails the rest don't
// run, as inside a describe; the tests fail on the first. afterAll, beforeEach and afterEach already
// run in order on both runtimes. Each file runs in its own process, so the chain is per file.
let topLevelBefore: Promise<boolean> = Promise.resolve(true);

function topLevelBeforeAll(fn: Api.HookFn): void {
  const run = topLevelBefore.then(async (earlierRan) => {
    if (!earlierRan) return false;
    await fn();
    return true;
  });
  topLevelBefore = run.catch(() => false);
  nodeTest.before(async () => {
    await run;
  });
}

export const describe: typeof Api.describe = makeDescribe();
export const it: typeof Api.it = makeIt();
export const test: typeof Api.test = makeIt();
export const expect: typeof Api.expect = jestExpect as unknown as typeof Api.expect;
export const beforeAll: typeof Api.beforeAll = (fn) => {
  if (suiteDepth > 0) hook(nodeTest.before)(fn);
  else topLevelBeforeAll(fn);
};
export const afterAll: typeof Api.afterAll = hook(nodeTest.after);
export const beforeEach: typeof Api.beforeEach = hook(nodeTest.beforeEach);
export const afterEach: typeof Api.afterEach = hook(nodeTest.afterEach);

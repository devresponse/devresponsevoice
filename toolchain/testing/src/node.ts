// Node 24's side of @devresponse/voice-testing: node:test for structure, Jest's expect for
// assertions. Checked against ./index.ts like the Bun side.

import * as nodeTest from 'node:test';
import { expect as jestExpect } from 'expect';
import type * as Api from './index.ts';

type Suite = (name: string, fn: () => void) => void;
type Case = (name: string, fn: Api.TestFn, options?: Api.TestOptions) => void;
type NodeSuite = (name: string, fn: () => void) => unknown;
type NodeCase = (name: string, options: { timeout?: number }, fn: () => Promise<void>) => unknown;

function suite(run: NodeSuite): Suite {
  return (name, fn) => {
    void run(name, fn);
  };
}

function testCase(run: NodeCase): Case {
  return (name, fn, options) => {
    const timeout = options?.timeout;
    void run(name, timeout === undefined ? {} : { timeout }, async () => {
      await fn();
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

export const describe: typeof Api.describe = makeDescribe();
export const it: typeof Api.it = makeIt();
export const test: typeof Api.test = makeIt();
export const expect: typeof Api.expect = jestExpect as unknown as typeof Api.expect;
export const beforeAll: typeof Api.beforeAll = hook(nodeTest.before);
export const afterAll: typeof Api.afterAll = hook(nodeTest.after);
export const beforeEach: typeof Api.beforeEach = hook(nodeTest.beforeEach);
export const afterEach: typeof Api.afterEach = hook(nodeTest.afterEach);

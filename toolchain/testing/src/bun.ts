// Bun's side of @devresponse/voice-testing: bun:test, unchanged. Checked against ./index.ts
// by tsconfig.bun.json. This is the only file in the repository allowed to import a bun: module.

import * as bunTest from 'bun:test';
import type * as Api from './index.ts';

export const describe: typeof Api.describe = bunTest.describe;
export const it: typeof Api.it = bunTest.it;
export const test: typeof Api.test = bunTest.test;
// bun-types declare `.resolves` and `.rejects` matchers as returning void; at run time they return
// promises, as ./index.ts declares. That is the one cast in this file.
export const expect: typeof Api.expect = bunTest.expect as unknown as typeof Api.expect;
export const beforeAll: typeof Api.beforeAll = bunTest.beforeAll;
export const afterAll: typeof Api.afterAll = bunTest.afterAll;
export const beforeEach: typeof Api.beforeEach = bunTest.beforeEach;
export const afterEach: typeof Api.afterEach = bunTest.afterEach;

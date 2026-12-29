# toolchain/testing

`@devresponse/voice-testing`: one test API for Bun and Node 24 (AGENTS.md rule 7: tests pass on both). Owned by F1.

```ts
import { afterEach, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
```

| Runtime | Loads | Built on |
| --- | --- | --- |
| Bun (`bun test`) | `src/bun.ts`, through the `bun` export condition | `bun:test`, with one fix (below) |
| Node 24 (`node toolchain/testing/src/run-node.ts`) | `src/node.ts`, the `default` condition | `node:test`, with `expect` from Jest's `expect` package |

`src/index.ts` declares the API as types only, and both implementations are typechecked against it, so a test that compiles runs on both runtimes.

## The API

- `describe`, `it` and `test`, with `.skip` and `.only`; `it.todo(name)`.
- `beforeAll`, `afterAll`, `beforeEach`, `afterEach`.
- `expect(value)` with `.not`, `.resolves`, `.rejects` and the matchers in `src/index.ts`: equality, truthiness, numbers, strings, arrays, `toHaveProperty`, `toMatch`, `toThrow`, and `expect.assertions(n)`. A test that calls `expect.assertions(n)` fails on both runtimes unless exactly `n` assertions run in it.
- A timeout per test: `it(name, fn, { timeout: 20_000 })`.

## Where the runtimes differ

Bun 1.4.4's `toMatchObject` treats any two `Date`s as equal, at the top level, nested or in arrays, where Jest's `expect` compares their times. `src/bun.ts` wraps `expect` so that `toMatchObject` (and `.not.toMatchObject`) first compares every `Date` in the expected object with the value in the same place, by time, as Node does; the other matchers come from `bun:test` unchanged. `test/testing.test.ts` holds the cases, so a Bun release that fixes it, or another difference, shows up there.

`expect.assertions(n)` is only recorded by Jest's `expect`; a test runner has to check it, and `node:test` doesn't. `src/node.ts` wraps every test to clear the record before it and check it after it, as `bun:test` does. `test/testing.test.ts` runs `test/fixtures/assertions.fixture.ts` in a child process on the current runtime, once per case, and expects the same result on both.

Node 24's `node:test` starts a `before` hook registered at a file's top level as soon as it is registered, so two top-level `beforeAll` hooks run at the same time. Bun, and `node:test` inside a `describe`, run each one after the one before it has finished. `src/node.ts` chains the top-level ones, so on both runtimes they run in the order they were registered and a hook can use what an earlier one made, such as a test database. After one fails, the later ones and the file's tests don't run and `afterAll` still does, as on Bun. `test/hook-order.test.ts` holds the cases.

Time zone data differs too, outside the test API: `toolchain/ci` pins one release for both runtimes (`toolchain/ci/README.md`, "Time zone data").

## Adding a matcher

Add it to `Matchers` in `src/index.ts` only after checking that `bun:test` and Jest's `expect` behave the same, with `Date`s among the values, then add a case to `test/testing.test.ts` and run it on both runtimes.

## Running tests on Node 24

`bun run test:node` runs every `*.test.ts` file in the repository; pass folders or files to run fewer: `node toolchain/testing/src/run-node.ts modules/webhooks/service`. It runs on Node only and refuses to start on Bun.

`bun test` also picks up files named `*.spec.ts`, `*_test.ts`, `*_spec.ts`, and the same with `.tsx`, `.js`, `.jsx`, `.mts`, `.cts`, `.mjs` and `.cjs`. Node can't run some of them and the convention is `*.test.ts`, so the runner fails, naming the files, when it finds one: otherwise that file would be tested on Bun only.

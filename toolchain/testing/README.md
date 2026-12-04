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
- `expect(value)` with `.not`, `.resolves`, `.rejects` and the matchers in `src/index.ts`: equality, truthiness, numbers, strings, arrays, `toHaveProperty`, `toMatch`, `toThrow`, and `expect.assertions(n)`.
- A timeout per test: `it(name, fn, { timeout: 20_000 })`.

## Where the runtimes differ

Bun 1.4.4's `toMatchObject` treats any two `Date`s as equal, at the top level, nested or in arrays, where Jest's `expect` compares their times. `src/bun.ts` wraps `expect` so that `toMatchObject` (and `.not.toMatchObject`) first compares every `Date` in the expected object with the value in the same place, by time, as Node does; the other matchers come from `bun:test` unchanged. `test/testing.test.ts` holds the cases, so a Bun release that fixes it, or another difference, shows up there.

Time zone data differs too, outside the test API: `toolchain/ci` pins one release for both runtimes (`toolchain/ci/README.md`, "Time zone data").

## Adding a matcher

Add it to `Matchers` in `src/index.ts` only after checking that `bun:test` and Jest's `expect` behave the same, with `Date`s among the values, then add a case to `test/testing.test.ts` and run it on both runtimes.

## Running tests on Node 24

`bun run test:node` runs every `*.test.ts` file in the repository; pass folders or files to run fewer: `node toolchain/testing/src/run-node.ts packages/events`. It runs on Node only and refuses to start on Bun.

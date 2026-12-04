# toolchain/testing

`@devresponse/voice-testing`: one test API for Bun and Node 24 (AGENTS.md rule 7: tests pass on both). Owned by F1.

```ts
import { afterEach, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
```

| Runtime | Loads | Built on |
| --- | --- | --- |
| Bun (`bun test`) | `src/bun.ts`, through the `bun` export condition | `bun:test` |
| Node 24 (`node toolchain/testing/src/run-node.ts`) | `src/node.ts`, the `default` condition | `node:test`, with `expect` from Jest's `expect` package |

`src/index.ts` declares the API as types only, and both implementations are typechecked against it, so a test that compiles runs on both runtimes.

## The API

- `describe`, `it` and `test`, with `.skip` and `.only`; `it.todo(name)`.
- `beforeAll`, `afterAll`, `beforeEach`, `afterEach`.
- `expect(value)` with `.not`, `.resolves`, `.rejects` and the matchers in `src/index.ts`: equality, truthiness, numbers, strings, arrays, `toHaveProperty`, `toMatch`, `toThrow`, and `expect.assertions(n)`.
- A timeout per test: `it(name, fn, { timeout: 20_000 })`.

## Adding a matcher

Add it to `Matchers` in `src/index.ts` only after checking that `bun:test` and Jest's `expect` behave the same, then add a case to `test/testing.test.ts` and run it on both runtimes.

## Running tests on Node 24

`bun run test:node` runs every `*.test.ts` file in the repository; pass folders or files to run fewer: `node toolchain/testing/src/run-node.ts packages/events`. It runs on Node only and refuses to start on Bun.

# Runbook: toolchain/testing

## A test passes on Bun and fails on Node 24 (or the reverse)

1. Run the file on both: `bun test <file>` and `node toolchain/testing/src/run-node.ts <file>`.
2. A matcher behaving differently: use one from `src/index.ts`, which are checked on both, or compare plain values with `toEqual`.
3. Hook order: both runtimes run `beforeAll`, then `beforeEach` and `afterEach` around each test, then `afterAll`. Don't rely on order between sibling `describe` blocks.
4. Timeouts: Node's default is unlimited and Bun's is 5 seconds. Give slow tests `{ timeout }` explicitly.
5. Bun-only APIs (`Bun.*`, `bun:*`) fail on Node. Lint and the composition check catch them before CI does.

## The Node run stops with "Bun would run this file and Node would not"

A test file has a name only `bun test` picks up, such as `a.spec.ts`, `a_test.ts` or `a.test.tsx`. Rename it to `a.test.ts`. A helper that is not a test must not end in `.test`, `_test`, `.spec` or `_spec` before its extension.

## "expect.assertions(n)" fails a test

The test declared `n` assertions and another number ran: an assertion sits in a callback or a `catch` that never ran, or the test makes more assertions than it declares. Both runtimes count every `expect(...)` matcher call in the test body, and not those in hooks.

## "Cannot find module '@devresponse/voice-testing'"

The package doesn't declare it. Add `"@devresponse/voice-testing": "workspace:*"` to its `devDependencies` and run `bun install`.

## Node prints "Type stripping is an experimental feature" or fails on syntax

Use Node 24 (`.node-version`). Node strips types only: `enum`, `namespace` and constructor parameter properties fail there, and relative imports must name the `.ts` file.

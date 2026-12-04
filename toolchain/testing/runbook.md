# Runbook: toolchain/testing

## A test passes on Bun and fails on Node 24 (or the reverse)

1. Run the file on both: `bun test <file>` and `node toolchain/testing/src/run-node.ts <file>`.
2. A matcher behaving differently: use one from `src/index.ts`, which are checked on both, or compare plain values with `toEqual`.
3. Hook order: both runtimes run `beforeAll`, then `beforeEach` and `afterEach` around each test, then `afterAll`. Don't rely on order between sibling `describe` blocks.
4. Timeouts: Node's default is unlimited and Bun's is 5 seconds. Give slow tests `{ timeout }` explicitly.
5. Bun-only APIs (`Bun.*`, `bun:*`) fail on Node. Lint and the composition check catch them before CI does.

## "Cannot find module '@devresponse/voice-testing'"

The package doesn't declare it. Add `"@devresponse/voice-testing": "workspace:*"` to its `devDependencies` and run `bun install`.

## Node prints "Type stripping is an experimental feature" or fails on syntax

Use Node 24 (`.node-version`). Node strips types only: `enum`, `namespace` and constructor parameter properties fail there, and relative imports must name the `.ts` file.

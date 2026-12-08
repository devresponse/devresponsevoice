# Runbook: toolchain/composition

## `bun run composition` fails on a pull request

Each line names the rule, the package or file, and what to do. The common ones:

- `imports.undeclared`: add the package to your `package.json` (exact version, or `"workspace:*"` for an internal one), or use the `node:` prefix for a built-in.
- `imports.internal-boundary` or `deps.internal-boundary`: you reached another domain directly. Use its interface from `@devresponse/voice-contracts` and its fake in tests (AGENTS.md rule 3). If the contract lacks what you need, open a contract change request.
- `imports.vendor-sdk`: move the vendor call into the adapter package for that vendor, behind its interface.
- `imports.test-only`: a fake or a contract suite is imported outside a test, or a file outside the tests imports a test file (one under `test/`, or one named `*.test.ts`). Move the import into `test/` or a `*.test.ts` file. If product code needs something a test file holds, move that thing into `src/`, in a file that imports no fake. Product code gets the real implementation from the composition root.
- `deps.exact-version`: write one exact version in `package.json`, such as `"4.6.7"`, with no `^`, `~`, tag or URL.
- `layout.no-package`, `layout.not-a-workspace` or `layout.not-typechecked`: the folder holds code that the checks cannot reach. Give it a `package.json` with the name the layout lists, then ask F1 or the integrator to add it to the root `workspaces` list and to the `include` list of the root `tsconfig.json`.
- `package.docs`: add `README.md` and `runbook.md` to your package.
- `package.license`: add `"private": true` and `"license": "UNLICENSED"` to the `package.json` it names. Never choose another licence: only Yuri can (LICENSE).
- `todo.issue-link`: put the issue link on the TODO's line, or remove the TODO.

## It fails on `main` after a design change

The `design.*` rules parse the 20.2 tree and the 20.5 tables of `docs/design/devresponse-voice-design.md`. If a design edit changed a folder or an owner, update `workspace-layout.json` in the same pull request. If the edit changed the tables' shape, fix the parser in `src/design.ts` and its tests in `test/design.test.ts`.

## A rule is wrong for one package

Don't add exceptions in code. Give the package its own `internal`, `vendorSdks` or `database` in `workspace-layout.json`, with a `note`, and record the reason in the package's `QUESTIONS.md` (see the root `QUESTIONS.md`, Q6, for the safety net's Twilio exception).

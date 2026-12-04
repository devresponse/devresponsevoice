# Runbook: toolchain/composition

## `bun run composition` fails on a pull request

Each line names the rule, the package or file, and what to do. The common ones:

- `imports.undeclared`: add the package to your `package.json` (exact version, or `"workspace:*"` for an internal one), or use the `node:` prefix for a built-in.
- `imports.internal-boundary` or `deps.internal-boundary`: you reached another domain directly. Use its interface from `@devresponse/voice-contracts` and its fake in tests (AGENTS.md rule 3). If the contract lacks what you need, open a contract change request.
- `imports.vendor-sdk`: move the vendor call into the adapter package for that vendor, behind its interface.
- `package.docs`: add `README.md` and `runbook.md` to your package.
- `todo.issue-link`: put the issue link on the TODO's line, or remove the TODO.

## It fails on `main` after a design change

The `design.*` rules parse the 20.2 tree and the 20.5 tables of `docs/design/devresponse-voice-design.md`. If a design edit changed a folder or an owner, update `workspace-layout.json` in the same pull request. If the edit changed the tables' shape, fix the parser in `src/design.ts` and its tests in `test/design.test.ts`.

## A rule is wrong for one package

Don't add exceptions in code. Give the package its own `internal`, `vendorSdks` or `database` in `workspace-layout.json`, with a `note`, and record the reason in the package's `QUESTIONS.md` (see the root `QUESTIONS.md`, Q6, for the safety net's Twilio exception).

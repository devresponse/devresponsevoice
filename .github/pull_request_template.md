## Work package

<!-- ID and title, for example: F1 Repository and toolchain. Link the card in design section 20.5. -->

## What this changes

## Definition of done (AGENTS.md)

- [ ] Unit tests and contract suites pass on Bun and Node 24
- [ ] Lint passes: no `Bun.*`, import boundaries, no Voice database code in UI or CLI
- [ ] Every route this package owns is implemented (no 501 left)
- [ ] The OpenAPI diff shows no breaking change
- [ ] The package has a `README.md` and a `runbook.md`
- [ ] No TODO without an issue link
- [ ] The branch is named `wp/<id>-<slug>` after this work package, and every changed file is in a folder it owns in `workspace-layout.json` on `main`; or this is a contract change request that changes only `packages/contracts/`. Nothing under `docs/design/` changes. CI checks this from the branch name (`toolchain/ci/src/ownership.ts`)
- [ ] The branch is rebased on today's `main`, so the checks ran against what it merges into (AGENTS.md rule 8)

## Questions and readings

<!-- Anything the design didn't answer: the QUESTIONS.md entry and the reading you chose. -->

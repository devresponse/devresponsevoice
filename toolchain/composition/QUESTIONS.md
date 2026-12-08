# Questions: toolchain/composition

Questions the design didn't answer while fixing the composition check after the review of 5 December 2026, with the reading chosen (AGENTS.md rule 9). The integrator or Yuri can overrule any of them. The questions from building F1 are in the root `QUESTIONS.md`.

### Q1. May the phase 0 scripts use a database driver?

**Design.** Section 19 lists "pg-boss on Bun" among the phase 0 checks, and 20.5 gives P0-1 "one script per row of section 19". The design gives no import rules for `phase0/`. The layout gave the `scripts` kind no database access, so that row's script could not pass the composition check, and the layout is not P0-1's to change (review defect 44).

**Reading.** The `scripts` kind has the database access `driver`. A phase 0 script is run by hand against a throwaway database, is not in the image and is imported by no other package. The kind's other limits stay: it imports only the contracts and the test API.

### Q2. What may code in `infra/` import?

**Design.** 20.2 gives `infra/` to W1-INFRA and W3-AWS, and the cards give W1-INFRA `infra/` and W3-AWS `infra/aws` and `infra/dns-2`. The W1-INFRA card includes "the point-in-time restore script and runbook, with the deletion replay". The design gives no import rules for the folder, and the composition check used to leave it out (review defect 27).

**Reading.** `infra`, `infra/aws` and `infra/dns-2` are in the layout with the new kind `infra`: the contracts, `core`, `db` and the test API, Kysely but no database driver, and no vendor SDK, as for a domain package. The two subfolders are folders of the `infra` package unless W3-AWS gives them their own `package.json`. Once a listed folder holds TypeScript or JavaScript it must be, or be inside, a workspace package that the root typecheck includes (rules `layout.no-package`, `layout.not-a-workspace` and `layout.not-typechecked`). If the restore script needs more, W1-INFRA asks the integrator to widen the entry, with a note.

### Q3. Which files outside the packages do the TODO and kit-database rules read?

**Design.** AGENTS.md rule 7 says "no TODOs without an issue link" and design 6.4 says Voice never connects to the kit's database. Neither says which files the checks read. They used to read only the workspace packages (review defect 27).

**Reading.** Both rules now also read every file outside the packages: the root files, `.github/`, `docs/` and any folder that is not a package yet. They skip `docs/design/`, which no work package edits. Outside a package, a TODO or FIXME counts when it stands in a comment or is written as `TODO:` or `TODO(`, so a sentence about the rule itself, as in `AGENTS.md`, is not a finding. The kit-database rule reads code and configuration files there, not Markdown, which may name the variable to forbid it.

### Q4. Which imports are for tests only, and what is a test file?

**Design.** AGENTS.md rule 3 says the fakes and contract suites in `packages/contracts` are the test doubles, and the contracts README says `/fakes` is for tests only and that only tests import `/suites`. Nothing says how a check tells a test from product code (review defect 14).

**Reading.** `workspace-layout.json` lists `@devresponse/voice-contracts/fakes` and `@devresponse/voice-contracts/suites` under `testOnlyImports`. A file may import them only if it is in its package's `test/` folder or is named `*.test.ts` (AGENTS.md, "Conventions"). This is the stricter reading: a package that wants a local or demonstration mode built on a fake needs the integrator to decide it first.

### Q5. Which versions count as exact?

**Design.** AGENTS.md asks for "exact versions for everything else" than internal dependencies. It does not say whether a pre-release, a tag, an alias or a URL counts (review defect 15).

**Reading.** One full version only, such as `4.6.7`, `5.0.0-rc.1` or `1.0.0+build.5`. Ranges, tags such as `latest`, `npm:` aliases, Git and HTTP URLs and `file:` paths are refused, in every dependency list of every package and of the root `package.json`.

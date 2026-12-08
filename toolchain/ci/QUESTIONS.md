# Questions: toolchain/ci

Questions the design didn't answer while fixing the findings of the review of 5 December 2026, with the reading chosen (AGENTS.md rule 9). The root `QUESTIONS.md` holds F1's earlier questions.

### Q1. From when must the `generate` and `openapi:check` scripts exist?

**Design.** 20.5 (F4) requires the OpenAPI generator and "the OpenAPI diff in CI", and AGENTS.md rule 4 has scripts discovered by name. Neither says what CI does when no package defines them. Root Q13 let the steps pass with a note until F4, and nothing made the scripts mandatory afterwards, so the OpenAPI check could stay green while checking nothing.

**Reading.** The scripts are optional while `packages/api-kit` does not exist. From the moment `packages/api-kit/package.json` exists, at least one package must define each, and the CI step and the merge bot fail otherwise (`src/scripts.ts`, `missingRequiredScript`). F4 may merge in several pull requests, so the pull request that creates `packages/api-kit` must also bring both scripts. This is the stricter reading and is undone by one constant.

### Q2. What ties a pull request's checks to the `main` it merges into, and who may push to `main`?

**Design.** Rule 8: "Nobody pushes to `main` directly", and the integrator merges in dependency order. The design names no GitHub setting, and `main` has no protection rule (root Q9).

**Reading.** This awaits the owner's answer to review item 3 (protect `main` now, with the merge bot under its own identity). Until then the item's "if unanswered" line applies: `main` stays unprotected, and the rule depends on every agent and every token behaving. The files do what files can: `ci.yml` runs on `merge_group`, so a merge queue or the "up to date" rule can be turned on without a file change; the merge bot's job that can write runs no dependency and no package script, commits only generated files, and starts CI on its own commit; the bot recognizes its own commit by what it changed, so a later move to a GitHub App's token cannot make it loop; CI and the bot open an issue when they fail on `main`; and the pull request template asks for a rebase on the day's `main`. README, "Repository settings the workflows rely on", lists the settings the owner would set.

### Q3. What does the server do at start when the runtime reads other time zone data?

**Design.** L-3 and 11.2 step 5 make calling hours depend on the callee's local time, and 5 has Node 24 run the same code as Bun. Nothing says what a process does when its time zone data is not the pinned release.

**Reading.** It refuses to start, in every role, and names `ICU_TIMEZONE_FILES_DIR` (`apps/server/src/tz.ts`). A wrong local time can let a call out after the calling window closes, so no warning-only mode exists. The check lives in `apps/server` until F2's core package can hold it; the release and the canary are repeated there because product code may not import the toolchain, and `test/tz.test.ts` fails when the two copies differ.

### Q4. How do the smoke test and the image check learn what the server needs to start?

**Design.** Rule 4 has each package declare its environment in `env.ts`, discovered by F4's code, which does not exist yet. The checks that start the server are F1's files, which F4 may not edit.

**Reading.** The checks read an optional file F4 owns, `apps/server/check-env.json`, and this process's environment wins over it (`src/env.ts`). CI gives the image job the same Postgres 18 service as the test job and hands `DATABASE_URL` to each container. When F4's discovery of `env.ts` exists, the file can be generated from it or replaced by it.

# Runbook: toolchain/ci

## "Tests and roles" fails on one runtime only

Run the same thing locally: `bun test` or `bun run test:node`, then `bun toolchain/ci/src/smoke.ts` or `node toolchain/ci/src/smoke.ts`. See the `toolchain/testing` runbook for differences between the runtimes.

## "No generated files in the pull request" fails

The branch changed `bun.lock`, an `openapi.json` or `packages/api-client/`. Restore them from `main` (`git checkout origin/main -- bun.lock`, and so on) and push. The merge bot writes them after the merge.

## "Ownership" fails

The step "Ownership: changes stay inside the work package's folders" prints one line per refused path, with the reason. Run it locally from the repository root: `PR_HEAD_REF=$(git branch --show-current) bun toolchain/ci/src/ownership.ts origin/main`.

- **"the branch is not wp/<id>-<slug>":** the branch names no work package that owns a folder. Rename it to `wp/<id>-<slug>` with your package's ID from `workspace-layout.json`, and open the pull request again from the new branch. The integrator's branches start with `wp/integrator-`, `wp/review-` or `wp/int-`.
- **"<ID> does not own it":** the pull request changes another package's folder, or a root file. Take the change out and ask the owner or the integrator for it (AGENTS.md rule 1). A new package's folder must be in `workspace-layout.json` on `main` first, because the check reads the base's layout; the integrator adds it.
- **"contracts are read-only":** the pull request changes `packages/contracts/` and something else. Split it: a contract change request is its own pull request that touches only `packages/contracts/` (design 20.3.3).
- **"the design changes only with Yuri's approval":** take the change to `docs/design/` out and raise the question in your package's `QUESTIONS.md` (AGENTS.md rule 9). An approved change comes from the integrator on a branch named `wp/design-<slug>`.
- **"No head branch" (exit 2):** `PR_HEAD_REF` is empty. The workflow sets it from `github.head_ref`, which is empty outside a pull request; the step must keep its `if: github.event_name == 'pull_request'`.
- **"git diff against ... failed" (exit 2):** the base isn't fetched. The checkout step of the checks job needs `fetch-depth: 2`.

The check trusts the branch name, so it is no substitute for review (README, "The ownership check").

## "Image" fails

Build and check locally: `docker build --build-arg RUNTIME=bun --build-arg INSTALL_FLAGS= -t voice:bun .`, then `bun toolchain/ci/src/image.ts voice:bun bun`. A role that doesn't answer prints its container log. An OCR checksum failure during the build means the npm package changed; never just update the checksum: check the new file's origin first.

## The merge bot fails

A failed run opens the issue "The merge bot failed on main", or adds a comment to the open one. Close the issue when a later run passes.

- **Push rejected by branch protection:** the bot needs an identity the rule on `main` lets through (README, "Repository settings the workflows rely on"; root QUESTIONS.md, Q9).
- **"main moved during this run":** not a failure; the run for the newer merge regenerates.
- **A `generate` script or the typecheck fails:** `main` itself is broken. Fix forward with a pull request; the bot runs again after it merges.
- **"No package defines ...":** `packages/api-kit` exists and no package has the `generate` script. F4 adds it (README, "Scripts that become required").
- **`bun install --frozen-lockfile` fails:** the lock the bot was about to commit is not one a release build accepts. Run `bun toolchain/ci/src/regenerate.ts` locally on `main` to see why; nothing was committed.
- **"not a generated file; the merge bot commits only generated files":** a generator wrote outside `bun.lock`, `openapi.json` and `packages/api-client/`, or something else in the first job changed a file. Find it in the first job's log. The second job commits nothing until it is fixed.
- **The run stops with "The newest commit changed only generated files":** not a failure. It is the bot's own commit, and regenerating after it would loop.

## The issue "CI failed on main"

CI failed on a push to `main` or in the run the merge bot starts on its own commit. Two pull requests that were each green can do this together when the second was not checked against the first. Fix `main` first, with a pull request, and tell the packages that rebased onto the broken commit. The lasting cure is the branch rule in README, "Repository settings the workflows rely on".

## "OpenAPI breaking-change check" fails with "No package defines"

`packages/api-kit` exists and no package defines the `openapi:check` script, or it is misspelled. Add it to the package that owns the OpenAPI document (README, "Scripts that become required").

## Postgres doesn't come up in CI

The service is `pgvector/pgvector:pg18` with trust auth, checked by `pg_isready`. If the image tag moved and broke something, pin a specific pgvector tag in `.github/workflows/ci.yml`.

## "time zone data" test fails

The runtime read time zone data other than the pinned release: `ICU_TIMEZONE_FILES_DIR` isn't set to the full path of `toolchain/ci/tz` (README "Time zone data"), or it was set after the process started. Set it in the shell that starts `bun test` or Node, then run again. In CI it comes from the workflow's `env`; in the image, from the `Dockerfile`.

## Updating the time zone data

When IANA publishes a tz release that changes North American rules, or Node 24 moves to a newer one:

The weekly workflow "Time zone watch" opens the issue "Newer time zone data may be available" when `unicode-org/icu-data` publishes a newer release. Read the release's NEWS for Canada and the United States first: a change there changes calling hours.

1. Download the four `.res` files for the release from `tzdata/icunew/<release>/44/le` in `unicode-org/icu-data` into `toolchain/ci/tz`, and record their SHA-256 in `TZ_FILES` in `src/tz.ts` and in the README. Replace `tz/LICENSE` with that repository's current `LICENSE` file.
2. Set `TZ_VERSION` in `src/tz.ts` and in `apps/server/src/tz.ts` to the release. Keep `TZ_CANARY`, in both files, unless the release changes that zone.
3. Run the tests on both runtimes with `ICU_TIMEZONE_FILES_DIR` set, and build and check both images.

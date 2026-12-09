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

A build that stops at `apt-get update` could not reach Debian's archive, and refuses to build an image without Debian's updates (`Dockerfile`, `APT::Update::Error-Mode=any`). Run it again later; if it keeps failing, check Debian's status before anything else.

## "Publish the checked images" fails

It runs only on `main` (README, "Publishing the checked images"). A failure opens the issue "CI failed on main". Staging keeps running the image `main-bun` named before.

- **"refused a token to read and write", or a push that ends in `denied` or `permission_denied`:** the job lost `packages: write`, or the package `devresponsevoice` exists and doesn't let this repository write it. In GitHub, the `devresponse` account's profile, **Packages**, `devresponsevoice`, **Package settings**, **Manage Actions access**: add the repository `devresponsevoice` with the **Write** role. Then start CI on `main` by hand (below).
- **"was built from commit …, not …":** the image handed over is not this run's. Never tag an image by hand. Start CI on `main` by hand, which builds, checks and publishes again.
- **"voice-bun.tar is missing":** the image job didn't save its image. The condition on its two hand-over steps must be the `publish` job's own (`test/repo.test.ts` checks this).
- **"Could not read main's newest commit":** GitHub's API failed; start CI on `main` by hand once it answers.
- **Not failures:** "Nothing published: main has moved on" (the newer commit's run publishes), "Nothing published: this is the merge bot's own commit" (the run the merge bot starts publishes it), "main moved past … while this run published" (the `sha-` tags are there; the newer run moves `main-`), and "is published already" (the first image published for a commit keeps its tag).

**Start CI on `main` by hand** to publish `main`'s head again, for example when the merge bot's run never came: Actions, **CI**, **Run workflow**, branch `main`. The `sha-` tags that exist keep their images, and `main-bun` and `main-node` move to `main`'s head.

**Staging hasn't picked up a new image:** Railway caches what a tag names for up to a few hours (infra QUESTIONS.md Q13); redeploy the service in Railway to deploy now.

## The merge bot fails

A failed run opens the issue "The merge bot failed on main", or adds a comment to the open one. Close the issue when a later run passes.

- **"main refused the push":** `main` has its rule and the bot pushed without the app: the variable `MERGE_BOT_APP_ID` is empty. Set up the app (README, "Protecting main", steps 1 to 4). If the step "Get the merge bot's token" did run, the app is missing from the rule's bypass list (step 5).
- **"Get the merge bot's token" fails:** its error names the cause. "does not belong to the app": the secret `MERGE_BOT_PRIVATE_KEY` is not the key of the app `MERGE_BOT_APP_ID` names, or the key was deleted; generate a new key and replace the secret. "not installed": install the app on this repository. "Contents: Read and write": give the app that permission, then accept it on the installation (GitHub asks the owner by email). "not a private key": paste the whole `.pem` file, both marker lines included.
- **"main moved during this run":** not a failure; the run for the newer merge regenerates.
- **A `generate` script or the typecheck fails:** `main` itself is broken. Fix forward with a pull request; the bot runs again after it merges.
- **"No package defines ...":** `packages/api-kit` exists and no package has the `generate` script. F4 adds it (README, "Scripts that become required").
- **`bun install --frozen-lockfile` fails:** the lock the bot was about to commit is not one a release build accepts. Run `bun toolchain/ci/src/regenerate.ts` locally on `main` to see why; nothing was committed.
- **"not a generated file; the merge bot commits only generated files":** a generator wrote outside `bun.lock`, `openapi.json` and `packages/api-client/`, or something else in the first job changed a file. Find it in the first job's log. The second job commits nothing until it is fixed.
- **The run stops with "The newest commit changed only generated files":** not a failure. It is the bot's own commit, and regenerating after it would loop.

## The issue "CI failed on main"

CI failed on a push to `main` or in the run the merge bot starts on its own commit. Two pull requests that were each green can do this together when the second was not checked against the first. Fix `main` first, with a pull request, and tell the packages that rebased onto the broken commit. The lasting cure is the rule on `main`, which merges a pull request only when its branch is up to date with `main` (README, "Protecting main").

## A pull request can't merge

With the rule on `main` on (README, "Protecting main"):

- **"This branch is out of date with the base branch":** something merged after the branch's checks ran. Update the branch ("Update branch", or merge `main` into it), let the checks run, then merge.
- **A required check stays "Expected, waiting for status to be reported":** no job reports that name. A job was renamed or removed: put the name back, or change `github/main-ruleset.json` (the test in `test/repo.test.ts` says which) and ask the owner to change the rule to match.
- **"Changes must be made through a pull request" on a push to `main`:** nobody pushes to `main`; open a pull request. Only the merge bot's app may push there.

## "OpenAPI breaking-change check" fails with "No package defines"

`packages/api-kit` exists and no package defines the `openapi:check` script, or it is misspelled. Add it to the package that owns the OpenAPI document (README, "Scripts that become required").

## "Secret scan" fails

The log of the scan step that failed names the rule, the file, the line and the commit, with the value redacted; the Security tab has the same findings. A failure only in "Scan the history" means the value is gone from the tree but still in a commit.

1. **Decide whether it is real.** A key, token or password anybody could use is real, even if it was only for testing. Run the scan locally to see the value (README, "Security checks"; leave out `--redact` on your own machine only, never in CI, whose logs are public).
2. **A real secret: rotate it first,** at the vendor or in the kit, before anything else. Removing it from the branch doesn't help: it is in the history, and on a public repository it must be taken as known. Then remove it. On your own branch, rewrite the branch so no commit holds it; on `main`, the history stays, and the weekly scan reports it until the integrator adds the allowance for that one commit that `.gitleaks.toml` describes, once the secret is revoked.
3. **A made-up value in a test:** change the test so the value no longer looks like a secret, for example a shorter value or one built at run time. Only if the test needs that exact value, add an allowance to `.gitleaks.toml` fenced to the bundled rule, the file and the exact value, like the ones there. Never allowlist a folder or a pattern: `test/repo.test.ts` refuses it.
4. **A value in the formats of the kit or a webhook secret** (`drk_live_`, `drk_test_`, `drkcsec_`, `drkc_`, `whsec_`): these rules are never allowlisted. A test builds such a value at run time from shorter parts, as `phase0/test/signatures.test.ts` does.

## "Dependency audit" fails

The step "Audit the libraries" lists each advisory with its GHSA ID, the library and the versions affected.

- **Upgrade** the library to a fixed version in the `package.json` that pins it, or the library that pulls it in, and push. `bun audit fix --dry-run` shows what would change. Don't commit `bun.lock` (AGENTS.md rule 6).
- **No fix yet, or the code can't be reached:** add `--ignore=<GHSA ID>` to the audit step in `.github/workflows/security.yml`, with a comment above it that gives the library, why it can't be reached, who accepted it and when, and the date to look again. Remove it once a fix is out.
- **The install fails with "blocked by minimum-release-age":** see "A new library version is refused" below.

## "Dependabot alerts" fails

It runs on Mondays and by hand only. The log lists each open alert with its GHSA ID, the library and the manifest. Fix it as for "Dependency audit", then dismiss nothing by hand: the alert closes itself when `main` no longer has the version. "Could not list the Dependabot alerts" means the setting is off (README, "Repository settings the workflows rely on").

## "Image scan" fails

The gate step prints a table: the package, the vulnerability, the installed and the fixed version.

- **A library under `/app/node_modules`:** upgrade it as for "Dependency audit".
- **A Debian package** of the base image: each runtime stage of the `Dockerfile` installs Debian's updates (`apt-get upgrade`), so a finding that stays means the fixed package is not in Debian's archive yet, or the upgrade held it back; the gate step's table names the fixed version. Run the scan again in a day or two. If it must merge sooner, accept the ID in `.trivyignore` with a date to look again a week out. A newer patch release of the runtime can also bring a newer base: move `BUN_VERSION` or `NODE_VERSION` with `packageManager` in `package.json` or `.node-version` (a test keeps them equal), and run everything on both runtimes.
- **npm, npx, corepack or yarn** in the Node image: the `Dockerfile` removes them, because the server never runs them. Remove the new one the same way.
- **No fix can be taken yet, or the code can't be reached:** add the ID to `.trivyignore` with the comment its header asks for.

## CodeQL finds something

The check passes, and the finding shows on the pull request and in the Security tab under code scanning. Fix it in the pull request, or, if it is wrong, dismiss it in the Security tab with the reason; never turn the query off. If the job itself fails, read its log: a failed analysis is not a finding.

## A new library version is refused

`bun install` or `bun add` stops with "blocked by minimum-release-age": the version was published less than 24 hours ago (`bunfig.toml`, `minimumReleaseAge`). Wait until it is a day old, or pin the version before it. Never lower the setting to get a fix in sooner; for an urgent security fix, ask Yuri, and add the one library to `minimumReleaseAgeExcludes` in `bunfig.toml` until the next day.

## The issue "A security check failed on main"

A security check failed on a push to `main`, in a run started by hand or in the weekly run. The run linked in the issue names the check; fix it as above, with a pull request. A weekly failure with no change in the repository means a new advisory or a new rule found something already on `main`. Close the issue when a later run passes.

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

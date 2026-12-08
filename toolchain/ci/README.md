# toolchain/ci

`@devresponse/voice-ci`: the scripts behind `.github/workflows/ci.yml` and `merge-bot.yml`. Owned by F1.

| Script | Does | Run by |
| --- | --- | --- |
| `src/smoke.ts` | Starts `apps/server` in every role on the runtime running it and checks `/healthz`. The server gets this process's environment and the values in `apps/server/check-env.json` (below) | CI, on Bun and Node 24; `bun run smoke` |
| `src/image.ts <image> <bun\|node>` | Checks a built image: every role answers `/healthz` on the right runtime and stops cleanly, the image refuses to start without `ROLE`, the OCR data is in `/opt/ocr`, the runtime reads the pinned time zone data, and it doesn't run as root. Each container gets the checks' environment (below) | CI, for both images |
| `src/env.ts` | The environment both checks give the server | `src/smoke.ts`, `src/image.ts` |
| `src/tz.ts` | The pinned time zone release, its files' checksums and its canary; `test/tz.test.ts` fails on a runtime that reads other data, or when a file differs | Tests on both runtimes; `src/image.ts` |
| `src/tz-watch.ts` | Reads release names on standard input and fails when one is newer than the pinned release | `.github/workflows/tz-watch.yml`, weekly |
| `src/generated.ts [base]` | Fails if the branch changes `bun.lock`, an `openapi.json` or `packages/api-client/` (AGENTS.md rule 6) | CI, on pull requests |
| `src/ownership.ts [base]` | Fails if the pull request changes a file its branch's work package doesn't own (AGENTS.md rules 1, 2 and 8). The branch comes from `PR_HEAD_REF` (below) | CI, on pull requests |
| `src/generated.ts --staged` | Fails unless something is staged and every staged path is a generated file | The merge bot, before it commits |
| `src/each.ts <script>` | Runs a package script in every package that defines it, in layout order. Fails when the script is required and no package defines it (below) | CI, for `openapi:check` |
| `src/regenerate.ts [--stage]` | `bun install`, every package's `generate` script, `bun install` again (a generator can write a `package.json`, as for the API client), then `bun install --frozen-lockfile` to prove the lock is one a release build accepts. With `--stage`, stops at once when the newest commit changed only generated files (the bot's own commit, whoever pushed it), and otherwise adds the changed generated files to the git index | The merge bot, after each merge to `main` |
| `no-bun-global.grit` | A Biome plugin (`biome.json`, `plugins`): refuses the Bun global reached as a property, such as `globalThis.Bun`, which Biome's `noRestrictedGlobals` does not see | `bun run lint` |

Scripts are found by name (`src/scripts.ts`), so a package registers one by adding it to its own `package.json`. No list in this folder changes when F4 adds the OpenAPI generator.

## Scripts that become required

While `packages/api-kit` does not exist, a step that finds no `generate` or `openapi:check` script passes with a note. From the moment `packages/api-kit/package.json` exists, at least one package must define each of them, spelled exactly so: the OpenAPI step in CI and the merge bot fail otherwise, and say which script is missing. F4's card requires both (design 20.5), so a check that stayed green without them would be checking nothing (QUESTIONS.md, Q1).

## The environment the checks give the server

`src/smoke.ts` starts the server with this process's whole environment, so it reads the pinned time zone data and, in CI, `DATABASE_URL`. `src/image.ts` gives each container only the variables named in `apps/server/check-env.json` and `DATABASE_URL`, and rewrites `localhost` in a value to `host.docker.internal`, which it maps to the machine that runs the container; CI's image job has the same Postgres 18 service as the test job. `apps/server/check-env.json` is an optional JSON object of names and string values that F4 owns. A value in this process's environment wins over the file. So when the server comes to validate more of its environment at start, its owner adds the names to that file and nothing here changes.

## The ownership check

`src/ownership.ts` holds a pull request to the folders its work package owns (AGENTS.md rules 1 and 2; design 20.2 and 20.3.3). CI runs it on pull requests only, after the generated-files step:

```
PR_HEAD_REF=<branch> bun toolchain/ci/src/ownership.ts [base]
```

- **The branch** is read from the environment variable `PR_HEAD_REF`, which `ci.yml` sets from `github.head_ref`. It is never written into a shell line, because the author of the pull request chooses it. A second argument is read only when the variable is empty. With no branch, the script exits 2.
- **The base** defaults to `HEAD^1`, the base side of the merge commit GitHub checks out for a pull request. The changed files are those of `git diff <base>...HEAD`, with both sides of a rename.
- **The owners** come from `workspace-layout.json` as it is on the base, so a pull request can't give itself a folder. The deepest owned folder that holds a path decides. Outside the packages, F1 owns `toolchain/`, `.github/` and every file directly in the root except `STATUS.md`; the integrator owns `STATUS.md` and `docs/`; W1-OPS owns `docs/runbooks/` (`SHARED_FOLDERS` and `ROOT_FILES_OF_THE_INTEGRATOR` in the source).

The branch name decides what the pull request may change. The prefixes are constants in the source (`BRANCH_PREFIX`, `INTEGRATOR_BRANCHES`, `DESIGN_BRANCHES`); letter case doesn't matter, and something must follow the prefix:

| Branch | May change |
| --- | --- |
| `wp/<id>-<slug>`, where `<id>` is a work package that owns a folder, such as `wp/f4-routes` | The folders that work package owns. Or `packages/contracts/` and nothing else, which is a contract change request (design 20.3.3) |
| `wp/integrator-<slug>`, `wp/review-<slug>`, `wp/int-<slug>` | Anything except `docs/design/`. These are the integrator's branches |
| `wp/design-<slug>` | Anything, `docs/design/` included. It is the integrator's branch for a design change that Yuri approves, with what must follow in the same pull request, such as `workspace-layout.json` |
| Any other name | Nothing: the check fails and says the branch names no work package |

The script exits 0 when every change is allowed, 1 with one line per refused path, and 2 when it can't run (no branch, a base that isn't fetched, no layout).

What it does not do:

- **It trusts the branch name.** Anybody who can push a branch can name it `wp/integrator-x` or `wp/design-x`. The check stops mistakes, not a person or an agent that means to get around it.
- **It runs from the pull request's own tree,** so a pull request that changes `src/ownership.ts` is judged by its own copy.
- **It does not judge a contract change request.** A pull request that changes only `packages/contracts/` passes from any work package's branch; whether the change is right is the integrator's review.
- **It does not see Yuri's approval.** A branch named `wp/design-<slug>` may change the design; that he approved the change is for the person who merges to know.

So the check counts only with the branch rule on `main` (next section): a required check, a required review, and nobody pushing to `main` directly. Until the owner sets that, rules 1 and 2 still depend on everybody behaving (QUESTIONS.md, Q2).

## Repository settings the workflows rely on

Files can't set these. The owner sets them in GitHub, and until then the rule they back is only written down (QUESTIONS.md, Q2):

- **Branch protection on `main`:** require a pull request, require the checks `Typecheck, lint, composition`, `Tests and roles on bun`, `Tests and roles on node`, `Image on bun` and `Image on node`, require the branch to be up to date before merging (or turn on a merge queue: `ci.yml` already runs on `merge_group`), no force pushes, no deletion, no bypass for administrators. Without "up to date", two pull requests that are each green can break `main` together. The ownership check is a step of `Typecheck, lint, composition`, so it is required with that check, and it means little until a review is required too, because it trusts the branch name (above).
- **The merge bot's identity:** with protection on, the bot needs an identity the rule lets through, such as a GitHub App. `merge-bot.yml` then pushes with that App's token in its `push` job. The bot already recognizes its own commit whatever identity pushed it (`src/generated.ts`, `isRegeneration`).
- **Issues** must be enabled: the workflows open an issue when CI fails on `main`, when the merge bot fails, and when newer time zone data exists.

## The merge bot's two jobs

`regenerate` runs the install, the generators and the typecheck with a token that can only read, and uploads the changed generated files as one patch. `push` runs no dependency and no package script: it applies the patch, runs `src/generated.ts --staged` so nothing but generated files can be committed, pushes, and starts `ci.yml` on the new commit (`workflow_dispatch`), because a push made with the workflow's own token starts no workflow. That run installs and builds both images with the lock frozen, as a release build does.

## Time zone data

Calling windows depend on the callee's local time (design L-3, 11.2 step 5), so both runtimes must read the same time zone data. They don't by default: Bun 1.4.4's built-in data is older than IANA tz 2026e, and from 2026-11-01 it puts British Columbia, Alberta, Manitoba and the Northwest Territories an hour behind Node 24, which has 2026e.

`tz/` holds ICU's time zone files for tz 2026e (`zoneinfo64.res`, `timezoneTypes.res`, `metaZones.res`, `windowsZones.res`), from `tzdata/icunew/2026e/44/le` in the `unicode-org/icu-data` repository. They are redistributed under the Unicode License V3: `tz/LICENSE` is that repository's licence file, unchanged, and it travels with the files into the image (`/opt/icu-tz/LICENSE`). ICU reads them from the folder named by `ICU_TIMEZONE_FILES_DIR`, once, when the process starts; setting the variable from inside a running process does nothing. So:

- CI sets it for every job (`.github/workflows/ci.yml`).
- The image copies `tz/` to `/opt/icu-tz` and sets it for both runtimes (`Dockerfile`); `src/image.ts` checks it.
- The server checks it at start and refuses to run on other data (`apps/server/src/tz.ts`, which repeats the release and the canary because product code may not import the toolchain; `test/tz.test.ts` fails when the two differ).
- Locally, set it to the full path of `toolchain/ci/tz` in your shell profile, for example `export ICU_TIMEZONE_FILES_DIR="$HOME/repos/devresponsevoice/toolchain/ci/tz"`, or on Windows `setx ICU_TIMEZONE_FILES_DIR C:\path\to\devresponsevoice\toolchain\ci\tz`. Without it, `test/tz.test.ts` fails on Bun and says so.

A weekly workflow (`.github/workflows/tz-watch.yml`) lists the releases published in `unicode-org/icu-data` and opens an issue when one is newer than the pinned release.

SHA-256 of the files, which `test/tz.test.ts` checks against `TZ_FILES` in `src/tz.ts` and against this table:

| File | SHA-256 |
| --- | --- |
| `metaZones.res` | `5b484c7f02c99d5164208ce84e18fba67c6314d77cf60503e2b19f708b66c6da` |
| `timezoneTypes.res` | `5e77ce5afb7374a36cbe3be197d0a6deaa919e6f672c2a372f7a9d91b7f8534f` |
| `windowsZones.res` | `b8c3a7adb94fd659f8203ee4af4dc72a4e6b14566baac1855c493096f337184b` |
| `zoneinfo64.res` | `5a168fb78cccfc872f9a50e91facf0bf8b7204a6c4f92fe5c64a8165e9e62448` |

# toolchain/ci

`@devresponse/voice-ci`: the scripts behind `.github/workflows/ci.yml` and `merge-bot.yml`, and the tests that keep every workflow, including `security.yml`, in shape (`test/repo.test.ts`). Owned by F1.

| Script | Does | Run by |
| --- | --- | --- |
| `src/smoke.ts` | Starts `apps/server` in every role on the runtime running it and checks `/healthz`. The server gets this process's environment and the values in `apps/server/check-env.json` (below) | CI, on Bun and Node 24; `bun run smoke` |
| `src/image.ts <image> <bun\|node>` | Checks a built image: every role answers `/healthz` on the right runtime and stops cleanly, the image refuses to start without `ROLE`, the OCR data is in `/opt/ocr`, the runtime reads the pinned time zone data, and it doesn't run as root. Each container gets the checks' environment (below) | CI, for both images |
| `src/env.ts` | The environment both checks give the server | `src/smoke.ts`, `src/image.ts` |
| `src/tz.ts` | The pinned time zone release, its files' checksums and its canary; `test/tz.test.ts` fails on a runtime that reads other data, or when a file differs | Tests on both runtimes; `src/image.ts` |
| `src/tz-watch.ts` | Reads release names on standard input and fails when one is newer than the pinned release | `.github/workflows/tz-watch.yml`, weekly |
| `src/generated.ts [base]` | Fails if the branch changes `bun.lock`, an `openapi.json` or `packages/api-client/` (AGENTS.md rule 6) | CI, on pull requests |
| `src/ownership.ts [base]` | Fails if the pull request changes a file its branch's work package doesn't own (AGENTS.md rules 1, 2 and 8). The branch comes from `PR_HEAD_REF` (below) | CI, on pull requests |
| `src/migration-order.ts [base]` | Fails if the pull request adds a migration that sorts before or with the latest migration on the base, or changes or removes a migration that is on the base (AGENTS.md rule 5). The runner in `packages/db` refuses to start where a later migration is applied, or where an applied one changed, so such a pull request would stop staging (below) | CI, on pull requests |
| `src/generated.ts --staged` | Fails unless something is staged and every staged path is a generated file | The merge bot, before it commits |
| `src/app-token.ts` | Mints the merge bot's GitHub App token: signs a JSON Web Token with the app's private key, finds the app's installation on this repository, and asks for a token that can only write this repository's contents, for an hour. Masks it, and hands it on with the app's bot identity as step outputs (below, "Protecting main") | The merge bot, before it commits |
| `src/publish.ts <folder>` | Publishes the two images the image job checked, saved in the folder, to `ghcr.io/devresponse/devresponsevoice`: `sha-<commit>-bun` and `sha-<commit>-node`, then `main-bun` and `main-node` on the same digests, while the commit is `main`'s head (below, "Publishing the checked images") | CI, on `main` |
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
- **It does not see Yuri's approval.** A branch named `wp/design-<slug>` may change the design; that Yuri approved the change is for the person who merges to know.

So the check counts only with the rule on `main` (below, "Protecting main"): a required check, and nobody pushing to `main` directly. No review is required (Yuri, 8 December 2026), so a branch named to get around the check is caught only by whoever merges it. Until the owner turns the rule on, rules 1 and 2 still depend on everybody behaving (QUESTIONS.md, Q2).

## The migration order check

`src/migration-order.ts` holds a pull request to the order of AGENTS.md rule 5. Every package's migrations run in the order of the UTC time that starts their names, and the runner in `packages/db` refuses to start when a file it applied changed or disappeared, or when a new file sorts before one it already applied. Staging applies `main` on every merge, so a pull request that broke the order would merge cleanly and then stop staging. CI runs the check on pull requests only, after the ownership step:

```
bun toolchain/ci/src/migration-order.ts [base]
```

- **A migration** is a `.sql` file whose name starts with a 14-digit UTC time and an underscore, in a folder named `migrations` of a package under `apps/` or `packages/`. The runner checks the rest of the name.
- **The base** defaults to `HEAD^1`, as for the ownership check. The pull request's changes are those of `git diff <base>...HEAD`, without rename detection, so a renamed migration counts as one removed and one added.
- **It fails** for each added migration whose time isn't later than that of the latest migration on the base, and for each migration on the base that the pull request changes or removes. The fix is to rename the new file to the current UTC time, or to add a new migration instead of changing an old one.

The script exits 0 when the order holds, 1 with one line per refused file, and 2 when git can't compare with the base, such as a base that isn't fetched.

## Repository settings the workflows rely on

Files can't set these. The owner sets them in GitHub, and until then the rule they back is only written down (QUESTIONS.md, Q2):

- **The rule on `main`, and the merge bot's GitHub App:** below, "Protecting main".
- **The container package** `devresponsevoice`: the first publish created it under the `devresponse` account, linked to this repository, and public (9 December 2026: a pull of `main-bun` without signing in works). Keep it public (infra/runbook.md, setup step 3). A package made any other way must give this repository write access (runbook, "Publish the checked images" fails).
- **Issues** must be enabled: the workflows open an issue when CI fails on `main`, when the merge bot fails, when a security check fails on `main` or in the weekly run, and when newer time zone data exists.
- **Security** (Settings, in the Security section): secret scanning with push protection, which refuses a push that holds a known provider's key before it reaches GitHub; private vulnerability reporting, which `SECURITY.md` sends reports to; and Dependabot alerts, which the weekly `Dependabot alerts` job reads. Leave CodeQL's "default setup" off: GitHub refuses the results of `security.yml`'s CodeQL job while it is on.

## Protecting main

Review item 3 (Yuri, 8 December 2026): nobody pushes to `main`, the owner included. Every change arrives through a pull request whose checks pass on a branch that is up to date with `main`, and no approval is needed. The one exception is the merge bot, which commits the regenerated files: it pushes as its own GitHub App, and only that app may bypass the rule.

**The rule** is `github/main-ruleset.json`, a ruleset to import into GitHub. It covers the default branch and:

- refuses deleting it and force pushes to it;
- takes changes only through a pull request, with no approval required;
- requires the checks every pull request reports, from GitHub Actions: `Typecheck, lint, composition`, `Tests and roles on bun` and `on node`, `Image on bun` and `on node` (`ci.yml`), and `Secret scan`, `Dependency audit`, `Image scan on bun` and `on node` and `Analyze (javascript-typescript)` (`security.yml`);
- requires the branch to be up to date with `main` before it merges, so two pull requests that are each green can't break `main` together. After a merge, an open pull request shows "This branch is out of date": update it (the "Update branch" button), let the checks run again, then merge.

`test/repo.test.ts` keeps the file honest: the required checks are exactly the jobs that run on every pull request, so a new or renamed job fails the test until the file names it. The file changes nothing in GitHub by itself: when it changes, the owner edits the rule to match (Settings, Rules, Rulesets, "Protect main").

**The merge bot's app.** `merge-bot.yml`'s `push` job runs `src/app-token.ts` with the repository variable `MERGE_BOT_APP_ID` and the secret `MERGE_BOT_PRIVATE_KEY`, commits as the app's bot user and pushes with the app's token. The key reaches that one step, and the token can only write this repository's contents, for an hour. While the variable is empty, the bot pushes with the workflow's own token as before, which works only while `main` has no rule. The bot recognizes its own commit by what it changed, whoever pushed it (`src/generated.ts`, `isRegeneration`), so a push by the app, which does start workflows, can't make it loop.

**The owner's steps**, in this order, so the bot is never locked out:

1. Signed in as `devresponse`, the account that owns the repository, open [this link to create the app](https://github.com/settings/apps/new?name=DevResponse%20Voice%20merge%20bot&description=Commits%20the%20regenerated%20lock%20file%2C%20OpenAPI%20document%20and%20API%20client%20to%20main%20in%20devresponse%2Fdevresponsevoice.&url=https%3A%2F%2Fgithub.com%2Fdevresponse%2Fdevresponsevoice&public=false&webhook_active=false&contents=write). It fills in the name, no webhook, "Only on this account", and one permission: Repository, Contents, Read and write. Change the name if GitHub says it is taken, then choose "Create GitHub App".
2. On the app's page, note the App ID, then choose "Generate a private key": a `.pem` file downloads.
3. Choose "Install App", then `devresponse`, "Only select repositories", `devresponsevoice`, and "Install".
4. In the repository, Settings, Secrets and variables, Actions: add the variable `MERGE_BOT_APP_ID` with the App ID, and the secret `MERGE_BOT_PRIVATE_KEY` with the whole `.pem` file. Then delete the downloaded file: GitHub can always generate a new key.
5. Settings, Rules, Rulesets, New ruleset, "Import a ruleset": choose `toolchain/ci/github/main-ruleset.json` from your clone. Under "Bypass list", "Add bypass", choose the app, keep "Always allow", and choose "Create".

The next merge that changes a generated file shows it worked: the merge bot's run has the step "Get the merge bot's token", and the commit "Regenerate generated files" is by the app's bot. If the bot fails instead, it opens the issue "The merge bot failed on main" (runbook, "The merge bot fails").

## The merge bot's two jobs

`regenerate` runs the install, the generators and the typecheck with a token that can only read, and uploads the changed generated files as one patch. `push` runs no dependency and no package script: it applies the patch, runs `src/generated.ts --staged` so nothing but generated files can be committed, mints the app's token (above), commits, pushes, and starts `ci.yml` on the new commit (`workflow_dispatch`). That run installs and builds both images with the lock frozen, as a release build does. A push with the workflow's own token starts no workflow, and one with the app's token starts CI with the lock unfrozen, as after any merge, so the dispatched run is the one that checks the committed lock.

## Publishing the checked images

Production runs the exact image staging tested, from GitHub's container registry (infra QUESTIONS.md Q3, Yuri, 9 December 2026). On `main`, a merge (`push`) and the run the merge bot starts (`workflow_dispatch`) end with the `publish` job, which runs only when the checks, the tests and both image checks passed:

- **The image that was checked, not a rebuild.** The image job builds each image with the labels `org.opencontainers.image.revision` (the commit) and `org.opencontainers.image.source` (this repository, which links the package to it), and with no provenance or SBOM attestation, so each image is one manifest and the digest Railway runs is the digest its tags name. After its check, on the runs that publish, it saves the image (`docker save`) and hands it to the `publish` job as the artifact `image-<runtime>`, kept for a day. `src/publish.ts` loads both and refuses one whose revision label is not the run's commit, before it pushes either.
- **`sha-<commit>-<runtime>`** names the commit an image was built from. The first image published for a commit keeps the tag: a later run for the same commit (a re-run, or a run started by hand) finds the tag and pushes nothing, so a digest never loses its commit, and a person promoting a digest finds its commit by this tag (infra/runbook.md, "Promote to production").
- **`main-bun` and `main-node`** move once both `sha-` tags exist, and only while the commit is still `main`'s head, read from GitHub just before. The script copies the `sha-` tag's manifest byte for byte, so both tags name one digest, and reads the tag back to prove it. Staging follows `main-bun` (infra/src/topology.ts).
- **Which run publishes a commit.** Nothing is published for a commit `main` has moved past: the run for the newer commit publishes. The push run of the merge bot's own commit (`src/generated.ts`, `isRegeneration`) publishes nothing either: the run the merge bot starts publishes that commit, with the lock frozen. A merge the merge bot regenerates nothing for is published by its push run.
- **No dependency where a token can write.** The `publish` job may write packages and nothing else, installs nothing and runs no package script: `src/publish.ts` imports only `node:` modules and files that do. The job's own token (`github.token`) reaches only that step; no other key is involved (AGENTS.md, "Where keys live"). It logs in with `docker login`, pushes with `docker push`, and moves the `main-` tags through the registry's API with a token GHCR's token service grants for that one package. `test/repo.test.ts` keeps the job in this shape.

Each run's summary lists the digests and the `PROMOTE_IMAGE` value for the Bun image. The package must stay public for Railway to follow `main-bun` (infra/runbook.md, setup step 3).

## The prototype check

`.github/workflows/prototype.yml` keeps the prototype deployable ([docs/deployment/railway-prototype.md](../../docs/deployment/railway-prototype.md)). Its job "Prototype boots kit and Voice on one Postgres" runs on every pull request, in the merge queue, on `main` and daily, and is a required check in `github/main-ruleset.json`: Yuri re-imports the ruleset for it to be required on GitHub.

- It builds the Voice image (Bun), the Postgres image and DevResponse Kit's two images (its `Dockerfile`'s `builder` and `runner` stages) from the kit commit in `infra/railway/prototype-kit.json`; the daily run takes the kit's `main` instead (`src/prototype-kit.ts`). It boots them with `infra/src/prototype-check.ts`.
- On `main`, the `publish` job pushes the three prototype images as `sha-<commit>-<part>` and moves `main-postgres`, `main-kit` and `main-kit-migrate`, with the same rules as the Voice image above (`src/publish-prototype.ts` reuses `src/publish.ts`). Like that job it installs nothing and its token may write packages only.
- A failure outside a pull request opens the issue "The prototype stopped booting", or comments on the open one.

## The device check

`.github/workflows/devices.yml` opens the website chat widget on phones, tablets and windows in Chromium, WebKit and Firefox (modules/chat/service `README.md`, "Devices"). It runs only on pull requests that touch the widget, so it can't be a required check: look at it before merging one.

## Security checks

`.github/workflows/security.yml` runs the checks of review item 4 (Yuri, 8 December 2026), as DevResponse Kit runs them, on every pull request, on every change to `main`, every Monday against an unchanged `main`, and by hand. `test/repo.test.ts` keeps its shape: the triggers, each job's rights, the names the rule on `main` requires, and what each check fails on.

| Check | What it does | Fails on |
| --- | --- | --- |
| `Secret scan` | gitleaks 8.30.1, from its image pinned by digest, with `.gitleaks.toml`: the tree; on a pull request, its own commits; on Mondays and by hand, every commit of every branch. Every scan redacts, because the run logs are public | Any finding |
| `Dependency audit` | `bun install` from the `package.json` files, as CI installs, then `bun audit --audit-level=high` | A high or critical advisory, or a library version younger than 24 hours (below) |
| `Image scan on bun`, `Image scan on node` | Builds each image as CI builds a pull request and scans it with Trivy, which sees the base image and the libraries in it. The `Dockerfile` installs Debian's updates in both images and removes the package managers the Node image ships, which the server never runs | A fixable high or critical vulnerability that `.trivyignore` doesn't accept |
| `Analyze (javascript-typescript)` | CodeQL's `security-extended` queries over the TypeScript | Never: its findings show on the pull request and in the Security tab, as in the kit |
| `Dependabot alerts` | Mondays and by hand only: lists GitHub's open high and critical alerts, which know advisories `bun audit` doesn't | An open high or critical alert, or a list it can't read (the setting is off) |

The first four are required on `main` (above); `Dependabot alerts` never is, because alerts describe `main` and the pull request that fixes one would stay red until it merged. Each scan also uploads what it found to the Security tab; the upload can fail without failing the check. A failed check outside a pull request opens the issue "A security check failed on main", or adds to the open one.

**The 24-hour hold.** `bunfig.toml` sets `minimumReleaseAge = 86400`: Bun never resolves a library version published less than a day ago, so a hijacked release is usually caught and pulled before it reaches us. Installs from the lock aren't held. It applies to every `bun install` and `bun add`, locally, in CI, in the merge bot and in the image build.

**Exceptions** go in one place per check, each with its reason, and the check stays required:

- `.gitleaks.toml`: a made-up test value, fenced to the bundled rule that flags it, its test file and its exact value. Change the test instead where you can; a real value never gets an exception. `test/repo.test.ts` refuses an allowance without those fences.
- `security.yml`, the audit step: `--ignore=<GHSA ID>`, with a comment above it.
- `.trivyignore`: one ID per line, with a comment above it.

**Run them locally** from the repository root. The audit and the hold need only Bun. The scans need Docker:

```
bun audit --audit-level=high
docker run --rm -v "$PWD:/repo" ghcr.io/gitleaks/gitleaks:v8.30.1 detect --source=/repo --no-git --config=/repo/.gitleaks.toml --redact
docker run --rm -v "$PWD:/repo" -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0=/repo ghcr.io/gitleaks/gitleaks:v8.30.1 git /repo --config=/repo/.gitleaks.toml --redact
docker build --build-arg RUNTIME=bun --build-arg INSTALL_FLAGS= -t voice-scan:bun . && docker run --rm -v /var/run/docker.sock:/var/run/docker.sock -v "$PWD:/repo" aquasec/trivy image --scanners vuln --ignore-unfixed --severity HIGH,CRITICAL --ignorefile /repo/.trivyignore voice-scan:bun
```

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

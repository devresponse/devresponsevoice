# Questions: F1 Repository and toolchain

Questions the design didn't answer while building F1, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one we found. The integrator or Yuri can overrule any of them.

## Q1. Where do the toolchain packages live?

**Design.** 20.2 gives F1 "root, `AGENTS.md`, CI" but no folder for the shared test API, the composition check or the CI scripts. A root `tools/` folder would clash by name with `packages/tools`, W1-TOOLS's tool server.

**Reading.** `toolchain/testing`, `toolchain/composition` and `toolchain/ci`, all owned by F1 and listed in `workspace-layout.json` with the kind `toolchain`. They aren't product code and are never imported by it, except the test API.

## Q2. Who owns the empty service?

**Design.** F1 is done when "an empty service builds and starts in every role on both runtimes", but 20.2 and 20.3.2 give `apps/server` to F4.

**Reading.** F1 seeds `apps/server` with the smallest service that proves the roles: `ROLE` and `PORT` from the environment, `GET /healthz`, a clean stop on SIGTERM. F4 owns it from its first pull request and replaces it.

## Q3. Where are the drills?

**Design.** The W3-DRILL card owns `drills/`, but the 20.2 tree has no `drills/` folder.

**Reading.** `packages/drills`, kind `domain`, owner W3-DRILL.

## Q4. Is `packages/billing/` a package?

**Design.** 20.2 lists `billing/` once, owned by "W4-*", and says each W4 package owns a subfolder: W4-CAT `billing/catalog` (with `catalog.json`), W4-RATE `billing/rating` and W4-BAPI `billing/api`. The billing adapters are cards of their own (W4-POLAR, W4-STRIPE, W4-PADDLE).

**Reading.** `packages/billing/` itself is not a package. Its three subfolders are, and `catalog.json` lives in `packages/billing/catalog/`. The billing adapters sit with the other adapters, in `packages/adapters/billing-*`. The composition check accepts the `W4-*` folder as long as it has at least one child package.

## Q5. Does the Azure Document Intelligence adapter get a package?

**Design.** 7.7 keeps `azure_di` in reserve: it is coded only if the labelled questions show losses on real files. No card in 20.5 builds it and no folder in 20.2 holds it.

**Reading.** No package until that decision. It then needs a card, and `workspace-layout.json` gains the entry, which the composition check then requires.

## Q6. May the safety net use the Twilio SDK?

**Design.** Code never names a vendor outside an adapter (design 3, 7.2). W1-SAFE's safety net is the carrier's own fallback, configured at Twilio (IN-10), so it is Twilio-specific by nature.

**Reading.** `packages/safety-net` may import `twilio` and nothing else from the vendor list. The composition check allows exactly that one SDK there. When Telnyx's safety net is built, it gets the same one-SDK exception, recorded here.

## Q7. When does `phase0/` join the workspace?

**Design.** 20.2 puts the phase 0 scripts in `phase0/`, owned by P0-1. Bun refuses a `workspaces` entry whose folder doesn't exist.

**Reading.** P0-1 adds `"phase0"` to the root `workspaces` list in its first pull request: a one-line change to a root file, allowed for that purpose. Until then the composition check reports `layout.not-a-workspace` for a `phase0/package.json` that isn't listed, so the step can't be missed.

## Q8. Who commits `bun.lock`?

**Design.** 20.3.2: "agents don't commit lock-file changes"; the merge bot regenerates the lock after each merge.

**Reading.** F1 commits the first `bun.lock`, because `main` has none. After that, CI fails a pull request that changes `bun.lock`, any `openapi.json` or `packages/api-client/`. CI installs without `--frozen-lockfile`, because a branch's lock is stale by design. The Dockerfile keeps `--frozen-lockfile` by default for release images, which are built from `main` after the bot has run; CI passes `INSTALL_FLAGS=` to build from a branch, and the image installs with `--omit=dev`: on Bun 1.4, `--production` also freezes the lock, so a branch that adds a package or a dependency would fail to build. Every dependency is pinned to an exact version in its `package.json` (`bunfig.toml`: `exact = true`), so the lock adds only the transitive versions.

## Q9. How does the merge bot get past branch protection?

**Design.** Rule 8: "Nobody pushes to `main` directly." The merge bot must push the regenerated files to `main`.

**Reading.** The bot pushes with the workflow's own token, as `github-actions[bot]`, and only the generated files. `main` has no protection rule yet. When one is added, it must let GitHub Actions bypass it, or the bot must move to a GitHub App token. Yuri decides; until then the bot works as written.

## Q10. Which OCR data goes into the image?

**Design.** F1: "English and French OCR data built in". 7.7 names Tesseract for OCR but not the model set.

**Reading.** The `4.0.0_best_int` English and French models from the `@tesseract.js-data` packages on npm, which tesseract.js loads by default. The Dockerfile downloads them by checksum, checks each file's checksum again, and puts them in `/opt/ocr`, named by `OCR_DATA_DIR`. Every role gets them, because there is one image; only the parser uses them.

## Q11. Which TypeScript version?

**Design.** 5 names TypeScript but no version.

**Reading.** TypeScript 5.9.3. F4's client generator, openapi-typescript, declares a peer range of TypeScript 5. Move to a newer major only when every tool in the chain supports it.

## Q12. How is "no raw HTML in UI" enforced here?

**Design.** The F1 card lists a lint rule "no raw HTML in UI". The Voice UI lives in `devresponse/devresponseapps` (10.9), so this repository has no UI.

**Reading.** Biome's `noDangerouslySetInnerHtml` is on, so the rule holds if UI code ever appears here. The real rule belongs to `devresponseapps` (W1-UI). The import half of 10.8, where the CLI may reach Voice data only through `@devresponse/voice-api-client`, is enforced here by the composition check: the `client` kind may import only the API client and has no database access.

## Q13. How do the "no 501" and OpenAPI-diff checks run before F4 exists?

**Design.** Rule 7 requires that no route answers 501 and that the OpenAPI diff shows no breaking change. Both depend on F4's route registry and generator.

**Reading.** CI runs every package's `openapi:check` script on pull requests, and the merge bot runs every `generate` script, found by name (`toolchain/ci/src/scripts.ts`). Today none exists and the steps pass with a note. F4 adds the scripts, the startup check that compares routes with the document, and the test that fails on any route without a scope or still answering 501.

## Q14. How are GitHub Actions pinned?

**Design.** Not covered.

**Reading.** By full commit SHA with the version in a comment, as in `devresponse/devresponsekit` and `devresponse/devresponseapps`. Bun's version comes from `packageManager` in `package.json`, and Node's from `.node-version`.

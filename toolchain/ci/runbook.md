# Runbook: toolchain/ci

## "Tests and roles" fails on one runtime only

Run the same thing locally: `bun test` or `bun run test:node`, then `bun toolchain/ci/src/smoke.ts` or `node toolchain/ci/src/smoke.ts`. See the `toolchain/testing` runbook for differences between the runtimes.

## "No generated files in the pull request" fails

The branch changed `bun.lock`, an `openapi.json` or `packages/api-client/`. Restore them from `main` (`git checkout origin/main -- bun.lock`, and so on) and push. The merge bot writes them after the merge.

## "Image" fails

Build and check locally: `docker build --build-arg RUNTIME=bun --build-arg INSTALL_FLAGS= -t voice:bun .`, then `bun toolchain/ci/src/image.ts voice:bun bun`. A role that doesn't answer prints its container log. An OCR checksum failure during the build means the npm package changed; never just update the checksum: check the new file's origin first.

## The merge bot fails

- **Push rejected by branch protection:** `main` needs a rule that lets GitHub Actions bypass it (QUESTIONS.md, Q9).
- **"main moved during this run":** not a failure; the run for the newer merge regenerates.
- **A `generate` script or the typecheck fails:** `main` itself is broken. Fix forward with a pull request; the bot runs again after it merges.

## Postgres doesn't come up in CI

The service is `pgvector/pgvector:pg18` with trust auth, checked by `pg_isready`. If the image tag moved and broke something, pin a specific pgvector tag in `.github/workflows/ci.yml`.

## "time zone data" test fails

The runtime read time zone data other than the pinned release: `ICU_TIMEZONE_FILES_DIR` isn't set to the full path of `toolchain/ci/tz` (README "Time zone data"), or it was set after the process started. Set it in the shell that starts `bun test` or Node, then run again. In CI it comes from the workflow's `env`; in the image, from the `Dockerfile`.

## Updating the time zone data

When IANA publishes a tz release that changes North American rules, or Node 24 moves to a newer one:

1. Download the four `.res` files for the release from `tzdata/icunew/<release>/44/le` in `unicode-org/icu-data` into `toolchain/ci/tz`, and record their SHA-256 in the README.
2. Set `TZ_VERSION` in `src/tz.ts` to the release. Keep `TZ_CANARY` unless the release changes that zone.
3. Run the tests on both runtimes with `ICU_TIMEZONE_FILES_DIR` set, and build and check both images.

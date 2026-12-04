# toolchain/ci

`@devresponse/voice-ci`: the scripts behind `.github/workflows/ci.yml` and `merge-bot.yml`. Owned by F1.

| Script | Does | Run by |
| --- | --- | --- |
| `src/smoke.ts` | Starts `apps/server` in every role on the runtime running it and checks `/healthz` | CI, on Bun and Node 24; `bun run smoke` |
| `src/image.ts <image> <bun\|node>` | Checks a built image: every role answers `/healthz` on the right runtime and stops cleanly, the image refuses to start without `ROLE`, the OCR data is in `/opt/ocr`, the runtime reads the pinned time zone data, and it doesn't run as root | CI, for both images |
| `src/tz.ts` | The pinned time zone release and its canary; `test/tz.test.ts` fails on a runtime that reads other data | Tests on both runtimes; `src/image.ts` |
| `src/generated.ts [base]` | Fails if the branch changes `bun.lock`, an `openapi.json` or `packages/api-client/` (AGENTS.md rule 6) | CI, on pull requests |
| `src/each.ts <script>` | Runs a package script in every package that defines it, in layout order | CI, for `openapi:check` |
| `src/regenerate.ts [--stage]` | `bun install`, then every package's `generate` script; with `--stage`, adds the changed generated files to the git index | The merge bot, after each merge to `main` |

Scripts are found by name (`src/scripts.ts`), so a package registers one by adding it to its own `package.json`. No list in this folder changes when F4 adds the OpenAPI generator.

## Time zone data

Calling windows depend on the callee's local time (design L-3, 11.2 step 5), so both runtimes must read the same time zone data. They don't by default: Bun 1.4.4's built-in data is older than IANA tz 2026e, and from 2026-11-01 it puts British Columbia, Alberta, Manitoba and the Northwest Territories an hour behind Node 24, which has 2026e.

`tz/` holds ICU's time zone files for tz 2026e (`zoneinfo64.res`, `timezoneTypes.res`, `metaZones.res`, `windowsZones.res`), from `tzdata/icunew/2026e/44/le` in the `unicode-org/icu-data` repository. ICU reads them from the folder named by `ICU_TIMEZONE_FILES_DIR`, once, when the process starts; setting the variable from inside a running process does nothing. So:

- CI sets it for every job (`.github/workflows/ci.yml`).
- The image copies `tz/` to `/opt/icu-tz` and sets it for both runtimes (`Dockerfile`); `src/image.ts` checks it.
- Locally, set it to the full path of `toolchain/ci/tz` in your shell profile, for example `export ICU_TIMEZONE_FILES_DIR="$HOME/repos/devresponsevoice/toolchain/ci/tz"`, or on Windows `setx ICU_TIMEZONE_FILES_DIR C:\path\to\devresponsevoice\toolchain\ci\tz`. Without it, `test/tz.test.ts` fails on Bun and says so.

SHA-256 of the files:

| File | SHA-256 |
| --- | --- |
| `metaZones.res` | `5b484c7f02c99d5164208ce84e18fba67c6314d77cf60503e2b19f708b66c6da` |
| `timezoneTypes.res` | `5e77ce5afb7374a36cbe3be197d0a6deaa919e6f672c2a372f7a9d91b7f8534f` |
| `windowsZones.res` | `b8c3a7adb94fd659f8203ee4af4dc72a4e6b14566baac1855c493096f337184b` |
| `zoneinfo64.res` | `5a168fb78cccfc872f9a50e91facf0bf8b7204a6c4f92fe5c64a8165e9e62448` |

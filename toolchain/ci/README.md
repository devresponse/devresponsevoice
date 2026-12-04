# toolchain/ci

`@devresponse/voice-ci`: the scripts behind `.github/workflows/ci.yml` and `merge-bot.yml`. Owned by F1.

| Script | Does | Run by |
| --- | --- | --- |
| `src/smoke.ts` | Starts `apps/server` in every role on the runtime running it and checks `/healthz` | CI, on Bun and Node 24; `bun run smoke` |
| `src/image.ts <image> <bun\|node>` | Checks a built image: every role answers `/healthz` on the right runtime and stops cleanly, the image refuses to start without `ROLE`, the OCR data is in `/opt/ocr`, and it doesn't run as root | CI, for both images |
| `src/generated.ts [base]` | Fails if the branch changes `bun.lock`, an `openapi.json` or `packages/api-client/` (AGENTS.md rule 6) | CI, on pull requests |
| `src/each.ts <script>` | Runs a package script in every package that defines it, in layout order | CI, for `openapi:check` |
| `src/regenerate.ts [--stage]` | `bun install`, then every package's `generate` script; with `--stage`, adds the changed generated files to the git index | The merge bot, after each merge to `main` |

Scripts are found by name (`src/scripts.ts`), so a package registers one by adding it to its own `package.json`. No list in this folder changes when F4 adds the OpenAPI generator.

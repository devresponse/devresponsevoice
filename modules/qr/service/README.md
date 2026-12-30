# modules/qr/service

`@devresponse/voice-qr-service` (W2-QR; design 22): QR codes that open any website, or the organization's public business page. The printed code holds a short address of Voice's own, `{origin}/q/{slug}`, so where it leads can change after it is printed. The screens and the printed signs are in `app-voice` of `devresponse/devresponseapps`.

## What's here

| Path | What |
| --- | --- |
| `src/routes.ts` | `GET /q/{slug}` for whoever scans, and `/v1/qr/codes` and `/v1/qr/settings` (`voice.agents.manage`) |
| `src/codes.ts` | The codes, their ETag, which web addresses are taken, and the public business page |
| `src/scans.ts` | Where a scan leads, a few lookups at a time, and the counts, written after the visitor has gone |
| `src/ops.ts` | The operator's look at a printed code, and the block on it (`/v1/ops/qr/codes/{slug}`) |
| `src/page.ts` | The page a scan gets when nothing opens, in 8 languages |
| `src/runtime.ts`, `src/env.ts` | The origin of the printed addresses, and the limit's counters |
| `src/scope.ts`, `src/tables.ts` | `scoped()` runs a query as the qr module; the tables' types |
| `db/migrations/20261231060000_qr_baseline.sql` | The `qr` schema (in the repository's `db/migrations/`) |
| `db/migrations/20261231070000_qr_review.sql` | Each code's origin, the operator's block, and where codes led before |

The schemas and routes are declared in `packages/api-kit/src/catalog/qr.ts` and `catalog/v1/qr.ts`, and the limits and the address check are in `packages/contracts/src/qr.ts`.

## Rules worth knowing

- A deleted code keeps its row, so its slug is never given to somebody else.
- A scan is a count per code and day in the organization's time zone. Nothing about the person is kept or logged.
- `scans` changes by itself, so a code's ETag has two parts (api-kit `etagOf`): a scan doesn't refuse a change.
- The module emits no events and has no jobs. The organization purge empties it as it does every module.

Tests need Postgres (`packages/db/README.md`): `bun test modules/qr`.

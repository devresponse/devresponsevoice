# packages/adapters/storage-r2

`@devresponse/voice-adapter-storage-r2` (W1-SUPB; design 7.1, 7.7, 10.9): Cloudflare R2, the live object storage (7.1), as the contracts' `BlobStore`, registered under the ID `r2`. It speaks the S3 API over plain `fetch`, signed with AWS Signature V4, through `S3ApiStore` from [`packages/adapters/s3-api`](../s3-api/README.md), which the R2 and S3 stores share (QUESTIONS.md Q1), at path style, `https://{account}.r2.cloudflarestorage.com/{bucket}/{key}`, signed for the region `auto`.

| Path | What |
| --- | --- |
| `src/index.ts` | `createR2Store(settings?)`, `r2SettingsFromEnv()` and `r2DeletionLogSettingsFromEnv()` |
| `src/env.ts` | The settings below, for the edge and the runner, never the parser (7.7) |
| `test/r2.test.ts` | `blobStoreContract` against the shared fake with every feature, plus this store's settings and URLs |
| `test/sandbox.ts` | The suite against a real bucket, for the operator (below) |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## Settings

All optional, so every role starts without them (`bun run smoke`). Until they are set, every call fails as `auth` and names the missing ones (QUESTIONS.md Q2), which the store's API check shows.

| Variable | What |
| --- | --- |
| `R2_ACCOUNT_ID` | The Cloudflare account ID (32 hexadecimal characters); the endpoint is `https://{account}.r2.cloudflarestorage.com`. |
| `R2_ENDPOINT` | Only for a store of your own that stands in for R2, such as SeaweedFS on a developer's computer: its origin, `https://files.example.test`, without a path. The account ID isn't needed then. Never set in a live environment. |
| `R2_BUCKET` | The bucket. |
| `R2_ACCESS_KEY_ID` | An R2 API token's access key ID, with Object Read & Write on the bucket only. |
| `R2_SECRET_ACCESS_KEY` | Its secret. |
| `R2_DELETION_LOG_BUCKET` | The deletion log's bucket, `voice-deletion-log-<env>`, in the same account (7.7 "Restores"; infra QUESTIONS.md Q1). |
| `R2_DELETION_LOG_ACCESS_KEY_ID` | A second R2 API token's access key ID, with Object Read & Write on the deletion log's bucket only. |
| `R2_DELETION_LOG_SECRET_ACCESS_KEY` | Its secret. |

The last three are not the adapter's: `r2DeletionLogSettingsFromEnv()` reads them for apps/server, which writes the deletion log over its own store made from them (contracts QUESTIONS.md Q254). That store is never registered as an adapter, so `adapterFor('storage')` always gives the files bucket. A missing one is named in the deletion log's failures, as above.

## What it does

- `put` reads the body whole, then sends one PutObject with its SHA-256, so a body that fails stores nothing.
- `get(key, maxBytes)` streams; past `maxBytes` it delivers exactly that many bytes, stops reading and ends with the contracts' `BlobTooLargeError` (7.7; contracts Q14, Q87).
- `copy` is CopyObject with `x-amz-metadata-directive: REPLACE`, the checked type and `Content-Disposition: attachment` (10.9 step 4; Q88). An error inside a 200 answer is read.
- `deletePrefix` lists page by page and deletes each page with DeleteObjects, reading the per-key errors inside the 200 answer into `failedKeys` (7.7 deletion step 4). An empty prefix is refused.
- `signPut` signs the content type (`X-Amz-SignedHeaders=content-type;host`), so an upload with another type is refused (10.9 step 2). `signGet` asks for `response-content-disposition=attachment` (10.9 downloads; QUESTIONS.md Q5). Lifetimes run from 1 second to 7 days.
- `check` lists at most one key: read-only (13.4).
- Failures are `VendorError`s: 503 `SlowDown` and 429 are `rate_limited`, an account problem is `quota`, 401 and 403 `auth`, 404 `not_found`, 5xx and network errors `unavailable`, no answer (or no next piece of one) within the time limit `timeout`, and a missing bucket `auth`, never a missing key (QUESTIONS.md Q3, Q4, Q10).
- Keys have 1 to 1,024 UTF-8 bytes and no `.` or `..` segment (QUESTIONS.md Q11).

## Wiring

The integrator registers the factory in `apps/server` (packages/jobs README, "The adapter lookup"). The store holds no organization credential, so it ignores the binding:

```ts
import { createR2Store } from '@devresponse/voice-adapter-storage-r2';

const r2 = createR2Store(); // reads R2_* once
const adapters = { storage: { r2: () => r2 } /* , … */ };
```

## Testing

`bun test packages/adapters/storage-r2` and `node toolchain/testing/src/run-node.ts packages/adapters/storage-r2`. No key or network is needed: the store sends every request to the shared fake (`@devresponse/voice-adapter-s3-api/fake`) through its `fetch` option, and the fake checks Signature V4 with its own implementation, so signed URLs are tested in CI without an S3-compatible server (QUESTIONS.md Q8). Every feature of the suite runs; none is skipped. What the store shares with the other one (timers, failures, listing, deletion, keys) is tested in `packages/adapters/s3-api`.

## Running the suite on a sandbox

Until the protected GitHub environment exists (AGENTS.md, "Where keys live"), the operator runs the suite against a test bucket from a shell that holds its settings:

```sh
R2_ACCOUNT_ID=... R2_BUCKET=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... \
  bun test ./packages/adapters/storage-r2/test/sandbox.ts
```

It writes only under `voice-contract/<run>/` and deletes that prefix at the end. A live bucket can't move its clock or fail on demand, so the `clock`, `delete-errors` and `failures` features are skipped there.

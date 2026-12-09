# packages/adapters/s3-api

`@devresponse/voice-adapter-s3-api` (W1-SUPB; design 7.1, 7.7, 10.9, 20.2, 20.5): the S3 API client that both object stores build from. Cloudflare R2 ([`storage-r2`](../storage-r2/README.md)) and Amazon S3 ([`storage-s3`](../storage-s3/README.md)) speak the same API, so each of them is only its settings, its endpoint and a factory around `S3ApiStore`. It is not an adapter of its own: nothing registers it with `adapterFor`, and code reaches object storage only through the stores.

| Path | What |
| --- | --- |
| `src/s3-api.ts` | `S3ApiStore`, the contracts' `BlobStore` over plain `fetch`, signed with AWS Signature V4 (aws4fetch) |
| `src/index.ts` | The package's exports: `S3ApiStore`, `S3ApiStoreOptions`, `S3Endpoint`, `Fetch`, `failureKind`, `encodeKey`, `amzDate` |
| `src/fake.ts` | `FakeS3`, an S3 server in memory for tests, exported as `@devresponse/voice-adapter-s3-api/fake` only |
| `test/s3-api.test.ts` | `blobStoreContract` against `FakeS3` with every feature, plus the behaviour both stores share |

## What it does

`S3ApiStore` takes an `id`, an `S3Endpoint` (bucket URL, bucket, signing region, access key and secret), an optional `fetch`, a clock and time limits. What each method sends is listed at the top of `src/s3-api.ts`. In short:

- `put` reads the body whole and sends one PutObject with its SHA-256; `get` streams and stops at `maxBytes` with `BlobTooLargeError`; `copy` replaces the metadata and sets `Content-Disposition: attachment`; `deletePrefix` lists and deletes page by page and reports `failedKeys`.
- `signPut` signs `content-type;host`; `signGet` asks for `response-content-disposition=attachment`.
- Every answer is read whole under a timer that restarts for each piece; a `get` stream's timer runs only while a read waits on the store.
- Failures are `VendorError`s, read from the status and the error code in the body: a missing bucket is `auth`, an account problem `quota`, `SlowDown` and 429 `rate_limited`.
- Keys with a `.` or `..` segment are refused.

The QUESTIONS.md numbers in the code are the stores' (storage-r2 and storage-s3 share them). Questions about this shared code go there too.

## The fake

`FakeS3` answers PutObject, GetObject, HeadObject, CopyObject, DeleteObject, DeleteObjects and ListObjectsV2 (with `encoding-type=url`), and checks every Signature V4, in headers and in presigned URLs, with its own implementation on `node:crypto`, not aws4fetch's. A test passes `fake.fetch` as the store's `fetch`. It reads the time from the test's clock (`now`), so expiry is tested; `failNext(kind)` answers the next request as S3 or R2 fails that way (`timeout` holds it until it is aborted); `failNextDeleteOf(key)` reports a key as failed inside a DeleteObjects answer. It is for tests only: no source file imports `/fake`.

## Testing

`bun test packages/adapters/s3-api` and `node toolchain/testing/src/run-node.ts packages/adapters/s3-api`. No key or network is needed. Each store's own tests cover only what differs: its settings, its endpoint and its signed URLs.

# Questions: R2 store (W1-SUPB)

Questions the design didn't answer while building the R2 adapter, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them. `storage-r2` and `storage-s3` share these readings and their numbers.

### Q1. Where does the S3 API code live, when R2 and S3 both speak it?

**Design.** 7.1 makes R2 and S3 two adapters. workspace-layout.json lets an adapter import only the contracts, `packages/core` and the test API, so one adapter can't import the other.

**Reading.** Each package holds the same `src/s3-api.ts` and `test/fake-s3.ts`; only `src/index.ts`, `src/env.ts` and the tests' settings differ. A shared package (for example `packages/adapters/s3-api`, kind `adapter`) would remove the copy; that needs a layout change by the integrator, so it is offered as a change request, not done here.

**Change request (accepted in principle by the integrator, review of PR 30).** Add to `workspace-layout.json`:

- `packages/adapters/s3-api`, `@devresponse/voice-adapter-s3-api`, owner W1-SUPB, kind `adapter`: `S3ApiStore` (`src/`) and the HTTP-level fake `FakeS3` as a test-only export (`./fake`, like the contracts' `/fakes`).
- `@devresponse/voice-adapter-s3-api` and `@devresponse/voice-adapter-embed-http` in the `adapter` kind's `internal` list, so `storage-r2`, `storage-s3` and the embedders may import them. Nothing else changes for other adapters.

Once the layout has them, W1-SUPB moves the code there and `storage-r2`/`storage-s3` keep only their settings and factories.

### Q2. What does a store do when its settings are missing?

**Design.** AGENTS.md rule 4 has every role check its variables at start. `bun run smoke` starts every role with none of the store's settings, and a fallback has no keys until it is made Ready (7.4).

**Reading.** Every setting is optional, so a role starts without them. The store is still built; each call fails with a `VendorError` of kind `auth` whose message names the missing settings, so the API check (13.4) shows what to set, and the failover never picks it while it can't answer.

### Q3. What is `quota` for object storage?

**Design.** Q6 and Q194 make an account that can't be used `quota`, whatever the status. Neither R2 nor S3 documents an exhausted quota; S3 documents error codes for an account with a problem.

**Reading.** A 402, or the S3 error codes `AccountProblem`, `AllAccessDisabled`, `NotSignedUp`, `InvalidPayment` and `PaymentRequired`, are `quota`. The fake plans `quota` as S3's 403 `AccountProblem`. A HEAD answer has no body, so an ambiguous HEAD failure (400, 403, 503) is read again as a one-byte GET of the same key to learn its code. S3's throttling (503 `SlowDown`) is `rate_limited`, never `unavailable`, so it never opens a breaker (7.3). R2's form for a suspended account is unknown: *(verify on the sandbox once the account exists.)*

### Q4. How long does a request wait, and does the adapter retry?

**Design.** Not said for storage.

**Reading.** 60 seconds, counted only while the adapter waits for the store: for an answer to start, and again for each piece of its body. Every answer the adapter reads itself (listings, DeleteObjects results, CopyObject's body, error bodies) is read whole under that timer, so one that stalls ends as `timeout` and one cut off as `unavailable`, both `VendorError`s that the failover counts. A `get` stream's timer runs only while a read waits for the store, never while a chunk waits for the caller, so a slow reader is never reported as the store's timeout (review of PR 30, findings 1 and 2). A 25 MB upload fits. The adapter never retries: the failover (7.3) and the jobs' retries (F5) do, and a retry inside the adapter would hide failures from the breaker.

### Q5. How is a download served as an attachment?

**Design.** 10.9: downloads are "always as attachments with the checked type". `copy` stores the checked file with `Content-Disposition: attachment`; `put` takes no disposition.

**Reading.** `signGet` adds `response-content-disposition=attachment` to every signed URL, so an object stored by `put` (a recording) is served as an attachment too. S3 documents these overrides on signed GETs; R2's compatibility page doesn't list them: *(verify on the R2 sandbox; if R2 ignores them, `put` must store the disposition.)*

### Q6. What integrity checks do requests carry, and can a signed upload limit its size?

**Reading.** Every signed request carries the SHA-256 of its body (`x-amz-content-sha256`), so a body changed on the way is refused; DeleteObjects also carries `Content-MD5`, which S3 requires. Signed upload URLs carry `UNSIGNED-PAYLOAD`, as SigV4 presigning requires.

Whether a signed upload should limit the size stays open (10.9 *(verify)*). `signPut` signs only the content type, so the URL fixes the type and not the size, and `/complete` checks the size and first bytes (10.9 step 4). S3 checks every signed header, so signing `content-length` would fix the exact size, and a presigned POST supports `content-length-range`. Using either needs the declared size in `signPut`, a contract change, and a check that R2 enforces it *(verify on the R2 sandbox)*; the integrator decides whether to ask for it.

### Q7. What if a DeleteObjects answer names a key neither deleted nor failed?

**Reading.** It is reported in `failedKeys`, never counted as deleted, so the purge tries it again and the deletion record never claims a key it can't prove gone (7.7).

### Q8. Does CI need an S3-compatible server to test signed URLs?

**Design.** The brief offers a container in CI if the fake can't verify AWS signatures.

**Reading.** No. `test/fake-s3.ts` verifies Signature V4 (header and query) with its own implementation on `node:crypto`, independent of aws4fetch, and checks expiry against the test's clock, so every suite feature, `signed-urls` and `clock` included, runs in CI with Postgres only. No change request to `.github/workflows/` is needed.

### Q9. Which URL style?

**Reading.** R2: path style on the account endpoint, `https://{account}.r2.cloudflarestorage.com/{bucket}/`, as R2's documentation uses it, signed for the region `auto`. S3: virtual-hosted style, `https://{bucket}.s3.{region}.amazonaws.com/`, which AWS recommends; `S3_REGION` defaults to `ca-central-1`, where the AWS fallback runs (7.1). The bucket's CORS rules for browser uploads are W1-INFRA's.

### Q10. What does a missing bucket do?

**Design.** Not said. A 404 is a missing key for `get` (null), `head` (null) and `delete` (success).

**Reading.** A missing bucket is a configuration failure, as missing settings are (Q2): every call fails with a `VendorError` of kind `auth` whose message says the bucket does not exist. The adapter reads S3's error code: `NoSuchBucket` is never `not_found` and never passes as a missing key, so a mistyped bucket can't look like an empty store, and 7.7 step 4's check can't take the wrong bucket for a deleted object (review of PR 30, finding 3). A HEAD answer has no body, so a HEAD 404 is read again as a one-byte GET to tell `NoSuchKey` from `NoSuchBucket`; this costs one more request per `head` of a missing key.

### Q11. Which keys are refused?

**Reading.** Keys of 1 to 1,024 UTF-8 bytes, as S3 and R2 allow, with no `.` or `..` segment: a URL parser resolves those, so `orgs/a/../b` would address `orgs/b`, and on R2's path-style URL a key starting `../` would name another bucket (review of PR 30, finding 4). Voice's keys (10.9) never have such segments. A refused key fails as `invalid_request` before any request.

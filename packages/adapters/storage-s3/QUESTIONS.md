# Questions: S3 store (W1-SUPB)

Questions the design didn't answer while building the S3 adapter, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them. `storage-r2` and `storage-s3` share these readings and their numbers.

### Q1. Where does the S3 API code live, when R2 and S3 both speak it?

**Design.** 7.1 makes R2 and S3 two adapters. workspace-layout.json lets an adapter import only the contracts, `packages/core` and the test API, so one adapter can't import the other.

**Reading.** Each package holds the same `src/s3-api.ts` and `test/fake-s3.ts`; only `src/index.ts`, `src/env.ts` and the tests' settings differ. A shared package (for example `packages/adapters/s3-api`, kind `adapter`) would remove the copy; that needs a layout change by the integrator, so it is offered as a change request, not done here.

### Q2. What does a store do when its settings are missing?

**Design.** AGENTS.md rule 4 has every role check its variables at start. `bun run smoke` starts every role with none of the store's settings, and a fallback has no keys until it is made Ready (7.4).

**Reading.** Every setting is optional, so a role starts without them. The store is still built; each call fails with a `VendorError` of kind `auth` whose message names the missing settings, so the API check (13.4) shows what to set, and the failover never picks it while it can't answer.

### Q3. What is `quota` for object storage?

**Design.** Q6 and Q194 make an account that can't be used `quota`, whatever the status. Neither R2 nor S3 documents an exhausted quota; S3 documents error codes for an account with a problem.

**Reading.** A 402, or the S3 error codes `AccountProblem`, `AllAccessDisabled`, `NotSignedUp`, `InvalidPayment` and `PaymentRequired`, are `quota`. The fake plans `quota` as S3's 403 `AccountProblem`. A HEAD answer has no body, so an ambiguous HEAD failure (400, 403, 503) is read again as a one-byte GET of the same key to learn its code. S3's throttling (503 `SlowDown`) is `rate_limited`, never `unavailable`, so it never opens a breaker (7.3). R2's form for a suspended account is unknown: *(verify on the sandbox once the account exists.)*

### Q4. How long does a request wait, and does the adapter retry?

**Design.** Not said for storage.

**Reading.** 60 seconds for an answer to start, and again between two pieces of a streamed download, so a 25 MB upload fits and a stalled download ends as `timeout`. The adapter never retries: the failover (7.3) and the jobs' retries (F5) do, and a retry inside the adapter would hide failures from the breaker.

### Q5. How is a download served as an attachment?

**Design.** 10.9: downloads are "always as attachments with the checked type". `copy` stores the checked file with `Content-Disposition: attachment`; `put` takes no disposition.

**Reading.** `signGet` adds `response-content-disposition=attachment` to every signed URL, so an object stored by `put` (a recording) is served as an attachment too. S3 documents these overrides on signed GETs; R2's compatibility page doesn't list them: *(verify on the R2 sandbox; if R2 ignores them, `put` must store the disposition.)*

### Q6. What integrity checks do requests carry?

**Reading.** Every signed request carries the SHA-256 of its body (`x-amz-content-sha256`), so a body changed on the way is refused; DeleteObjects also carries `Content-MD5`, which S3 requires. Signed upload URLs carry `UNSIGNED-PAYLOAD`, as SigV4 presigning requires; `/complete` checks the size and first bytes (10.9 step 4). A signed PUT doesn't limit the size (10.9 *(verify)*): S3 can't fix a size in a presigned PUT either.

### Q7. What if a DeleteObjects answer names a key neither deleted nor failed?

**Reading.** It is reported in `failedKeys`, never counted as deleted, so the purge tries it again and the deletion record never claims a key it can't prove gone (7.7).

### Q8. Does CI need an S3-compatible server to test signed URLs?

**Design.** The brief offers a container in CI if the fake can't verify AWS signatures.

**Reading.** No. `test/fake-s3.ts` verifies Signature V4 (header and query) with its own implementation on `node:crypto`, independent of aws4fetch, and checks expiry against the test's clock, so every suite feature, `signed-urls` and `clock` included, runs in CI with Postgres only. No change request to `.github/workflows/` is needed.

### Q9. Which URL style?

**Reading.** R2: path style on the account endpoint, `https://{account}.r2.cloudflarestorage.com/{bucket}/`, as R2's documentation uses it, signed for the region `auto`. S3: virtual-hosted style, `https://{bucket}.s3.{region}.amazonaws.com/`, which AWS recommends; `S3_REGION` defaults to `ca-central-1`, where the AWS fallback runs (7.1). The bucket's CORS rules for browser uploads are W1-INFRA's.

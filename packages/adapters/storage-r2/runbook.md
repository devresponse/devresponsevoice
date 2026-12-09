# Runbook: packages/adapters/storage-r2

Cloudflare R2 is the live object storage (7.1). New writes go to the active store; reads and deletes try both (7.1, 7.7).

## The API check fails with `auth`

1. The message names missing settings: set them (`R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`) in the hosting platform's secret store for the edge and the runner, never the parser, and redeploy.
2. The message says the bucket does not exist: the bucket setting is mistyped or the bucket was deleted. Fix the setting and redeploy; until then the store answers nothing, not empty.
3. Otherwise the key was refused: check it still exists and is allowed on the bucket in the Cloudflare dashboard (R2, the bucket, Settings). Rotate it by saving the new pair, redeploying, then deleting the old one.

## The deletion log can't be written

A request to delete a document answers 503, an organization purge's step fails and is tried again, and the server logs `deletion log write failed` (apps/server; contracts QUESTIONS.md Q254). Read the failure in that line:

1. It names missing settings: set `R2_DELETION_LOG_BUCKET`, `R2_DELETION_LOG_ACCESS_KEY_ID` and `R2_DELETION_LOG_SECRET_ACCESS_KEY` (and `R2_ACCOUNT_ID`) for the edge and the runner, and redeploy.
2. `auth`: the deletion log's own token was refused, or isn't allowed on `voice-deletion-log-<env>`. Make a new token with Object Read & Write on that bucket only, save it, redeploy, then delete the old one.
3. Anything else is R2 itself. Meanwhile a new deletion is refused and has to be asked for again, while a deletion already running finishes, and its job keeps trying to log it until R2 answers.

## `quota`

The account can't be used: unpaid, suspended or disabled. Fix the account; meanwhile the failover moves new writes to the other store (7.3). Reads keep trying both.

## `rate_limited`

The store is throttling (503 SlowDown or 429). It never opens a breaker. Persistent throttling on one prefix means too many writes to it at once; spread them out.

## A deletion reports `failedKeys`

The deletion job retries the prefix: every step can run twice (7.7). A key that keeps failing: look it up in the Cloudflare dashboard (R2, the bucket, Settings), check for a legal hold or bucket lock, and delete it by hand only under the deletion runbook, then rerun the purge so the deletion record is written.

## Signed uploads are refused (403)

- The browser sent another `Content-Type` than the one signed: the UI must send exactly the type it declared to `POST /v1/uploads`.
- The URL expired (10 minutes for uploads, 5 for downloads).
- The bucket's CORS rules must allow `PUT` with `Content-Type` from the UI's origin, and `GET` for downloads.

## Running the contract suite on the live bucket

See the README, "Running the suite on a sandbox". Use a test bucket, never production.

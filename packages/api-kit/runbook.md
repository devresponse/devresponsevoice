# Runbook: packages/api-kit

## Every request answers 401 unauthorized with error="invalid_token"

The edge can't verify kit tokens. Look for `kit token rejected` log lines and their `reason`:

- `unknown_key`: the token's key isn't in the kit's JWKS. If the kit rotated its key, the edge fetches the JWKS again at most every 30 seconds, so this clears by itself. If it doesn't, check that `KIT_URL` names the right kit (`curl $KIT_URL/api/v1/jwks.json`).
- `wrong_issuer`: the token's `iss` is not `KIT_URL`. Fix `KIT_URL`, with no trailing path.
- `expired` or `not_yet_valid` on every request: the edge's clock is off by more than 30 seconds. Check the host's time.
- `kit JWKS refresh failed; keeping the last-known keys` (warn): the kit is unreachable. Tokens signed with the known keys keep working; a new key won't until the kit answers.

## Operators get 401 and the log says "kit token refused"

The token carries a `voice.ops.*` permission for an organization other than the operator's. `VOICE_OPERATOR_ORG_ID` must hold DevResponse's kit organization ID. When it is unset no token may carry operator permissions, so the operator screens stop working: set it.

## Clients get 429 rate_limited

One token source made more than `API_RATE_LIMIT_PER_MINUTE` requests in a minute on one edge copy. `RateLimit` shows what is left. Raise the variable only for a known good reason; each copy counts on its own (QUESTIONS.md Q1).

## A POST answers 409 conflict, or 422 invalid_input pointing at /headers/idempotency-key

409: the first request with that key is still running on this copy; retry after it ends. 422: the key is missing, malformed, or was reused with another body; it must use a new key for a new request. Both are client mistakes, not outages.

## A route answers 501 not_implemented

The route is declared but no package implements it yet. Check STATUS.md for the work package that owns it.

## The edge won't start: "Routes served but not in /v1/openapi.json"

A package served a route with `get`/`post` instead of `.openapi(catalogRoute, ...)`. Fix that package; never exempt the route (10.8).

## Writes, operator requests or act-as requests answer 500, and the log says "audit write failed"

The audit log didn't take the request's entry, so the answer became a 500 (QUESTIONS.md Q6): the log line has the method, path, the status the request would have answered and the error. A write may have been made: its client retries, and its `Idempotency-Key` replays the first answer. Fix what the error names, usually the database. Until it is fixed, organizations can still read their own data, and nothing else goes through.

## The runner won't start: "KIT_URL ... required"

Since 9 December 2026 the runner reads the kit too (the organization sync and the people lookup, 6.4), so `KIT_URL` must be set on the runner as on the edge, with the same value (QUESTIONS.md Q14).

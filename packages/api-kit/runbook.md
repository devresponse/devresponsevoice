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

One token source made more than `API_RATE_LIMIT_PER_MINUTE` requests in a minute, over every edge copy together. `RateLimit` shows what is left. Raise the variable only for a known good reason (QUESTIONS.md Q1).

If the log says "rate limits: Postgres could not count, so this copy counts alone for a while", the limits are looser until it stops: look at the database (packages/db runbook).

## A POST answers 409 conflict, or 422 invalid_input pointing at /headers/idempotency-key

409: the first request with that key is still running, on this copy or another; retry after it ends. If the copy that ran it died, the key is free again after 5 minutes. 422: the key is missing, malformed, or was reused with another body; it must use a new key for a new request. Both are client mistakes, not outages.

## A route answers 501 not_implemented

The route is declared but no package implements it yet. Check STATUS.md for the work package that owns it.

## The edge won't start: "Routes served but not in /v1/openapi.json"

A package served a route with `get`/`post` instead of `.openapi(catalogRoute, ...)`. Fix that package; never exempt the route (10.8).

## Writes, operator requests or act-as requests answer 500, and the log says "audit write failed"

The audit log didn't take the request's entry, so the answer became a 500 (QUESTIONS.md Q6): the log line has the method, path, the status the request would have answered and the error. A write may have been made: its client retries, and its `Idempotency-Key` replays the first answer. Fix what the error names, usually the database. Until it is fixed, organizations can still read their own data, and nothing else goes through.

## The runner won't start: "KIT_URL ... required"

Since 9 December 2026 the runner reads the kit too (the organization sync and the people lookup, 6.4), so `KIT_URL` must be set on the runner as on the edge, with the same value (QUESTIONS.md Q14).

## Rotating the call token keys

Every call's token is signed with the first key in `CALL_TOKEN_KEYS` and checked with any key listed there (6.3; QUESTIONS.md Q16). A token lives until its call's limit plus 5 minutes: 35 minutes for the default 30-minute limit, longer where a managed plan sets a longer limit. The edge and the runner must always hold the same value. Rotate in three deploys, so no copy ever meets a token signed with a key it doesn't know:

1. Make a new secret with `openssl rand -base64 32` and pick a new kid, such as the date (`k20270115`). Add it second, after the current key: `CALL_TOKEN_KEYS=<old kid>:<old secret>,<new kid>:<new secret>`. Deploy the edge and the runner. Every copy now checks both keys and still signs with the old one.
2. Swap the order, so the new key signs: `<new kid>:<new secret>,<old kid>:<old secret>`. Deploy both roles.
3. Wait longer than the longest call limit plus 5 minutes after step 2 finished on every copy, then remove the old key: `<new kid>:<new secret>`. Deploy both roles.

The values live only in the hosting platform's secret store (AGENTS.md, "Where keys live"); never paste one into a ticket, a log or a chat.

**A key leaked.** Skip the waiting: set only a new key (`<new kid>:<new secret>`) on both roles at once. Calls in progress whose tokens the leaked key signed lose their tools (401) until they end; new calls are unaffected. Then look for `call token rejected` lines with `reason` `bad_signature` or `unknown_key` from addresses that aren't the engines'.

## Tool requests answer 401, and the log says "call token rejected"

The engine sent a call token the edge refuses (`/mcp` or `/tools/{name}`). The line's `reason` says why:

- `unknown_key`: the token names a key this copy doesn't hold. Either a rotation removed the old key too early (step 3 above), or copies run with different `CALL_TOKEN_KEYS`. Make every edge and runner copy hold the same value.
- `bad_signature`: the token's key is known but the secret differs. The runner signs outbound calls' tokens and the edge checks them, so the two roles hold different secrets under the same kid. Set the same value on both.
- `expired`: the call outlived its token (its limit plus 5 minutes), or a copy's clock is off by more than 30 seconds. Check the host's time.
- `malformed` or `invalid_claims`: not one of our tokens. Nothing to fix unless it repeats from an engine's addresses, which would mean call setup wrote something else into the tool's auth.

The tool server answers 401 too for a token whose call has ended; that is not a fault.

## Tool requests answer 503 unavailable, "no call token keys"

The edge was built without call token keys, so it refuses every tool request rather than let one through. `CALL_TOKEN_KEYS` is required at start, so this means the server was composed without them: a wiring fault in apps/server, not a setting to change.

## The edge or the runner won't start: "CALL_TOKEN_KEYS ..."

Since 9 December 2026 both roles need the call token's keys (QUESTIONS.md Q16). Set `CALL_TOKEN_KEYS` to the same value on the edge and the runner. The message names the key by its position (`key 1`, `key 2`) and says what is wrong with it: a kid of 1 to 64 letters, digits, `_` or `-` before the colon, a secret of at least 43 base64 characters after it, one or two keys, each kid once. It never repeats a secret.

## A webhook answers 413 payload_too_large

The vendor sent a body larger than the route takes (QUESTIONS.md Q15): 1 MB for every webhook but ElevenLabs', which takes 32 MB because its post-call webhook carries the call's audio. A vendor that starts sending larger bodies, such as longer recordings, needs the limit raised in `src/catalog/calls.ts`.


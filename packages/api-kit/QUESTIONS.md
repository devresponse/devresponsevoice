# Questions: F4 API kit

Questions the design didn't answer while building the API's middleware and route catalog, with the reading chosen (AGENTS.md rule 9). Each reading is the most conservative one found; the integrator or Yuri can overrule any of them.

## Numbers the design doesn't give (brief F4, request 6)

### Q1. What is the rate limit?

**Design.** 10.4: "Per token source (session or credential), with `RateLimit` headers". No number, no store.

**Reading.** 600 requests a minute per token source (the token's `cid`: a session or an API key), in fixed one-minute windows, counted across every copy in Postgres (`ops.request_counts`, src/shared-stores.ts). A copy takes numbers in blocks of 2% of the limit and hands them out from memory, so the copies together never pass 600, and a source whose requests reach N copies may be refused up to N - 1 blocks (12 each) early. While Postgres can't count, each copy counts alone, so a limit never takes the API down. Headers follow the IETF RateLimit draft: `RateLimit-Policy: "default";q=600;w=60` and `RateLimit: "default";r=<left>;t=<seconds>`; a 429 adds `Retry-After`. Set with `API_RATE_LIMIT_PER_MINUTE`. Until 31 December 2026 each copy counted alone.

### Q2. How long is an Idempotency-Key kept, and where?

**Design.** 10.4: "`Idempotency-Key` on every POST". No window, no store.

**Reading.** 24 hours, in Postgres, shared by every copy (`ops.request_answers`, src/shared-stores.ts; `API_IDEMPOTENCY_WINDOW_SECONDS`). The key is scoped to the token source, the organization (the one acted as, with `DR-Act-As`), the method and the path, and bound to a SHA-256 of the body. A POST without a key is refused (422 `invalid_input` pointing at `/headers/idempotency-key`), the strict reading of "on every POST". Answers below 500 are kept, a refused request's 4xx included; a 5xx releases the key so a retry runs again. The answer's body is sealed (AES-256-GCM) with a key made from the request's scope and the header itself, since it may hold a secret shown once; the table has only a hash of those. A copy that dies while a request runs leaves its key claimed for 5 minutes, as long as Railway lets a request go unanswered; a retry until then gets 409, and one after that runs again. So domain handlers that must not run twice (call tasks, campaigns, checkout) still need their own unique keys in the database.

### Q3. How much clock skew, and how often is the JWKS fetched?

**Design.** 10.9 gives tokens of at most 15 minutes signed with Ed25519, verified against the kit's JWKS. No skew, no refresh interval.

**Reading.** 30 seconds of skew on `exp`, `nbf` and `iat`. The JWKS is fetched with the first token, and again when a token names an unknown `kid`, at most once every 30 seconds. When the fetch fails the last-known keys stay in use and a warning is logged, so a kit outage doesn't stop calls already authorized.

### Q4. Is If-Match required?

**Design.** 10.4: "ETag and If-Match". Not whether a change without it is refused.

**Reading.** Optional. Every 200 JSON GET carries an ETag and answers 304 to `If-None-Match`. A PATCH, PUT or DELETE on a resource with an ETag accepts `If-Match` and answers 412 when it names another version; without it the change goes through. Requiring it (428) would break simple scripts and the CLI's one-shot commands. Routes that take it are marked with `if-match` in the document.

### Q5. What page size?

**Design.** 10.4: "Cursor-based". No sizes.

**Reading.** `limit` defaults to 50 and may be 1 to 200. Cursors are opaque base64url, at most 512 characters; a cursor the route can't read is a 422 `invalid_input` pointing at `/query/cursor`.

### Q6. Which requests does the audit log record, and when?

**Design.** 8: `audit_log` "records every write through `/v1`", with the status answered. 10.4 and 12 "Operator access": "Every `/v1/ops` call and act-as use is audited and visible to the organization in `/v1/audit`". Nothing said when a row is written, or what happens when it can't be.

**Reading (integrator, 9 December 2026; it replaces the first reading, an `act-as` log line written before the handler ran).** One hook, `RequestAudit` (`src/audit.ts`), gets one entry for every request `authorize` let through that is a write (any method but GET and HEAD), a `/v1/ops` request or a `DR-Act-As` request, reads included, once it is answered: the caller, the organization the request worked on, whether it acted as it, the method, the path, the route that answered as the catalog writes it (`/v1/agents/{id}`, or null when none did, such as an idempotent replay), its parameters, the route group, the status and the time. A request refused before that (401, 403, 404) is not recorded. The answer waits for the hook. When the hook fails, the client gets a 500 in place of the answer, with none of the answer's own headers (CORS and the rate limit stay), and the error is logged: nobody reads data as an organization without a trace, and a write's client retries, which its `Idempotency-Key` answers from the first answer while the retry is recorded. W1-API implements the hook over `audit_log` and the server passes it to `createApiApp({ audit })`; until then the default writes an `audit` log line per entry with the user, both organizations, the token source, method, path, group and status.

### Q7. What is the largest request body?

**Design.** Silent; files go through signed uploads (10.9).

**Reading.** 1,000,000 bytes (`API_BODY_LIMIT_BYTES`), a 413 above it.

## The route catalog

### Q8. Fields the design names only in words

**Design.** 10.4 lists resources and some fields ("voice per engine, languages, greeting…"), not full schemas. The brief asks for full schemas.

**Reading.** Each resource has the fields 10.4, 8 and 14 name, in snake_case, with contract types where they exist (`CatalogPlanSchema`, `E164Schema`, `LanguageTagSchema` and so on). Where the design names a resource but not its fields (closures, services, FAQs, webhooks, usage rows, ops health) the schema holds the least a screen needs and is additive-only from here: the owning package can add fields, never remove them. Fields for open review questions are left out (brief F4).

### Q9. Message status values

**Design.** 10.4 "Messages: List; update status". No values.

**Reading.** `new` and `handled`. More values can be added later without a breaking change to requests; clients must treat the list as open.

### Q10. No list of the organization's numbers

**Design.** 10.4 "Numbers": `GET /v1/numbers/available`, `POST /v1/numbers`, `DELETE /v1/numbers/{id}`. No `GET /v1/numbers`.

**Reading.** Not declared. The UI needs the list; adding it is a design change for Yuri (and additive, so safe to add later).

**Resolved (8 December 2026, Yuri).** Added. Design 10.4 now lists `GET /v1/numbers`, the organization's own numbers, each with the agent that answers it. The catalog declares it as `listNumbers`: a cursor-paged list of `PhoneNumber`, in the `numbers` group, so reading it takes the same permissions as `GET /v1/numbers/available`.

### Q11. How does DELETE /v1/do-not-call name the entry?

**Design.** `GET/POST/DELETE /v1/do-not-call`, with no ID.

**Reading.** By `phone` in the query (`DELETE /v1/do-not-call?phone=+1...`), and `GET` takes the same `phone` to look one number up. An entry is one number, and the list keeps only a keyed hash of it, so there is no other ID to use and no list of numbers to page through.

### Q12. Every declared route answers 501 until its package implements it

**Design.** AGENTS.md rule 7: "every route you own is implemented (no 501 left)". Brief F4: "every /v1 and /v1/ops route declared with full schemas and scopes, returning 501".

**Reading.** F4 owns the declarations, not the routes' behaviour: each route belongs to the domain package that implements it (STATUS.md), and that package's definition of done covers its 501s. F4 itself implements `GET /v1/me` and `GET /v1/openapi.json`.

## Errors

### Q13. Which codes does the API answer with?

**Design.** 10.4: RFC 9457 problem+json. Core owns the shape and the code list (core QUESTIONS.md Q2).

**Reading.** Only core's codes, with core's statuses, titles and `urn:devresponse:voice:problem:<code>` types; api-kit defines none (integrator review of PR 18). No token or a bad one: 401 `unauthorized`, with `WWW-Authenticate: Bearer ..., error="invalid_token"` for a bad one. Missing permissions: 403 `not_allowed`. A path no route group covers, or a method the API doesn't use: 404 `not_found`. A malformed `DR-Act-As`, cursor or Idempotency-Key, or a key reused with another body: 422 `invalid_input`, with a field error whose pointer names the part (`/headers/dr-act-as`, `/query/cursor`, `/headers/idempotency-key`). A retry while the first request runs: 409 `conflict`. A body over the limit: 413 `payload_too_large`. Query strings never reach a log line: the API logs `path` only.

### Q14. Where do the kit's origin and Voice's own public origin live?

**Design.** 6.4: a Voice job reads every enabled organization from the kit every 5 minutes, and people's details through the same platform client; 10.1: vendors send webhooks to the edge's `/hooks/...` paths. The kit's origin was the server's setting, `KIT_URL`, for the edge only, which checks tokens; nothing declared Voice's public origin. One package owns each variable (core `checkEnv`), and a domain package can't import the server.

**Reading (integrator, 9 December 2026).** Both are this package's settings, for the edge and the runner, since every domain package may import it: `KIT_URL` (required, moved here from apps/server, https or http on this computer only, apps/server QUESTIONS.md Q4), which the runner's jobs need for the organization sync and the people lookup (W1-API), and `VOICE_PUBLIC_ORIGIN` (optional, an origin with no path, https or http on this computer only), from which work that gives a vendor a URL builds it, such as the SMS webhook of a number bought through `POST /v1/numbers`. Unset, that work refuses with `unavailable` and names the variable. The parser is asked for neither. The other settings here have defaults or are optional, so the runner needs nothing new but `KIT_URL`.

### Q15. What do the webhook and tool routes take, and what of /v1's middleware do they get?

**Design.** 10.1 lists the webhooks with their paths; each is checked by the vendor's signature with the secret of the credential its `routeToken` names, and is idempotent on the vendor's event ID. 10.3 serves the tools at `POST /mcp` and `POST /tools/{name}` with the call token as the bearer (6.3). 10.8: "Only `/v1`, `/hooks`, `/mcp`, `/tools` and `/healthz` are routed", and every route is in the OpenAPI document with its auth. No body limit and no rate limit is given for them.

**Reading (integrator, 9 December 2026).** api-kit declares the seven routes (`src/catalog/calls.ts`) with `defineCallRoute`, which refuses a declared request body: a signature covers the body's exact bytes, which the validator would parse and cache, so each handler reads `c.req.arrayBuffer()` or `c.req.raw` itself, and the tool server checks each tool's input with the contracts' schemas. Each answers 501 until its package implements it. A webhook has `security: []` and `x-voice-auth: { kind: vendor_signature }`; a tool route has the `callToken` scheme and `x-voice-auth: { kind: call_token }`. Each route has its own body limit, checked before its handler: 1,000,000 bytes, but 32,000,000 for ElevenLabs, whose post-call webhook carries the call's audio as base64 in its JSON. They get none of /v1's CORS, kit tokens, rate limit, audit log, idempotency keys or ETags: a vendor retries a webhook as it does, a handler is idempotent on the vendor's event ID (10.1), and a tool call is limited by its call token, which covers one call. A rate limit on them is a later change, if abuse shows it is needed.

### Q16. Where do the call token's keys live?

**Design.** 6.3: HS256, "two live keys", and "the same service signs and checks the token". Call setup and the tool server run on the edge (6.1); the dialer, which mints an outbound call's token (9.2), runs on the runner.

**Reading (integrator, 9 December 2026).** `CALL_TOKEN_KEYS`, this package's setting (contracts QUESTIONS.md Q259), required on the edge and the runner, never the parser: one or two `kid:secret` pairs separated by a comma, newest first. The first signs and every one verifies; a token names its key in its header's `kid`. A secret is at least 43 base64 or base64url characters (32 random bytes, such as `openssl rand -base64 32` prints), and its text is the HMAC key. A malformed value stops the role at start, and the message names the key by its position only, never by its text, since a pair written the wrong way round would put the secret where the kid goes. Rotation keeps both keys for longer than the longest call (runbook.md, "Rotating the call token keys").

### Q17. How does a client that can't follow a redirect get a stored file?

**Design.** 10.4: `GET /v1/calls/{id}/recording`, `GET /v1/messages/{id}/recording` and `GET /v1/knowledge/documents/{id}/file` redirect to a signed URL valid 5 minutes. A page can't follow that redirect with its token: an `<audio>` element sends no `Authorization` header, a `fetch` with `redirect: 'manual'` gets an opaque redirect it can't read, and a `fetch` that follows it needs a CORS rule on storage for every UI address.

**Reading (integrator, 9 December 2026).** The three routes keep the redirect, and answer `200 { url, expires_at }` (`SignedUrl`) instead when the request's `Accept` names `application/json` with a quality above 0 (`src/signed-url.ts`). A wildcard alone, as a browser sends for a link or a media element, keeps the redirect. `expires_at` counts the time to live from the clock read before signing, rounded down to the second, so it is never later than the URL's own expiry. Both answers carry `Cache-Control: no-store` and `Vary: Accept`. The change is additive within /v1: a new success response on three existing operations. The Voice UI already asks this way (devresponseapps, app-voice `src/lib/voice-ui/signed-url.ts` and its QUESTIONS.md Q9).

**Decided** (Yuri, 10 December 2026, on the reading above: "Add the JSON answer"). The design's 10.4 conventions gain a "Files" row that states it.

### Q18. What do the public chat's routes get of /v1's middleware?

**Design.** 21.3: public, no kit token, a visitor's session token as the bearer, CORS for every origin without cookies, and every route in the OpenAPI document (10.8). 10.8 routes only `/v1`, `/hooks`, `/mcp`, `/tools` and `/healthz`; 21.3 adds `/chat/v1`.

**Reading (integrator, 25 December 2026).** api-kit declares the seven routes (`src/catalog/chat.ts`) with `definePublicRoute` (`src/public-routes.ts`), which takes only GET and POST under `/chat/v1/`. They carry `x-voice-auth: { kind: none }` or `{ kind: chat_session }`, never a scope. They get CORS for every origin, their own body limits (16 KB, and the contracts' `BODY_MAX_BYTES` for a message, since an AG-UI client sends the whole conversation back) and the server's services. They get none of /v1's kit tokens, rate limit per token, audit log, Idempotency-Key or ETags: a message's own ID stops a second send, and the handlers limit rates per visitor, address and conversation (21.6; modules/chat/service). The session token is checked by the handler, because only modules/chat/service can look it up.

### Q19. Which other sites may call /v1 from a browser?

**Design.** 10.8 names one browser origin, the Voice UI's. Yuri, 25 December 2026: Voice and the kit become part of one offering with allopages.com, and "the backend APIs that live inside dev response voice for now will become front-facing for allopages.com".

**Reading (integrator, 25 December 2026).** `API_BROWSER_ORIGINS` lists more origins, none by default. CORS only lets a page read the answers: every request still needs a kit token with the scopes it uses, and cookies are never accepted. How a page gets that token is the kit's: the Voice UI's way (its server exchanges the kit session for a 15-minute token) works for a site that shares the kit's session. A site that doesn't calls Voice from its server. modules/chat/service's runbook, "Connect a site with many businesses", has the steps for the text chat, which needs no token in the page.

### Q20. Where is the organization's tier checked?

**Design.** [Billing design](../../docs/design/billing-design.md), section 3: a person may do what their role allows and the organization's tier has.

**Reading.** On the route: `planFeature` in `defineRoute`, checked by plan-gate.ts after the token, the scope and the audit log, and before the idempotency key and the handler. So the answer names the tier only to somebody who may do the work, a refusal is in the audit log, and it is never replayed once the organization has the tier. The OpenAPI document shows it as `x-voice-plan-feature`. A route nobody has built keeps its 501. What only a handler knows, such as the number of agents, it refuses with the same `plan_required`.

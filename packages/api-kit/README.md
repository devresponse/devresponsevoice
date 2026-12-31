# packages/api-kit

`@devresponse/voice-api-kit`: what every package that serves `/v1`, `/v1/ops`, a vendor's webhook under `/hooks` or the tools at `/mcp` and `/tools/{name}` builds with. Owned by F4 (design 20.2, 20.5). It holds the API's middleware, the route catalog and the app factory; `apps/server` composes it with the routers the domain packages export.

## What is in it

| File | What |
| --- | --- |
| `src/app.ts` | `createApiApp`: the Hono app with the middleware below, the built-in routes, every discovered router and a 501 for each catalog route nobody implements yet. `createRouter()` for domain packages. `undeclaredRoutes` for the startup check (10.8). |
| `src/kit-token.ts` | `createKitTokenVerifier`: Ed25519 kit tokens checked against the kit's JWKS (`/api/v1/jwks.json`), keeping the last-known keys when the kit can't be reached. Claims go through the contracts' `kitCallerFromClaims` with the operator organization; a `KitTokenRefusedError` becomes a refused token, and the reason is logged. |
| `src/auth.ts` | `authenticate` (401) and `authorize` (404, 403, `DR-Act-As`). The rule comes only from the contracts: `routeGroupForPath`, `requiredScope(method, group, { actAs, path })`, `scopeSatisfies`. |
| `src/audit.ts` | `auditRequests`: once answered, every write, every `/v1/ops` request and every `DR-Act-As` request goes to the audit hook (`RequestAudit`), with its route, parameters and status; a hook that fails turns the answer into a 500 (QUESTIONS.md Q6). W1-API implements the hook over `audit_log`. |
| `src/plan-gate.ts` | The organization's tier: a route defined with a `planFeature` answers `plan_required` (403) with the lowest tier that has it, unless the tier has the feature (QUESTIONS.md Q20). On what creates, changes or uses a feature; `defineRoute` refuses it on a GET or a DELETE. |
| `src/rate-limit.ts` | Per token source (session or API key), with `RateLimit-Policy` and `RateLimit` headers and a 429 with `Retry-After`. |
| `src/shared-stores.ts` | The server's stores for those limits and for the Idempotency-Keys, in Postgres (`ops.request_counts`, `ops.request_answers`), so every copy counts and answers as one. `sharedRateLimits(services)` is the counter for a package's own limits (text chat, QR scans). |
| `src/idempotency.ts` | `Idempotency-Key` required on every POST; the first answer is replayed for the window (`Idempotent-Replayed: true`), another body with the same key is a 422, a retry while the first runs is a 409, a 5xx or a `plan_required` releases the key. |
| `src/etag.ts` | ETag on every 200 JSON GET, 304 on `If-None-Match`; `assertIfMatch` for handlers that change a resource (412). |
| `src/paging.ts` | Cursor paging: `PageQuerySchema`, `pageSchema`, `pageJson`, `encodeCursor` and `decodeCursor`. |
| `src/problem.ts` | RFC 9457 problem+json: `ApiProblem`, and the contracts' `DomainError` mapped to its HTTP status. |
| `src/route.ts` | `defineRoute(options, config)`: a `createRoute` config with the scope checked against the contracts at load time, the standard headers and error responses, `x-voice-scope`, `x-voice-extra-permissions` and `x-voice-plan-feature` in the document. |
| `src/catalog/` | Every endpoint of design 10.4 and 14.6, declared with full schemas and scopes, and the webhook and tool routes of 10.1 and 10.3 (`catalog/calls.ts`). |
| `src/call-routes.ts` | `defineCallRoute(options, config)` for the routes a call reaches outside /v1 (below), `callTokenAuth`, which checks the call token on `/mcp` and `/tools/*`, and `callToken(c)`, its claims in a tool handler. |
| `src/mcp.ts` | `serveMcp(options)`: one request answered by a new, stateless MCP server, in both protocol eras, always as JSON; `calledTools(body)`. For modules/calls/tools and packages/connector. |
| `src/public-routes.ts` | `definePublicRoute(options, config)` for the public chat's routes under `/chat/v1` (`catalog/chat.ts`; design 21.3), and their CORS (QUESTIONS.md Q18). |
| `src/call-token.ts` | `createCallTokens({ keys })`: signs and checks the call token (6.3), HS256 with WebCrypto, with one or two keys from `CALL_TOKEN_KEYS` (`parseCallTokenKeys`). The server wires the instance as `domain(services, 'callTokens')` (contracts QUESTIONS.md Q259). |
| `src/sealed-secret.ts` | `sealRowSecret` and `openRowSecret`: a secret kept in one table row, encrypted with a data key of its own that the `keys` service wraps, so a copy in another row doesn't open. |
| `src/signed-url.ts` | `answerSignedUrl(c, url, expiresAt)`: how a route serves a stored file (10.4 "Files"), a 302 to the signed URL, or `200 { url, expires_at }` when the request's `Accept` names `application/json` (`acceptsJson`), both `no-store`; `signedUrlExpiry` (QUESTIONS.md Q17). |
| `src/services.ts` | `Services`, what a route or a job reaches beyond its own package: `services(c)` for a route handler, `jobServices(job)` for a job, and `domain(services, key)` for another package's service (below). |
| `src/env.ts` | The variables this package reads, on the edge and the runner (`env = defineEnv(...)` from core, discovered by the server): the API's limits, the kit's and Voice's own origins, which domain packages read with `env.read()` (QUESTIONS.md Q14), and the call token's keys (Q16). |

## Implementing a route

A domain package never declares a catalog route again: it passes the catalog's own route object to its router, so the schema and the scope stay as declared, and the app refuses anything else.

```ts
// packages/agents/src/routes.ts
import { createRouter, org } from '@devresponse/voice-api-kit';

export const routes = createRouter();
routes.openapi(org.getAgent, async (c) => {
  const { id } = c.req.valid('param');
  const orgId = c.get('orgId'); // the organization acted as, with DR-Act-As
  return c.json(await agents.get(orgId, id), 200);
});
```

`c.get('caller')` is the verified `KitCaller`, `c.get('actAs')` says whether `DR-Act-As` was sent, and `c.get('routeGroup')` is the contracts' route group. A handler checks the extra permissions its route lists in `x-voice-extra-permissions` with the contracts' `extraPermissionAllowed`. A new endpoint that design 10.4 doesn't name needs a contract change request and a design change first.

## Webhooks and tools

The routes a call reaches outside /v1 are declared in `src/catalog/calls.ts` with `defineCallRoute` and exported by name (`openAiHook`, `twilioHook`, `ultravoxHook`, `elevenLabsHook`, `telnyxHook`, `chatChannelHook`, `mcpTools`, `runTool`). A package implements one as it does a /v1 route, with the catalog's own route object (QUESTIONS.md Q15):

| Route | Auth | Body limit | Implemented by |
| --- | --- | --- | --- |
| `POST /hooks/openai/{routeToken}` | The vendor's signature, checked by the handler | 1 MB | W1-SETUP |
| `POST /hooks/twilio/{routeToken}/{kind}` | The same | 1 MB | W1-TW |
| `POST /hooks/ultravox/{routeToken}`, `POST /hooks/telnyx/{routeToken}/{kind}` | The same | 1 MB | Their adapters' packages (phase 3) |
| `POST /hooks/elevenlabs/{routeToken}/{kind}` | The same | 32 MB: the post-call webhook carries the audio | Its adapter's package (phase 3) |
| `POST /hooks/email/{routeToken}` | `Authorization: Bearer` EMAIL_INBOUND_SECRET, checked by the handler | 36 MB: attachments come base64 | W2-EMAIL (modules/email/service) |
| `POST /mcp`, `POST /tools/{name}` | The call token, checked by `callTokenAuth` before the handler | 1 MB | W1-TOOLS |

A webhook's signature covers the body's exact bytes, so a call route declares no request body: the handler reads `await c.req.arrayBuffer()` (or `c.req.raw`) and checks the signature over those bytes before it parses anything. `services(c)` works as on /v1. None of /v1's CORS, kit tokens, rate limit, audit log, idempotency keys or ETags applies, so a webhook handler is idempotent on the vendor's event ID itself (10.1).

```ts
// packages/<yours>/src/routes.ts
import { createRouter, openAiHook, services } from '@devresponse/voice-api-kit';

export const routes = createRouter();
routes.openapi(openAiHook, async (c) => {
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  const { routeToken } = c.req.valid('param');
  // Find the credential the route token names, check the signature over `bytes`, then parse them.
  return c.body(null, 200);
});
```

On a tool route, `callToken(c)` is the verified token's claims (`CallTokenClaims`: organization, agent, call, direction, tools and task) and `c.get('orgId')` is its organization. The token is checked for its signature, key and expiry only: whether its call has ended, and whether the tool is among its `tools`, is the tool server's to check on every request, before the tool runs (6.3; contracts Q259). Call setup and the dialer mint tokens with `domain(services, 'callTokens').sign(claims)`, setting `exp` with the contracts' `callTokenExpiresAt`.

## Reaching the database and other services

A handler never opens a database pool, an adapter lookup or a jobs handle, and never constructs another package's service (AGENTS.md, "Services"). The server, `apps/server`, builds one `Services` per process and passes it to `createApiApp({ services })`; every request carries it, and `services(c)` returns it:

| Field | What |
| --- | --- |
| `db` | The Voice database. Open `withOrg` or `withPlatform` on it (`packages/db`); a bare query is refused. |
| `adapters` | The contracts' `AdapterLookup`: the active adapter for each dependency (7.2). |
| `jobs` | The jobs handle without `stop`: `send`, and `retry`, `cancel` and `metrics` for the operator's job routes. |
| `now()` | The clock. Use it, not `new Date()`, so a test can fix the time. |
| `notifications` | LISTEN on the process's one notification connection (`packages/db`, `Notifications`): `listen(channel, { onNotify, onReconnect })` resolves to a function that stops listening. A notification is a hint to look, never the data: one sent while the connection was down is lost, and `onReconnect` says to catch up. Tests pass `FakeNotifications` from `@devresponse/voice-db`, with `notify` and `drop`. |
| `logger` | The server's logger. |
| `domains` | Other packages' services by contracts interface, as the server has wired them so far. Read one with `domain(services(c), key)`, which throws `ServiceNotWiredError` (a logged 500) while its package hasn't merged. |

The keys of `domains` (`DomainServices`) are `events` and `platformEvents` (W1-EVT), `keys`, `credentials` and `terminationSecrets` (W1-CRED), `failover` and `health` (W1-FAIL), `greetings` (W1-PARSE), `uploads` (W1-UPL), `people` and `contacts` (W1-API), `limits` (W1-LIM), `email` (W2-EMAIL), `dialer` (W2-DIAL), `callTokens` (this package's `createCallTokens`, wired by the server; contracts Q259), `handoff` (W1-RUN; contracts Q258, Q260), `toolDispatcher` (W1-TOOLS; the runner's client delegation calls it), `deletionLog` (the integrator's, in apps/server; contracts Q254), and the tool services `knowledge`, `messages`, `appointments`, `verification`, `consent`, `calls` and `tasks` (contracts `ToolServices`). A package that implements one exports a factory for it, and the integrator wires it. Adding a key is a contract change request.

```ts
// packages/<yours>/src/routes.ts
import { createRouter, domain, org, services } from '@devresponse/voice-api-kit';
import { orgDb, withOrg } from '@devresponse/voice-db';

export const routes = createRouter();
routes.openapi(org.getAgent, async (c) => {
  const { db, now } = services(c);
  const owners = await domain(services(c), 'people').list(c.get('orgId'), 'owners');
  const agent = await withOrg(db, c.get('orgId'), (tx) => /* orgDb(tx)… */);
  // …
});
```

A job's run reads the same object with `jobServices(job)`: the runner gets it as `startJobs({ services })` (`packages/jobs`). In tests, build a `Services` from the contracts' fakes and the test database (`packages/db` README, "Testing"), and pass it to `createApiApp` and `startJobs`; `test/services.test.ts` shows one.

## Configuration

| Variable | Default | What |
| --- | --- | --- |
| `KIT_URL` | required, edge and runner | DevResponse Kit's origin: the tokens' issuer, where the JWKS is fetched (`/api/v1/jwks.json`), and where the runner reads organizations and people (6.4). https, or http on this computer only (apps/server QUESTIONS.md Q4). |
| `VOICE_PUBLIC_ORIGIN` | unset | The edge's public origin, such as `https://voice.example.com`, with no path: where vendors send webhooks (10.1). Unset, work that must give a vendor a URL, such as buying a number, refuses with `unavailable` (Q14). |
| `API_RATE_LIMIT_PER_MINUTE` | 600 | Requests per token source per minute, per edge copy (QUESTIONS.md Q1). |
| `API_IDEMPOTENCY_WINDOW_SECONDS` | 86400 | How long a POST's answer is replayed (Q2). |
| `API_BODY_LIMIT_BYTES` | 1000000 | The largest request body (Q7). Files go through signed uploads. |
| `VOICE_UI_ORIGIN` | unset | The Voice UI's origin, allowed by CORS. Unset: no CORS headers. |
| `API_BROWSER_ORIGINS` | unset | More origins allowed by CORS, separated by commas: other products' sites that call /v1 from their pages (QUESTIONS.md Q19). |
| `CALL_TOKEN_KEYS` | required, edge and runner | The call token's keys (6.3): `kid:secret`, newest first, one or two separated by a comma, each secret at least 43 base64 characters (`openssl rand -base64 32`). The first signs; both verify (QUESTIONS.md Q16; runbook.md, "Rotating the call token keys"). A secret: it lives only in the hosting platform's secret store. |

Tests: `bun test packages/api-kit` and `node toolchain/testing/src/run-node.ts packages/api-kit`.

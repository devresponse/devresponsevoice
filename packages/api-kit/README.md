# packages/api-kit

`@devresponse/voice-api-kit`: what every package that serves `/v1` or `/v1/ops` builds with. Owned by F4 (design 20.2, 20.5). It holds the API's middleware, the route catalog and the app factory; `apps/server` composes it with the routers the domain packages export.

## What is in it

| File | What |
| --- | --- |
| `src/app.ts` | `createApiApp`: the Hono app with the middleware below, the built-in routes, every discovered router and a 501 for each catalog route nobody implements yet. `createRouter()` for domain packages. `undeclaredRoutes` for the startup check (10.8). |
| `src/kit-token.ts` | `createKitTokenVerifier`: Ed25519 kit tokens checked against the kit's JWKS (`/api/v1/jwks.json`), keeping the last-known keys when the kit can't be reached. Claims go through the contracts' `kitCallerFromClaims` with the operator organization; a `KitTokenRefusedError` becomes a refused token, and the reason is logged. |
| `src/auth.ts` | `authenticate` (401) and `authorize` (404, 403, `DR-Act-As`). The rule comes only from the contracts: `routeGroupForPath`, `requiredScope(method, group, { actAs, path })`, `scopeSatisfies`. |
| `src/audit.ts` | `auditRequests`: once answered, every write, every `/v1/ops` request and every `DR-Act-As` request goes to the audit hook (`RequestAudit`), with its route, parameters and status; a hook that fails turns the answer into a 500 (QUESTIONS.md Q6). W1-API implements the hook over `audit_log`. |
| `src/rate-limit.ts` | Per token source (session or API key), with `RateLimit-Policy` and `RateLimit` headers and a 429 with `Retry-After`. |
| `src/idempotency.ts` | `Idempotency-Key` required on every POST; the first answer is replayed for the window (`Idempotent-Replayed: true`), another body with the same key is a 422, a retry while the first runs is a 409, a 5xx releases the key. |
| `src/etag.ts` | ETag on every 200 JSON GET, 304 on `If-None-Match`; `assertIfMatch` for handlers that change a resource (412). |
| `src/paging.ts` | Cursor paging: `PageQuerySchema`, `pageSchema`, `pageJson`, `encodeCursor` and `decodeCursor`. |
| `src/problem.ts` | RFC 9457 problem+json: `ApiProblem`, and the contracts' `DomainError` mapped to its HTTP status. |
| `src/route.ts` | `defineRoute(options, config)`: a `createRoute` config with the scope checked against the contracts at load time, the standard headers and error responses, `x-voice-scope` and `x-voice-extra-permissions` in the document. |
| `src/catalog/` | Every endpoint of design 10.4 and 14.6, declared with full schemas and scopes. |
| `src/services.ts` | `Services`, what a route or a job reaches beyond its own package: `services(c)` for a route handler, `jobServices(job)` for a job, and `domain(services, key)` for another package's service (below). |
| `src/env.ts` | The variables this package reads, on the edge and the runner (`env = defineEnv(...)` from core, discovered by the server): the API's limits, and the kit's and Voice's own origins, which domain packages read with `env.read()` (QUESTIONS.md Q14). |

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

The keys of `domains` (`DomainServices`) are `events` and `platformEvents` (W1-EVT), `keys`, `credentials` and `terminationSecrets` (W1-CRED), `failover` and `health` (W1-FAIL), `greetings` (W1-PARSE), `uploads` (W1-UPL), `people` and `contacts` (W1-API), `limits` (W1-LIM), `dialer` (W2-DIAL), `deletionLog` (the integrator's, in apps/server; contracts Q254), and the tool services `knowledge`, `messages`, `appointments`, `verification`, `consent`, `calls` and `tasks` (contracts `ToolServices`). A package that implements one exports a factory for it, and the integrator wires it. Adding a key is a contract change request.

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

Tests: `bun test packages/api-kit` and `node toolchain/testing/src/run-node.ts packages/api-kit`.

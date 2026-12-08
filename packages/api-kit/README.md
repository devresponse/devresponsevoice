# packages/api-kit

`@devresponse/voice-api-kit`: what every package that serves `/v1` or `/v1/ops` builds with. Owned by F4 (design 20.2, 20.5). It holds the API's middleware, the route catalog and the app factory; `apps/server` composes it with the routers the domain packages export.

## What is in it

| File | What |
| --- | --- |
| `src/app.ts` | `createApiApp`: the Hono app with the middleware below, the built-in routes, every discovered router and a 501 for each catalog route nobody implements yet. `createRouter()` for domain packages. `undeclaredRoutes` for the startup check (10.8). |
| `src/kit-token.ts` | `createKitTokenVerifier`: Ed25519 kit tokens checked against the kit's JWKS (`/api/v1/jwks.json`), keeping the last-known keys when the kit can't be reached. Claims go through the contracts' `kitCallerFromClaims` with the operator organization; a `KitTokenRefusedError` becomes a refused token, and the reason is logged. |
| `src/auth.ts` | `authenticate` (401) and `authorize` (404, 403, `DR-Act-As`). The rule comes only from the contracts: `routeGroupForPath`, `requiredScope(method, group, { actAs, path })`, `scopeSatisfies`. Every act-as use is recorded (`ActAsAudit`). |
| `src/rate-limit.ts` | Per token source (session or API key), with `RateLimit-Policy` and `RateLimit` headers and a 429 with `Retry-After`. |
| `src/idempotency.ts` | `Idempotency-Key` required on every POST; the first answer is replayed for the window (`Idempotent-Replayed: true`), another body with the same key is a 422, a retry while the first runs is a 409, a 5xx releases the key. |
| `src/etag.ts` | ETag on every 200 JSON GET, 304 on `If-None-Match`; `assertIfMatch` for handlers that change a resource (412). |
| `src/paging.ts` | Cursor paging: `PageQuerySchema`, `pageSchema`, `pageJson`, `encodeCursor` and `decodeCursor`. |
| `src/problem.ts` | RFC 9457 problem+json: `ApiProblem`, and the contracts' `DomainError` mapped to its HTTP status. |
| `src/route.ts` | `defineRoute(options, config)`: a `createRoute` config with the scope checked against the contracts at load time, the standard headers and error responses, `x-voice-scope` and `x-voice-extra-permissions` in the document. |
| `src/catalog/` | Every endpoint of design 10.4 and 14.6, declared with full schemas and scopes. |
| `src/env.ts` | The variables this package reads, edge only (`env = defineEnv(...)` from core, discovered by the server). |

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

## Configuration

| Variable | Default | What |
| --- | --- | --- |
| `API_RATE_LIMIT_PER_MINUTE` | 600 | Requests per token source per minute, per edge copy (QUESTIONS.md Q1). |
| `API_IDEMPOTENCY_WINDOW_SECONDS` | 86400 | How long a POST's answer is replayed (Q2). |
| `API_BODY_LIMIT_BYTES` | 1000000 | The largest request body (Q7). Files go through signed uploads. |
| `VOICE_UI_ORIGIN` | unset | The Voice UI's origin, allowed by CORS. Unset: no CORS headers. |

Tests: `bun test packages/api-kit` and `node toolchain/testing/src/run-node.ts packages/api-kit`.

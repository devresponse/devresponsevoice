# packages/org-api

`@devresponse/voice-org-api` (W1-API; design 6.4, 10.4, 12): the organization and operator API. It is built in several pull requests (docs/briefs/W1-API.md). This one holds the people lookup with the kit's platform client, contacts and the audit log's writer.

| Path | What |
| --- | --- |
| `src/kit-client.ts` | The kit's platform client (6.4): `client_credentials` at `/api/v1/auth/token` with no `resource`, then `GET /api/v1/organizations/{id}` and `GET /api/v1/users/{id}` as bearer, answers checked with the contracts' schemas. Failures are `KitLookupError`; a 404 is `{ found: false }`. |
| `src/people.ts` | `KitPeopleDirectory`, the contracts' `PeopleDirectory` (Q243): answers from memory for less than `KIT_SYNC.PEOPLE_CACHE_TTL_MS`, never from an older read. |
| `src/contacts.ts` | `PgContactService`, the contracts' `ContactService` (Q24), and the methods `/v1/contacts` uses. |
| `src/contact-routes.ts` | `/v1/contacts` (10.4 "Contacts"). |
| `src/audit-log.ts` | `createAuditLog`, the API kit's `RequestAudit` over `audit_log` (api-kit QUESTIONS.md Q6). |
| `src/routes.ts` | This package's router. |
| `src/env.ts` | `KIT_PLATFORM_CLIENT_ID` and `KIT_PLATFORM_CLIENT_SECRET`, optional, edge and runner. |
| `QUESTIONS.md` | What the design left open, and the reading taken. |

## Wiring (apps/server)

```ts
import { apiKitEnv } from '@devresponse/voice-api-kit'; // KIT_URL
import { createAuditLog, createContactService, createPeopleDirectory, kitPlatformClientFromEnv, orgApiEnv } from '@devresponse/voice-org-api';

const kit = kitPlatformClientFromEnv(orgApiEnv.read(), apiKitEnv.read().KIT_URL);
services.domains.people = createPeopleDirectory({ kit, now: services.now });   // one per process: it holds the cache
services.domains.contacts = createContactService({ now: services.now });
createApiApp({ ..., audit: createAuditLog({ db: services.db }) });
```

Both roles need the people lookup (W1-CRED's, W1-LIM's and W1-APPT's jobs email through it). Without the two settings the server still starts; every lookup then throws `PeopleLookupError` with reason `not_configured`, which those jobs retry.

## Configuration

| Variable | Default | What |
| --- | --- | --- |
| `KIT_PLATFORM_CLIENT_ID` | unset, edge and runner | The kit's platform OAuth client, holding only `platform.voice.lookup` (6.4; kit `docs/configuration.md`, "Connecting Voice, step by step", step 5). |
| `KIT_PLATFORM_CLIENT_SECRET` | unset, edge and runner | Its secret, shown once by the kit. In the hosting platform's secret store only. |

The kit's origin is the API kit's `KIT_URL`.

## Tests

`bun test packages/org-api` and `node toolchain/testing/src/run-node.ts packages/org-api`, with `DATABASE_URL` pointing at Postgres 18 with pgvector (packages/db README, "Testing"). The people lookup runs `peopleDirectoryContract` over an HTTP-level fake of the kit (`test/helpers.ts`), and the contacts `contactServiceContract` over the test database.

# modules/core/org-api

`@devresponse/voice-org-api` (W1-API; design 6.4, 10.4, 12): the organization and operator API. It is built in several pull requests (docs/briefs/W1-API.md). So far it holds the people lookup with the kit's platform client, contacts, the audit log's writer, the kit organization sync, `/v1/org`, `/v1/ops/orgs`, `/v1/agents` with the greeting conversion, `/v1/numbers`, `/v1/calls`, `/v1/usage`, `/v1/dashboard`, `/v1/audit`, the operator's usage, jobs, calls, audit and health, the copies' heartbeat, the nightly retention purge, the organization purge and the keeper of the organizations' trunks.

| Path | What |
| --- | --- |
| `src/kit-client.ts` | The kit's platform client (6.4): `client_credentials` at `/api/v1/auth/token` with no `resource`, then `GET /api/v1/organizations/{id}` and `GET /api/v1/users/{id}` as bearer, answers checked with the contracts' schemas. Failures are `KitLookupError`; a 404 is `{ found: false }`. |
| `src/people.ts` | `KitPeopleDirectory`, the contracts' `PeopleDirectory` (Q243): answers from memory for less than `KIT_SYNC.PEOPLE_CACHE_TTL_MS`, never from an older read. |
| `src/contacts.ts` | `PgContactService`, the contracts' `ContactService` (Q24), and the methods `/v1/contacts` uses. |
| `src/contact-routes.ts` | `/v1/contacts` (10.4 "Contacts"). |
| `src/audit-log.ts` | `createAuditLog`, the API kit's `RequestAudit` over `audit_log` (api-kit QUESTIONS.md Q6). |
| `src/kit.ts` | `useKitClient` and `kitClientFor`: the kit client of one `Services` (QUESTIONS.md Q12). |
| `src/org-sync.ts`, `src/jobs.ts` | The kit organization sync (6.4), job `orgs.sync` every 5 minutes: only an explicit `suspended` or `deleted` changes the status; the operator's alert after 30 minutes without a good read. |
| `src/org-settings.ts`, `src/org-routes.ts` | `GET` and `PATCH /v1/org`: settings that only narrow the defaults (contracts Q119, Q120, Q252), retention, the safety net, act-as refused on outbound settings (Q242). |
| `src/ops-org-routes.ts` | `/v1/ops/orgs`: enable from the kit, managed terms through `limits` (Q253), suspend and resume (Q255). |
| `src/agents.ts`, `src/agent-routes.ts` | `/v1/agents` (10.4 "Agents"): a recorded greeting attached, released and queued for conversion in the agent's transaction (`jobs.send(…, { tx })`) (contracts Q186, Q201); an agent with calls only marked deleted; its numbers left without an agent (QUESTIONS.md Q13). |
| `src/greetings.ts`, `src/jobs.ts` | Job `greetings.convert` (10.9 step 5): one clip per engine clip format, through `domain(services, 'greetings')`, stored in the upload's folder through `withFailover('storage')` (contracts `greetingClipKey`, QUESTIONS.md Q14); parser kills given up on (Q15). |
| `src/numbers.ts`, `src/number-routes.ts` | `/v1/numbers` (10.4 "Numbers"): searching and buying through `withFailover('carrier.numbers', …, { orgId })`, so the organization's credential binds the carrier and outages count toward its account's breaker; buying on the platform's trunk, or on the organization's own trunk made with `ensureTrunk` (briefs Q13; in its own carrier account with no safety net URL from here, QUESTIONS.md Q34), within the managed allowance (QUESTIONS.md Q19); releasing in the account that holds the number (Q20). |
| `src/calls.ts`, `src/usage-audit.ts`, `src/call-routes.ts` | `/v1/calls` (newest first, archived left out unless asked; detail with turns and legs; recording as a redirect to `signGet` from the store that holds it, or the URL as JSON when asked (api-kit `answerSignedUrl`); archive; delete for good: the row, and job `calls.delete_recording` queued in the same transaction, which retries until every store has deleted the recording, QUESTIONS.md Q25), `/v1/usage` (one month in the organization's time zone) and `/v1/audit` (with the operator's entries). The page and sum helpers take any query builder, for the operator's routes. |
| `src/dashboard.ts`, `src/dashboard-routes.ts` | `GET /v1/dashboard` (10.4 "Dashboard"; NF-21): totals of calls, chats, appointments, messages, contacts, agents and setup, one snapshot, each section null without the permission of the list it counts (QUESTIONS.md Q35). |
| `src/ops-routes.ts` | `/v1/ops/usage` (each organization's month, QUESTIONS.md Q27), `/v1/ops/jobs` with retry and cancel (`services.jobs`), `/v1/ops/calls` and the hang-up through W1-RUN's `calls` (briefs Q12), `/v1/ops/audit` and `/v1/ops/health` (copies, `call_state` leases, `jobs.metrics()` ready counts; briefs Q11). |
| `src/heartbeat.ts`, `src/tables.ts`, `migrations/` | `createHeartbeat`: each edge and runner copy's row in `org_api_copies` (QUESTIONS.md Q28). |
| `src/retention.ts`, `src/jobs.ts` | Job `retention.purge`, nightly at 03:17 UTC (12; briefs Q14; QUESTIONS.md Q30). |
| `src/org-purge.ts`, `src/jobs.ts` | The organization purge (7.7; briefs Q14): nightly sweep `orgs.purge_sweep` at 03:47 UTC and `orgs.purge` per organization: numbers in the operator's account released, index spaces dropped through `knowledgePurge` (its answer is the record's `search_index` stores), objects under `orgs/{org}/` in every store, rows in every catalog table but `orgs`, `usage` and `deletions`, a verified `deletions` record logged through `deletionLog` (QUESTIONS.md Q31 to Q33). |
| `src/org-trunks.ts`, `src/jobs.ts` | The keeper of the organizations' trunks (7.5 "Trunks"; apps/server QUESTIONS.md Q11), job `orgs.keep_trunks` every minute: each organization trunk's origination worked out as `chooseTrunk` does (`orgOrigination`: `credentialFor` per voice.inbound engine, read with `{ probe: false }`, so the operator's project while the organization's key is refused or its account's breaker isn't closed) and, only where it differs from the row's, sent to the carrier in the account that holds the trunk (`ensureTrunk`, origination only) and written to the row (QUESTIONS.md Q34). |
| `src/routes.ts` | This package's router. |
| `src/env.ts` | `KIT_PLATFORM_CLIENT_ID` and `KIT_PLATFORM_CLIENT_SECRET`, optional, edge and runner. |
| `QUESTIONS.md` | What the design left open, and the reading taken. |

## Wiring (apps/server)

```ts
import { apiKitEnv } from '@devresponse/voice-api-kit'; // KIT_URL
import { createAuditLog, createContactService, createHeartbeat, createPeopleDirectory, kitPlatformClientFromEnv, orgApiEnv, useKitClient } from '@devresponse/voice-org-api';

const kit = kitPlatformClientFromEnv(orgApiEnv.read(), apiKitEnv.read().KIT_URL);
services.domains.people = createPeopleDirectory({ kit, now: services.now });   // one per process: it holds the cache
services.domains.contacts = createContactService({ now: services.now });
useKitClient(services, kit);   // the organization sync and PUT /v1/ops/orgs/{id} read with the same client
const heartbeat = createHeartbeat({ db: services.db, copy: { role, runtime, version }, now: services.now, logger });
await heartbeat.start();       // edge and runner; await heartbeat.stop() on shutdown
createApiApp({ ..., audit: createAuditLog({ db: services.db }) });
```

`/v1/agents` needs W1-UPL's `uploads` service, and its job W1-PARSE's `greetings` converter (until then the job fails with `ServiceNotWiredError` and retries) and W1-FAIL's `failover` to write clips. The hang-up on `/v1/ops/calls/{id}/hangup` needs W1-RUN's `calls`. `/v1/numbers` needs W1-CRED's `credentials`, W1-FAIL's `failover` and W1-LIM's `limits`, the platform trunk at the carrier (made by the runner's `server.platform_trunk` job once `VOICE_PLATFORM_TRUNK_NAME` is set; apps/server QUESTIONS.md Q12) and the API kit's `VOICE_PUBLIC_ORIGIN`; without the last two, buying answers 503. The organization purge needs `deletionLog`, W1-KNOW's `knowledgePurge`, `credentials` and `failover` (to release numbers). The trunk keeper runs on the runner and needs `credentials`, the `voice.inbound` engines and the carrier adapters; with no organization trunk it reads one empty list a minute and asks no vendor anything. `/v1/org` and `/v1/ops/orgs` need W1-LIM's `limits` service: until it is wired they answer 500 (`ServiceNotWiredError`).

Both roles need the people lookup (W1-CRED's, W1-LIM's and W1-APPT's jobs email through it). Without the two settings the server still starts; every lookup then throws `PeopleLookupError` with reason `not_configured`, which those jobs retry.

## Configuration

| Variable | Default | What |
| --- | --- | --- |
| `KIT_PLATFORM_CLIENT_ID` | unset, edge and runner | The kit's platform OAuth client, holding only `platform.voice.lookup` (6.4; kit `docs/configuration.md`, "Connecting Voice, step by step", step 5). |
| `KIT_PLATFORM_CLIENT_SECRET` | unset, edge and runner | Its secret, shown once by the kit. In the hosting platform's secret store only. |

The kit's origin is the API kit's `KIT_URL`.

## Tests

`bun test modules/core/org-api` and `node toolchain/testing/src/run-node.ts modules/core/org-api`, with `DATABASE_URL` pointing at Postgres 18 with pgvector (packages/db README, "Testing"). The people lookup runs `peopleDirectoryContract` over an HTTP-level fake of the kit (`test/helpers.ts`), and the contacts `contactServiceContract` over the test database.

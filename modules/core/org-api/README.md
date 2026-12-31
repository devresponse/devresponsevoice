# modules/core/org-api

`@devresponse/voice-org-api` (W1-API; design 6.4, 10.4, 12): the organization and operator API. It is built in several pull requests (docs/briefs/W1-API.md). So far it holds the people lookup with the kit's platform client, contacts, the audit log's writer, the kit organization sync, `/v1/org`, `/v1/ops/orgs`, `/v1/agents` with the greeting conversion, `/v1/numbers`, `/v1/usage`, `/v1/dashboard`, `/v1/audit`, the operator's usage, jobs, audit and health, the copies' heartbeat, the nightly retention purge, the organization purge and the keeper of the organizations' trunks. Its tables are the core module's (`core.*`, db/migrations core baseline); `/v1/calls`, the operator's calls and hang-up, `calls.delete_recording` and the calls' retention moved to the calls module (modules/calls/history).

| Path | What |
| --- | --- |
| `src/kit-http.ts` | Requests to the kit as one of Voice's clients: `client_credentials` at `/api/v1/auth/token` with no `resource`, then a bearer token renewed before it expires. Failures are `KitLookupError`. |
| `src/kit-client.ts` | The kit's platform client (6.4): `GET /api/v1/organizations/{id}` and `GET /api/v1/users/{id}` as bearer, answers checked with the contracts' schemas; a 404 is `{ found: false }`. |
| `src/plan-roles.ts` | `createPlanRoles`, the contracts' `PlanRoles` (Q284): `PUT /api/v1/organizations/{id}/plan` as the client that may write plans. Billing's job calls it. |
| `src/people.ts` | `KitPeopleDirectory`, the contracts' `PeopleDirectory` (Q243): answers from memory for less than `KIT_SYNC.PEOPLE_CACHE_TTL_MS`, never from an older read. |
| `src/db.ts` | `core(tx, work)` and `corePlatform(tx, work)`: every statement of this package on core's tables runs as the core module (`inModule`). |
| `src/contacts.ts` | `PgContactService`, the contracts' `ContactService` (Q24), and the methods `/v1/contacts` uses, on `core.contacts` and `core.contact_identities` (the API's `phone` and `email` are the primary phone and email identities). Publishes `core.contact.created.v1`, `.updated.v1` (identities changed), `.merged.v1` (`merge`, no route yet, QUESTIONS.md Q36) and `.deleted.v1`, payload `{ contact_id, identities: [{ kind, value_norm }], merged_into_id? }`, in the change's transaction. |
| `src/contact-routes.ts` | `/v1/contacts` (10.4 "Contacts"). |
| `src/audit-log.ts` | `createAuditLog`, the API kit's `RequestAudit` over `core.audit_log` (api-kit QUESTIONS.md Q6); each row's `module` from the route's group. |
| `src/kit.ts` | `useKitClient` and `kitClientFor`: the kit client of one `Services` (QUESTIONS.md Q12). |
| `src/org-sync.ts`, `src/jobs.ts` | The kit organization sync (6.4), job `orgs.sync` every 5 minutes: only an explicit `suspended` or `deleted` changes the status; the longest unread first, and what a run has no time for is read by the next; the operator's alert after 30 minutes without a good read. |
| `src/org-settings.ts`, `src/org-routes.ts` | `GET` and `PATCH /v1/org`: settings that only narrow the defaults (contracts Q119, Q120, Q252), retention, the safety net, act-as refused on outbound settings (Q242). |
| `src/ops-org-routes.ts` | `/v1/ops/orgs`: enable from the kit, managed terms through `limits` (Q253), suspend and resume (Q255). |
| `src/agents.ts`, `src/agent-routes.ts` | `/v1/agents` (10.4 "Agents"): a recorded greeting attached, released and queued for conversion in the agent's transaction (`jobs.send(…, { tx })`) (contracts Q186, Q201); an agent with calls only marked deleted; its numbers left without an agent (QUESTIONS.md Q13). |
| `src/greetings.ts`, `src/jobs.ts` | Job `greetings.convert` (10.9 step 5): one clip per engine clip format, through `domain(services, 'greetings')`, stored in the upload's folder through `withFailover('storage')` (contracts `greetingClipKey`, QUESTIONS.md Q14); parser kills given up on (Q15). |
| `src/numbers.ts`, `src/number-routes.ts` | `/v1/numbers` (10.4 "Numbers"): searching and buying through `withFailover('carrier.numbers', …, { orgId })`, so the organization's credential binds the carrier and outages count toward its account's breaker; buying on the platform's trunk, or on the organization's own trunk made with `ensureTrunk` (briefs Q13; in its own carrier account with no safety net URL from here, QUESTIONS.md Q34), within the managed allowance (QUESTIONS.md Q19); naming the agent that answers one (Q13); releasing in the account that holds the number (Q20). |
| `src/usage-audit.ts`, `src/call-routes.ts` | `/v1/usage` (one month in the organization's time zone, from `billing.usage`: `sms_segments` shown as `sms` and `sms_in_segments` as `sms_in`; `mms`, which nothing counts, left out) and `/v1/audit` (with the operator's entries). |
| `src/dashboard.ts`, `src/dashboard-routes.ts` | `GET /v1/dashboard` (10.4 "Dashboard"; NF-21): totals of calls, chats, texts, emails, the inbox, appointments, messages, contacts, agents and setup, one snapshot, each section null without the permission of the list it counts (QUESTIONS.md Q35). Each module's figures are read as that module, one after another in the same transaction, and added up here. |
| `src/ops-routes.ts` | `/v1/ops/usage` (each organization's month, QUESTIONS.md Q27), `/v1/ops/jobs` with retry and cancel (`services.jobs`), `/v1/ops/jobs/dead-letters` with replay and discard (the relay's `voice.relay_dead_letters`, packages/jobs/runbook.md), `/v1/ops/audit` and `/v1/ops/health` (copies in `ops.instances`, `calls.state` leases, `jobs.metrics()` ready counts; briefs Q11). `/v1/ops/calls` and the hang-up are modules/calls/history's. |
| `src/heartbeat.ts` | `createHeartbeat`: each edge and runner copy's row in `ops.instances` (QUESTIONS.md Q28). |
| `src/retention.ts`, `src/jobs.ts` | Job `retention.purge`, nightly at 03:17 UTC (12; briefs Q14; QUESTIONS.md Q30): usage older than 7 years in `billing.usage`. The calls' part is modules/calls/history's `calls.retention_purge`. |
| `src/org-purge.ts`, `src/jobs.ts` | The organization purge (7.7; briefs Q14): nightly sweep `orgs.purge_sweep` at 03:47 UTC and `orgs.purge` per organization: numbers in the operator's account released, index spaces dropped through `knowledgePurge` (its answer is the record's `search_index` stores), objects under `orgs/{org}/` in every store, rows module by module (core last) in every table the catalog lists in that module's schema but `core.orgs`, `billing.usage` and `core.deletions`, as that module's platform role, counted as `<schema>_<table>`, a verified `core.deletions` record logged through `deletionLog` (QUESTIONS.md Q31 to Q33). |
| `src/number-release.ts`, `src/jobs.ts` | Phone numbers a plan has no room for any more (billing design, section 3): jobs `numbers.release_due`, daily at 15:10 UTC, and `numbers.release` per organization. Two emails, then the release at the carrier (QUESTIONS.md Q39). |
| `src/org-trunks.ts`, `src/jobs.ts` | The keeper of the organizations' trunks (7.5 "Trunks"; apps/server QUESTIONS.md Q11), job `orgs.keep_trunks` every minute: each organization trunk's origination worked out as `chooseTrunk` does (`orgOrigination`: `credentialFor` per voice.inbound engine, read with `{ probe: false }`, so the operator's project while the organization's key is refused or its account's breaker isn't closed) and, only where it differs from the row's, sent to the carrier in the account that holds the trunk (`ensureTrunk`, origination only) and written to the row (QUESTIONS.md Q34). |
| `src/routes.ts` | This package's router. |
| `src/enrolment-routes.ts` | `PUT` and `GET /v1/orgs/{id}/enrolment` (docs/design/billing-design.md, section 10): another DevResponse product's server opens the account of a business it verified. Turns the organization on, as an operator does, then calls billing's `Enrolments`. Only for the organizations in `VOICE_PRODUCT_ORG_IDS`. |
| `src/product-hold-routes.ts` | `POST /v1/billing/holds`, `/holds/{id}/settle` and `/release`: the same server charges its own AI work to such a business (contracts Q287). Billing's `productHolds` service holds and charges the credits |
| `src/env.ts` | `KIT_PLATFORM_CLIENT_ID`, `KIT_PLATFORM_CLIENT_SECRET`, `KIT_PLANS_CLIENT_ID`, `KIT_PLANS_CLIENT_SECRET` and `VOICE_PRODUCT_ORG_IDS`, optional, edge and runner. |
| `QUESTIONS.md` | What the design left open, and the reading taken. |

## Other modules' tables

No statement here touches two modules' schemas. Where a feature needs another module's rows, a small function runs a nested `inModule(tx, '<module>', …)` (or `inModulePlatform` in a platform transaction) in the caller's transaction:

| Function | Module | What |
| --- | --- | --- |
| `readCallSettings`, `writeCallSettings` (`src/org-settings.ts`) | calls | `calls.org_settings` for `GET`/`PATCH /v1/org` and `PUT /v1/ops/orgs/{id}` (the defaults while the row is missing; the row made on the first write). |
| `agentHasCalls` (`src/agents.ts`) | calls | Whether a deleted agent has calls, so it is only marked deleted. |
| `callOrg` (`src/audit-log.ts`) | calls | The organization of the call an operator's hang-up names. |
| `usageLines` (`src/usage-audit.ts`) | billing | `/v1/usage`. |
| `opsUsage` (`src/ops-routes.ts`) | billing | `/v1/ops/usage`, given each organization's time zone read from `core.orgs` first. |
| `callLeases` (`src/ops-routes.ts`) | calls | `/v1/ops/health`'s live call leases (`calls.state`). |
| `opsInstances` (`src/heartbeat.ts`) | ops | The heartbeat's rows, and the copies `/v1/ops/health` lists. |
| `purgeOldUsage` (`src/retention.ts`) | billing | `retention.purge`. |
| `transcriptCutoffs` (`src/org-purge.ts`) | calls | Each organization's transcript retention, for which purges are due. |
| `purgeTables`, `countRows`, `purgeRows` (`src/org-purge.ts`) | every module | The organization purge's step 4, per module schema. |
| the dashboard's `as(module)` (`src/dashboard.ts`) | calls, chat, sms, email, inbox, appointments, knowledge | Each module's figures. |

## Wiring (apps/server)

```ts
import { apiKitEnv } from '@devresponse/voice-api-kit'; // KIT_URL
import { createAuditLog, createContactService, createHeartbeat, createPeopleDirectory, kitPlatformClientFromEnv, orgApiEnv, planRolesFromEnv, useKitClient } from '@devresponse/voice-org-api';

const kit = kitPlatformClientFromEnv(orgApiEnv.read(), apiKitEnv.read().KIT_URL);
services.domains.people = createPeopleDirectory({ kit, now: services.now });   // one per process: it holds the cache
services.domains.contacts = createContactService({ now: services.now });
services.domains.planRoles = planRolesFromEnv(orgApiEnv.read(), apiKitEnv.read().KIT_URL, { now: services.now });
useKitClient(services, kit);   // the organization sync and PUT /v1/ops/orgs/{id} read with the same client
const heartbeat = createHeartbeat({ db: services.db, copy: { role, runtime, version }, now: services.now, logger });
await heartbeat.start();       // edge and runner; await heartbeat.stop() on shutdown
createApiApp({ ..., audit: createAuditLog({ db: services.db }) });
```

`/v1/agents` needs W1-UPL's `uploads` service, and its job W1-PARSE's `greetings` converter (until then the job fails with `ServiceNotWiredError` and retries) and W1-FAIL's `failover` to write clips. `/v1/numbers` needs W1-CRED's `credentials`, W1-FAIL's `failover` and W1-LIM's `limits`, the platform trunk at the carrier (made by the runner's `server.platform_trunk` job once `VOICE_PLATFORM_TRUNK_NAME` is set; apps/server QUESTIONS.md Q12) and the API kit's `VOICE_PUBLIC_ORIGIN`; without the last two, buying answers 503. The organization purge needs `deletionLog`, W1-KNOW's `knowledgePurge`, `credentials` and `failover` (to release numbers). The trunk keeper runs on the runner and needs `credentials`, the `voice.inbound` engines and the carrier adapters; with no organization trunk it reads one empty list a minute and asks no vendor anything. `/v1/org` and `/v1/ops/orgs` need W1-LIM's `limits` service: until it is wired they answer 500 (`ServiceNotWiredError`).

Both roles need the people lookup (W1-CRED's, W1-LIM's and W1-APPT's jobs email through it). Without the two settings the server still starts; every lookup then throws `PeopleLookupError` with reason `not_configured`, which those jobs retry.

## Configuration

| Variable | Default | What |
| --- | --- | --- |
| `KIT_PLATFORM_CLIENT_ID` | unset, edge and runner | The kit's platform OAuth client, holding only `platform.voice.lookup` (6.4; kit `docs/configuration.md`, "Connecting Voice, step by step", step 5). |
| `KIT_PLATFORM_CLIENT_SECRET` | unset, edge and runner | Its secret, shown once by the kit. In the hosting platform's secret store only. |
| `KIT_PLANS_CLIENT_ID` | unset, edge and runner | The kit's OAuth client that says which tier an organization is on, holding only `platform.plans.write` (kit `docs/configuration.md`, "Letting Voice's billing say which plan an organization is on"). Unset, AUTH is told nothing and Voice enforces the tiers all the same. |
| `KIT_PLANS_CLIENT_SECRET` | unset, edge and runner | Its secret. In the hosting platform's secret store only. |
| `VOICE_PRODUCT_ORG_IDS` | unset, edge and runner | The kit IDs of the organizations of other DevResponse products, separated by commas, whose servers may enrol a business with `voice.enrolments.manage`. Unset, every enrolment is refused. |

The kit's origin is the API kit's `KIT_URL`.

## Tests

`bun test modules/core/org-api` and `node toolchain/testing/src/run-node.ts modules/core/org-api`, with `DATABASE_URL` pointing at Postgres 18 with pgvector (packages/db README, "Testing"). The people lookup runs `peopleDirectoryContract` over an HTTP-level fake of the kit (`test/helpers.ts`), and the contacts `contactServiceContract` over the test database, with their events read back from `core.outbox`.

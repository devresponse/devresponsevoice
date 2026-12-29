# apps/server

`@devresponse/voice-server`: the one service, started in a role. Owned by F4 (design 20.2). F1 seeded it as an empty service; F4 made it the composition root: it discovers what each package registers (AGENTS.md rule 4) and serves the API from `@devresponse/voice-api-kit`.

## What it does

- Reads `ROLE` (`edge`, `runner` or `parser`) and `PORT` (default 8080) from the environment, and refuses to start without a valid role.
- Refuses to start unless the runtime reads the pinned time zone data, IANA tz 2026e (`src/tz.ts`). Calling hours depend on local time, and Bun 1.4.4's own data is an hour off for British Columbia, Alberta, Manitoba and the Northwest Territories from November 2026. The image sets `ICU_TIMEZONE_FILES_DIR`; locally, set it to the full path of `toolchain/ci/tz`.
- Discovers, in every service package (`apps/`, `packages/`, `modules/<module>/<package>`; `src/discovery.ts`): `src/routes.ts` (export `routes`, an `OpenAPIHono` from `createRouter()`), `src/jobs.ts` (export `jobs`), `src/consumers.ts` (export `consumers`, the module events the event relay applies), `src/env.ts` (export `env = defineEnv(...)`, found by core's `discoverEnv`) and `runbook.md`. Nothing is listed centrally. The database is built by module from `db/migrations` (db/README.md), applied by `@devresponse/voice-db`.
- Every role checks the environment with core's `checkEnv(await discoverEnv(), role)` at start and refuses to start with every problem listed; a role is asked only for the variables declared for it, so the parser gets no secrets (7.7).
- As `edge` and `runner`: builds one set of services for the process (`src/compose.ts`; QUESTIONS.md Q6) and starts W1-OPS's telemetry first, then the adapter lookup, the jobs, the credentials cache's `LISTEN` and the copy's heartbeat, and in the runner the alert evaluator. Every log line passes W1-OPS's log tap, which counts warnings and errors by message. On stop the evaluator stops first and the telemetry last before the database, so the last minute's metrics reach the store. The parser gets neither the tap nor telemetry (QUESTIONS.md Q10). Both need a migrated database to start (Railway's pre-deploy command, `infra/railway/migrate.sh`).
- `composeServices` takes `adapters`, the adapters its lookup serves, given what the coded ones are given (the credentials resolver, the database, the logger, the clock). The default is every coded adapter (`src/adapters.ts`). Check 1 on fakes (`test/check1.test.ts`; STATUS.md, "Check 1 evidence") passes the contracts' fakes under the same adapter IDs, so a whole call runs through the composed services with no vendor. It also takes `deletionLogStore`, the deletion log's bucket, by default R2's from the log's own settings; Check 1 on fakes passes a fake store and reads what each deletion logged. And it takes `cronMonitorIntervalSeconds`, how often the runner's job scheduler checks its schedules (pg-boss's 30 s by default): the event relay, which carries one module's events to the others every second, runs once the scheduler has read its schedule, so Check 1 passes 1.
- As `edge`: builds the API (`createApiApp`) with the discovered routers, the services, W1-API's audit log and the call tokens the services sign with; refuses to start when Hono serves a route that `/v1/openapi.json` doesn't declare (10.8); serves `/v1`, `/v1/ops`, the vendors' webhooks, the tool server and `/healthz`. It sends jobs and never works them.
- As `runner`: runs the call runner (W1-RUN's `createCallRunner`) and works the jobs and their schedules; serves `/healthz` only.
- As `parser`: serves the parser's private endpoints (W1-PARSE's `createParserApp`) and `/healthz`; it opens no database and reads no secret (7.7).
- On the edge, serves the connectors for Claude in front of the API (`src/connector.ts`, packages/connector), when `VOICE_PUBLIC_ORIGIN` and the kit's platform client are set.
- Answers `GET` and `HEAD /healthz` with `{"status":"ok","role":"<role>","runtime":"bun"|"node"}`.
- Stops cleanly on SIGTERM or SIGINT: the runner first drains its calls (9.3) and the parser its files, then the server closes and the services stop, and the process exits 0.
- Decides the capacity check before an automatic switch (`src/capacity.ts`; QUESTIONS.md Q8), counting the calls not ended in `calls.calls` as the calls module. The first vendor bindings (QUESTIONS.md Q7) are now seeded by the ops baseline (`ops.vendor_bindings`).
- Keeps the operator's own trunk at each carrier that takes traffic (`src/platform-trunk.ts`; QUESTIONS.md Q12): the runner's job `server.platform_trunk` (`src/jobs.ts`) makes the trunk named by `VOICE_PLATFORM_TRUNK_NAME` in the operator's default account with its `core.trunks` row (written as the core module), which buying a number needs, and points its origination at the `voice.inbound` engines that take traffic, the live one first. It runs every minute, and 10 seconds after a `voice.inbound` switch commits (`platformTrunkSwitchEffect`, W1-FAIL's switch effect wired in `compose.ts`). The disaster recovery URL stays the safety net's and termination the dialer's.
- Implements the deletion log (`src/deletion-log.ts`; 7.7 "Restores"; contracts QUESTIONS.md Q254): `createDeletionLog({ store, now, logger })` writes each entry to the log's own bucket, never the files bucket the storage adapters give, and answers `DomainError('unavailable')` when the bucket refuses. The server wires it as the `deletionLog` service, over a store made with `createR2Store(r2DeletionLogSettingsFromEnv())` (storage-r2 README) unless `composeServices` is given `deletionLogStore`, when it builds the services for the edge and the runner.

## Configuration

| Variable | Required | What |
| --- | --- | --- |
| `VOICE_OPERATOR_ORG_ID` | no | The kit ID of DevResponse's own organization, the only one whose tokens may carry `voice.ops.*`. Unset: no token may (QUESTIONS.md Q2). |
| `VOICE_PLATFORM_TRUNK_NAME` | no | The name of the operator's own trunk in this environment's carrier accounts, such as `voice-staging`: 3 to 63 lowercase letters, digits and hyphens, one per environment. The runner makes and keeps it; unset, it makes none, and numbers can't be bought (QUESTIONS.md Q12). |

Core's `VOICE_VERSION` names the build (default `dev`): the image sets it to the commit CI built it from, the start line logs it, and the heartbeat shows it for each copy.

The kit's origin, `KIT_URL`, which the edge verifies tokens against, Voice's public origin, the API's limits and the call token's keys, `CALL_TOKEN_KEYS`, are the API kit's variables (`packages/api-kit/README.md`, "Configuration"), because the runner reads them too. The edge builds one call token signer from `CALL_TOKEN_KEYS` (`callTokensFromConfig`) and gives it to the app, which checks the token on `/mcp` and `/tools/*`.

## Generated files

`bun run generate` (in this folder) writes `apps/server/openapi.json` and the client package `packages/api-client` (`@devresponse/voice-api-client`, typed with openapi-typescript over openapi-fetch). The merge bot runs it on `main` after each merge; a pull request never commits either (AGENTS.md rule 6). `bun run openapi:check` compares the document on `main` with the one the branch generates and fails on a breaking change (`src/openapi-diff.ts`; QUESTIONS.md Q3). The tests check that the generated client compiles.

## Run it

```sh
ROLE=edge bun run start          # Bun
ROLE=edge bun run start:node     # Node 24
curl localhost:8080/healthz
```

## What the checks need to start it

The smoke test and the image check (`toolchain/ci`) start this service on every pull request. Before the edge or the runner starts, each applies the migrations to the database it hands the service (`packages/db` `migrate`; the image check runs the image's own `infra/railway/migrate.sh`), so `DATABASE_URL` must name a Postgres 18 with pgvector that the checks may migrate. When the service comes to need more environment variables to start, list them with values that are safe for a check in `apps/server/check-env.json`, one JSON object of names and string values, for example `{ "KIT_URL": "http://kit.invalid" }`. Both checks read the file, so no file in `toolchain/` changes. A variable set in CI wins over the file, and CI sets `DATABASE_URL` to its Postgres 18 for the tests, the smoke test and the image check. The file is for checks only: never put a secret in it.

Tests: `bun test apps/server` (including the scope test over every route, the check that every endpoint of design 10.4 and 14.6 is declared, and the composition of the services against a test database) and `node toolchain/testing/src/run-node.ts apps/server`.

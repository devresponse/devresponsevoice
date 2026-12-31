# Runbook: apps/server

## The service exits at start with "ROLE must be one of edge, runner, parser"

`ROLE` is missing or misspelled. Set it on the container or the command: `ROLE=runner`. Each Railway service runs the same image with its own `ROLE`.

## The service exits at start with "Wrong time zone data"

The runtime did not read the pinned time zone files, so local times, and with them calling hours, would be wrong. `ICU_TIMEZONE_FILES_DIR` must hold the full path of the pinned files before the runtime starts: `/opt/icu-tz` in the image (the `Dockerfile` sets it), `toolchain/ci/tz` in a checkout. Setting it from inside a running process does nothing. If the message names a release that Node loaded, Node moved to newer data than the pinned release: update the pinned files (`toolchain/ci/runbook.md`, "Updating the time zone data"). Never remove the check to get a deploy through.

## A role exits at start with "invalid configuration"

The message lists every missing or invalid variable and the package that declares it, never its value. Set them on the service; each package's README says what they mean. `KIT_URL`, `CALL_TOKEN_KEYS` and `DATABASE_URL` are always needed on the edge, and `KIT_URL` and `CALL_TOKEN_KEYS` on the runner too (`packages/api-kit/runbook.md`).

## The edge exits at start with "Routes served but not in /v1/openapi.json"

A package serves a route outside the API's declarations (10.8). The message names it and the package's `routes.ts` is the place to fix it: implement the catalog route with `.openapi(route, handler)`. Never exempt it to get a deploy through.

## The edge exits at start with "must export `routes`" or "must export env = defineEnv"

A package's `src/routes.ts`, `src/jobs.ts` or `src/env.ts` breaks the convention (AGENTS.md rule 4). Fix that package, or roll back to the last image that started.

## "PORT must be a port number"

`PORT` holds something other than 0 to 65535. Unset it to use 8080.

## /healthz doesn't answer in a container

1. `docker logs <container>`: the first line is `{"msg":"started",...}` with the role, runtime and port.
2. The service listens on all interfaces at `PORT`; publish that port (`-p 8080:8080`).
3. Check the image itself: `bun toolchain/ci/src/image.ts <image> <bun|node>`.

## The edge or the runner exits at start with a database error

Both open the database at start: the adapter lookup reads `ops.vendor_bindings`, the jobs start pg-boss, and the credentials cache listens for changes. A connection error means `DATABASE_URL` is wrong or Postgres is down. A missing relation or role (`ops.vendor_bindings`, `pgboss`, `voice_jobs`) means the migrations didn't run: Railway runs `sh infra/railway/migrate.sh` before each deploy of the edge and the runner (packages/db runbook); run it by hand against the same database if a deploy skipped it.

## Work fails with "no vendor binding" or "the ... service is not wired"

"no vendor binding" for a dependency: its row is missing from `ops.vendor_bindings`. The first rows come from the ops module's baseline (`db/migrations/20261229000900_ops_baseline.sql`) for every dependency whose live adapter is coded (QUESTIONS.md Q7); `outbound.routes` and `payments` have none yet, by design. "The \"dialer\" service is not wired": W2-DIAL hasn't merged yet (Wave 2), so the work that needs it answers a logged 500 (QUESTIONS.md Q6). Neither is fixed by a restart.

## Buying a number answers 503, or the runner logs "platform trunk: ..."

The runner's job `server.platform_trunk` keeps the operator's own trunk in the operator's account at each carrier that takes traffic (QUESTIONS.md Q12), under the name in `VOICE_PLATFORM_TRUNK_NAME`, such as `voice-staging`. On a new environment it makes the trunk and its `core.trunks` row within a minute of the runner's start; the safety net then points the trunk's disaster recovery URL at its Function a minute or two later (modules/calls/safety-net runbook). Until the row exists, buying a number answers 503 and org-api logs "no platform trunk at the carrier". The job logs "platform trunk made" or "platform trunk origination changed" when it acts: on a new environment, 10 seconds after a `voice.inbound` switch, after a fallback engine is made Ready, or after the operator's OpenAI project ID changes.

- Nothing logged, and no row: `VOICE_PLATFORM_TRUNK_NAME` is unset on the runner, so the job does nothing. Set it in Railway, a name of its own for each environment, and redeploy the runner.
- "platform trunk: the operator's <vendor> credential is not configured, so <engine> is left off": an engine that takes traffic (live or Ready) has no operator key, so calls never ring there. Set the vendor's variables for the runner and the edge (modules/ops/credentials README) and redeploy, or put the engine back to Coded.
- "platform trunk: the operator's <vendor> credential is not configured, so <carrier> has no trunk": the same for a carrier.
- "platform trunk: no voice engine takes inbound calls with an operator credential, so no trunk is changed": every engine was left off, so each trunk keeps the origination it had.
- "platform trunk: <carrier>: the operator's trunk in this account is named <old>, not <new>, ...": `VOICE_PLATFORM_TRUNK_NAME` changed while the account has its trunk. Set it back, or rename the trunk: rename it at the carrier, run `UPDATE core.trunks SET name = '<new>' WHERE org_id IS NULL AND name = '<old>'` as `voice_core_platform` (`SET ROLE voice_core_platform` first), then set the variable.
- "platform trunk: <carrier>: <message>": the carrier failed or refused. The next minute tries again; a refusal that repeats is the account's, so check its key and its standing at the carrier.
- A trunk deleted by hand at the carrier: its row still names it, so the job sees nothing to change. As `voice_core_platform`, run `UPDATE core.trunks SET origination = '[]' WHERE org_id IS NULL AND name = '<name>'`; the next pass makes the trunk again under the same name and updates the row. The row can't be deleted once numbers are on it, and numbers that were on the deleted trunk must be put back on the new one at the carrier.
- Each environment needs its own carrier account (a Twilio subaccount will do), since the safety net keeps one Function and map per account.

## A deploy hangs on stop

On SIGTERM the service ends the event streams, tells clients for one second to open their next connection elsewhere, then takes no new one and lets the requests it has finish, for at most 20 seconds, then exits 0. The runner first drains: it takes no new call and waits for the calls it holds to end (9.3), so its stop can take as long as the longest call; Railway's drain time must cover that. The parser waits for the files in hand. If the platform kills it instead, check that nothing wraps the process: the image's command must run Bun or Node directly, so the signal reaches it. A runner killed before its calls end leaves them to another copy once their leases lapse.

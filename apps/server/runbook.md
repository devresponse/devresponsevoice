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

## A deploy hangs on stop

The service closes its listener and open connections on SIGTERM, then exits 0. If the platform kills it instead, check that nothing wraps the process: the image's command must run Bun or Node directly, so the signal reaches it.

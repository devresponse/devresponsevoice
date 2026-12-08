# Runbook: apps/server

## The service exits at start with "ROLE must be one of edge, runner, parser"

`ROLE` is missing or misspelled. Set it on the container or the command: `ROLE=runner`. Each Railway service runs the same image with its own `ROLE`.

## The service exits at start with "Wrong time zone data"

The runtime did not read the pinned time zone files, so local times, and with them calling hours, would be wrong. `ICU_TIMEZONE_FILES_DIR` must hold the full path of the pinned files before the runtime starts: `/opt/icu-tz` in the image (the `Dockerfile` sets it), `toolchain/ci/tz` in a checkout. Setting it from inside a running process does nothing. If the message names a release that Node loaded, Node moved to newer data than the pinned release: update the pinned files (`toolchain/ci/runbook.md`, "Updating the time zone data"). Never remove the check to get a deploy through.

## "PORT must be a port number"

`PORT` holds something other than 0 to 65535. Unset it to use 8080.

## /healthz doesn't answer in a container

1. `docker logs <container>`: the first line is `{"msg":"started",...}` with the role, runtime and port.
2. The service listens on all interfaces at `PORT`; publish that port (`-p 8080:8080`).
3. Check the image itself: `bun toolchain/ci/src/image.ts <image> <bun|node>`.

## A deploy hangs on stop

The service closes its listener and open connections on SIGTERM, then exits 0. If the platform kills it instead, check that nothing wraps the process: the image's command must run Bun or Node directly, so the signal reaches it.

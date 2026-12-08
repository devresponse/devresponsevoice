# apps/server

`@devresponse/voice-server`: the one service, started in a role. Owned by F4 (design 20.2). F1 seeded it with the empty service below so the image and CI could prove every role starts on both runtimes; F4 replaces it with the Hono app and the discovery of routes, jobs and migrations (AGENTS.md rule 4).

## What it does today

- Reads `ROLE` (`edge`, `runner` or `parser`) and `PORT` (default 8080) from the environment, and refuses to start without a valid role.
- Refuses to start unless the runtime reads the pinned time zone data, IANA tz 2026e (`src/tz.ts`). Calling hours depend on local time, and Bun 1.4.4's own data is an hour off for British Columbia, Alberta, Manitoba and the Northwest Territories from November 2026. The image sets `ICU_TIMEZONE_FILES_DIR`; locally, set it to the full path of `toolchain/ci/tz`.
- Answers `GET` and `HEAD /healthz` with `{"status":"ok","role":"<role>","runtime":"bun"|"node"}`, and anything else with a 404 problem document.
- Stops cleanly on SIGTERM or SIGINT.

## Run it

```sh
ROLE=edge bun run start          # Bun
ROLE=edge bun run start:node     # Node 24
curl localhost:8080/healthz
```

## What the checks need to start it

The smoke test and the image check (`toolchain/ci`) start this service on every pull request. When the service comes to need more environment variables to start, list them with values that are safe for a check in `apps/server/check-env.json`, one JSON object of names and string values, for example `{ "KIT_URL": "http://kit.invalid" }`. Both checks read the file, so no file in `toolchain/` changes. A variable set in CI wins over the file, and CI sets `DATABASE_URL` to its Postgres 18 for the tests, the smoke test and the image check. The file is for checks only: never put a secret in it.

Tests: `bun test apps/server` and `node toolchain/testing/src/run-node.ts apps/server`.

# apps/server

`@devresponse/voice-server`: the one service, started in a role. Owned by F4 (design 20.2). F1 seeded it with the empty service below so the image and CI could prove every role starts on both runtimes; F4 replaces it with the Hono app and the discovery of routes, jobs and migrations (AGENTS.md rule 4).

## What it does today

- Reads `ROLE` (`edge`, `runner` or `parser`) and `PORT` (default 8080) from the environment, and refuses to start without a valid role.
- Answers `GET` and `HEAD /healthz` with `{"status":"ok","role":"<role>","runtime":"bun"|"node"}`, and anything else with a 404 problem document.
- Stops cleanly on SIGTERM or SIGINT.

## Run it

```sh
ROLE=edge bun run start          # Bun
ROLE=edge bun run start:node     # Node 24
curl localhost:8080/healthz
```

Tests: `bun test apps/server` and `node toolchain/testing/src/run-node.ts apps/server`.

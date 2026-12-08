# Runbook: packages/core

## The service refuses to start with "invalid configuration"

The message lists each variable, the package that declares it and what is wrong, without the value.

1. Find the declaration: `<package>/src/env.ts`.
2. Set the variable in the hosting platform's secret store for that service and role (AGENTS.md, "Where keys live"). An empty value counts as unset.
3. Redeploy. Nothing else needs to change.

## "X is declared by both A and B"

Two packages declared the same variable. One must own it: remove it from the other's `src/env.ts` and have that package import the owner's `env` and read it there.

## Logs show `[redacted]` where a value was expected

The key's name matched a secret pattern (`password`, `token`, `secret`, `authorization`, `api_key`, `cookie`, `private_key`). Rename the field if it isn't a secret, for example `token_count` to `tokens`.

## No traces arrive

`withSpan` needs an OpenTelemetry SDK registered at start, which W1-OPS owns. Until then spans are no-ops by design.

# Runbook: organization and operator API

## People lookups fail (`PeopleLookupError`)

W1-CRED's, W1-LIM's and W1-APPT's emails go through the people lookup, which reads the kit with the platform client. Their jobs log the failure and retry. The message names what failed:

- `not_configured`: `KIT_PLATFORM_CLIENT_ID` or `KIT_PLATFORM_CLIENT_SECRET` is unset on the edge or the runner. Register the client in the kit (kit `docs/configuration.md`, "Connecting Voice, step by step", step 5) and set both in the hosting platform's secret store, then restart.
- `token_refused` (HTTP 401 or 400 from `/api/v1/auth/token`): the client was revoked or its secret rotated. Rotate it in the kit (`POST /api/v1/admin/oauth-clients/{id}/rotate-secret`) and set the new secret.
- `timeout`, `unreachable`, `status` (a 5xx): the kit is down or slow. Nothing to do on the Voice side: answers less than 10 minutes old are still used, and the jobs retry.
- `malformed`: the kit answered something the contracts refuse (a version mismatch between the kit and Voice). Compare the kit's spec version with `packages/contracts/spec/kit-token.json`.

## The audit log

Every write through `/v1`, every `/v1/ops` request and every act-as request is a row in `audit_log`. If the insert fails, the request answers 500 and the log has `audit write failed`: the database refused the row. Check the database first; no request succeeds without its row.

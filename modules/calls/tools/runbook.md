# Runbook: tools

The tool server answers every tool call an agent makes (design 10.3). The model never sees why a tool failed: it hears "It can't be done right now. Offer to take a message instead." (`unavailable`), and the reason is in the log.

## Callers are told "It can't be done right now"

Search the logs for `a tool call failed; the agent was told it is unavailable`, by `call_id` or `org_id`. Each line has `tool` and `stage`:

- `stage: service`: the tool's service threw something that isn't a refusal (a vendor's error, a database error, a bug). `error` names it. Fix the service it names (knowledge W1-KNOW, appointments and messages W1-APPT, call commands W1-RUN, consent W2-CONS, tasks W2-TASK).
- `stage: transaction`: the transaction couldn't open or commit, reading the call's verification or task failed, or the service's answer didn't match the tool's output schema (a `ZodError`). A `ZodError` is a bug in the service: its answer no longer matches the contracts.

Nothing a failed tool call did is kept: its transaction rolled back.

## A service keeps refusing

Refusals the model can act on (`not_found`, `conflict`, `not_verified` and the like) are logged at `info` as `a tool call was refused by its service`, with `code` only. Refusals by the gates (a tool not offered on the call, input that fails its schema, verification or the call's identity not yet confirmed, a transfer the task doesn't allow) are not logged: they are the catalog working as designed (contracts Q21, Q23).

## An engine gets 401 or 403 from the tool server

- 401 with `The call token is invalid or has expired`: api-kit refused it (signature, key or expiry); its log line `call token rejected` has the reason. After rotating `CALL_TOKEN_KEYS`, calls that started before still carry tokens signed with the old key: keep it second until they end (api-kit runbook).
- 401 with `the call it was issued for has ended`: the log line `call token refused: its call has ended or does not match` has `reason`: `call_ended` (the call ended: expected for an engine that calls a tool after hanging up), `call_not_found` (no such call in the token's organization: a bug in whoever minted it, or the call was deleted), or `claims_do_not_match_call` (the token's agent, direction or task isn't the call's: a bug in call setup or the dialer).
- 403 `not_allowed`: the token doesn't name that tool. Call setup or the dialer decides the token's tools (10.3).

## An engine's MCP client can't connect or list tools

- The server answers only POST. GET (an event stream) and DELETE (a session) aren't served: it is stateless and holds nothing between requests, so a client that insists on a session or a standing stream can't use it. Point that engine at `/tools/{name}` instead, or fix its client settings.
- A 406 or 415 comes from the MCP SDK: the client must send `Accept: application/json, text/event-stream` and `Content-Type: application/json` (Streamable HTTP).
- `tools/list` lists only the tools the call's token names. A tool missing from it wasn't given to the call by call setup or the dialer.

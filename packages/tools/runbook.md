# Runbook: tools

The tool server answers every tool call an agent makes (design 10.3). The model never sees why a tool failed: it hears "It can't be done right now. Offer to take a message instead." (`unavailable`), and the reason is in the log.

## Callers are told "It can't be done right now"

Search the logs for `a tool call failed; the agent was told it is unavailable`, by `call_id` or `org_id`. Each line has `tool` and `stage`:

- `stage: service`: the tool's service threw something that isn't a refusal (a vendor's error, a database error, a bug). `error` names it. Fix the service it names (knowledge W1-KNOW, appointments and messages W1-APPT, call commands W1-RUN, consent W2-CONS, tasks W2-TASK).
- `stage: transaction`: the transaction couldn't open or commit, reading the call's verification or task failed, or the service's answer didn't match the tool's output schema (a `ZodError`). A `ZodError` is a bug in the service: its answer no longer matches the contracts.

Nothing a failed tool call did is kept: its transaction rolled back.

## A service keeps refusing

Refusals the model can act on (`not_found`, `conflict`, `not_verified` and the like) are logged at `info` as `a tool call was refused by its service`, with `code` only. Refusals by the gates (a tool not offered on the call, input that fails its schema, verification or the call's identity not yet confirmed, a transfer the task doesn't allow) are not logged: they are the catalog working as designed (contracts Q21, Q23).

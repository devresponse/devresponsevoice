# Runbook: the evaluator's heartbeat went quiet

**Page:** from the paging tool itself, not from Voice: its heartbeat check for `OBSERVABILITY_HEARTBEAT_URL` stopped hearing from Voice. Design 13.4 "Paging and response"; docs/briefs QUESTIONS.md Q31.

## What fired

The evaluator (modules/ops/observability `src/evaluator.ts`) runs every minute in one runner copy and requests the heartbeat URL after each run in which every rule evaluated and every page it owed went out. A quiet heartbeat means one of:

- no runner copy is running, or none can reach the database (the evaluator needs it for its lease);
- a rule fails to evaluate (`observability.rule_failed` in the runner's log);
- a page is owed and can't be sent: both mailers fail (`observability.page_failed`), or `OBSERVABILITY_PAGE_EMAILS` is unset while an alert fires;
- the heartbeat request itself fails (`observability.heartbeat_failed`, with the status; the URL is never logged).

## What callers notice

Nothing by itself. But Voice can't page anybody now, so whatever else is wrong goes unseen: assume callers may be affected until checked.

## First checks

1. `GET /v1/ops/health`: are runner copies up and recently seen? If the API doesn't answer either, the edge or the database is down: see the incident steps in [the index](README.md).
2. The runner's log, last minutes: `observability.evaluator_failed`, `observability.rule_failed`, `observability.page_failed`, `observability.heartbeat_failed`.
3. Who holds the evaluator's lease, and when it last ran: `select holder, lease_expires_at, last_run_at from observability_evaluator;` (as the platform). `last_run_at` older than 3 minutes with runner copies up means the timer isn't running: restart the runner.
4. The alerts owed a page: `select key, fired_at, resolved_at from observability_alerts where fired_page_sent_at is null or (resolved_at is not null and resolved_page_sent_at is null);` Read their summaries there: they are what you would have been paged for.

## The fix

- Runner down or stuck: restart it (Railway, the runner service).
- Mailers failing: `GET /v1/ops/vendors` for the `email` dependency; switch to the fallback with `drv ops failover email` if the breaker hasn't. Pages owed go out at the next run.
- A rule failing: the error in the log names it; revert the deploy that brought it.
- Heartbeat URL refused: check the paging tool's check still exists and the URL in the secret store is current.

## How to confirm

The paging tool shows the heartbeat again, and `observability_evaluator.last_run_at` moves every minute.

## Who to tell

Nobody outside, unless the other alerts you find show callers were affected.

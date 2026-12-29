# Runbook: a breaker opened and new work couldn't move

**Page:** `[DevResponse Voice] log:breaker_could_not_move` (rule `breaker_could_not_move`, modules/ops/observability `src/signals.ts`). Design 7.3, 13.4 "Paging and response"; docs/briefs QUESTIONS.md Q37.

## What fired

modules/ops/failover logged `vendor breaker opened and new work could not move; paging the operator` in the last 10 minutes: a vendor's breaker on the platform's account opened, and the automatic switch to its fallback didn't happen. The line, in the edge's or runner's log, names the dependency, the adapter and the outcome (`manual_mode`, `no_ready_adapter`, `no_capacity` or `switch_failed`). The page counts the lines; it resolves 5 minutes after the last one leaves the window.

## What callers notice

New work on that adapter is refused for 5 minutes at a time: inbound calls go to the safety net, outbound calls and texts wait, emails go through the fallback only if `email` moved.

## First checks

1. The line itself, in the host's logs (Railway, edge and runner): search for the message above in the page's period.
2. `GET /v1/ops/vendors`: the dependency's binding, its levels and its breakers.

## The fix

By the outcome: [modules/ops/failover/runbook.md, "A breaker opened and nothing moved"](../../modules/ops/failover/runbook.md#a-breaker-opened-and-nothing-moved-paged-manual_mode-no_ready_adapter-no_capacity-switch_failed).

## How to confirm

`GET /v1/ops/vendors` shows the dependency on a working adapter with a closed breaker, and no new line comes; the page resolves.

## Who to tell

When calls went to the safety net: see [safety-net-took-calls.md](safety-net-took-calls.md).

# Runbook: billing

## `billing.apply_catalog` fails: "The billing catalog changes the terms of versions already written"

A release changed a tier, price, pack or credit rate that the database already holds, and someone may have bought it. Nothing was changed, and the terms already written still apply in the database. Put the written terms back in `modules/billing/service/catalog.json`, add the change as a new version with `on_sale: true`, set the old one to `on_sale: false`, and release again. `billing.catalog_runs` lists what each run found.

## Put an organization on a managed plan, or end it

`PUT /v1/ops/billing/accounts/{org}/managed` with `{ "allowances": { "voice_minutes", "text_segments", "transfers", "phone_numbers" }, "call_limit_seconds"? }` (needs `voice.ops.manage` and `voice.billing.manage`). The cycle and what it counted stay: new allowances apply from the next check on. A first PUT turns outbound on (`all`); turn it off with `PATCH /v1/ops/orgs/{id}` (`outbound_allowed: false`). An organization with a paid subscription answers 409: cancel it first. `DELETE` on the same path ends the plan: Free limits and outbound off at once, calls in progress untouched.

## `no billing managers to tell about an allowance or the spending cap`

The kit lists nobody with `voice.billing.manage` for the organization. The alert (its `kind`) is still on the organization's event stream and webhooks. Tell its contact by hand and ask them to name a billing manager in the kit.

## A billing alert email keeps failing

`limits.email_alert` retries for about 10 hours, then goes to the dead letters (`GET /v1/ops/jobs?status=failed`). It fails while the kit's people lookup can't answer or the email vendor refuses. Fix the cause, then `POST /v1/ops/jobs/{id}/retry`. Alerts not yet emailed stay in `billing.alerts` with `emailed_at` null, and `limits.email_alerts` sends them again every minute.

## An organization says calls go to its safety net

Read its account: `GET /v1/ops/billing/accounts?state=…` shows its usage, its allowances and its call limit. Calls are refused when the organization is suspended, when the allowance is used up and the plan doesn't allow overage (`out_of_minutes`), or when the overage reached its spending cap (`cap_reached`). On a managed account, raise the allowances with PUT. Own-key calls are never refused for minutes.

## An organization stays refused after its cycle ended

The cycle moves on only when `BillingLimits.rollCycle` runs for it: `limits.roll_cycles` sends `limits.roll_cycle` every 5 minutes for each organization whose cycle has ended. If one is stuck, look for a failed `limits.roll_cycle` in `GET /v1/ops/jobs?status=failed` and retry it. Until then, refused reservations answer a retry within a minute, and checks read the ended cycle's counters.

## Locks

Every write takes the organization's account row lock in the caller's transaction. A slow caller transaction holds the organization's other writes (other calls' clocks, reservations, counts) until it commits: look for long transactions in `pg_stat_activity` holding `billing.accounts` row locks.

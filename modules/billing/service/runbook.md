# Runbook: billing

## `billing.apply_catalog` fails: "The billing catalog changes the terms of versions already written"

A release changed a tier, price, pack or credit rate that the database already holds, and someone may have bought it. Nothing was changed, and the terms already written still apply in the database. Put the written terms back in `modules/billing/service/catalog.json`, add the change as a new version with `on_sale: true`, set the old one to `on_sale: false`, and release again. `billing.catalog_runs` lists what each run found.

## Put an organization on a managed plan, or end it

`PUT /v1/ops/billing/accounts/{org}/managed` with `{ "allowances": { "voice_minutes", "text_segments", "transfers", "phone_numbers", "ai_credits"? }, "call_limit_seconds"? }` (needs `voice.ops.manage` and `voice.billing.manage`). The month's credits are `ai_credits`, or what the minutes, texts and transfers cost when it is left out. The month and what it counted stay: the credits still unused change to match at once. A first PUT turns outbound on (`all`); turn it off with `PATCH /v1/ops/orgs/{id}` (`outbound_allowed: false`). An organization with a paid subscription or on a trial answers 409: end it first. `DELETE` on the same path ends the plan: Free limits and outbound off at once, calls in progress untouched.

## A request answers `plan_required`, or a text or email fails with it

The organization's tier lacks the feature or the room, which the answer names (`feature` or `limit`) with the lowest tier that has it (`plan`). `GET /v1/billing/entitlements` with `DR-Act-As` shows what the tier has. The organization buys that tier, or the operator puts it on a managed plan. Nothing it had is deleted: agents beyond the limit are paused, not removed.

One of our own organizations can meet this too. An organization that sends one-time codes for a product (`POST /v1/code-messages`), or that has no subscription because it is ours, needs a managed plan: PUT it on one when the environment is set up.

## `plan not taken by AUTH`

`billing.send_plan` couldn't tell AUTH (the kit) which tier an organization is on, and tries again after 5 minutes, or after an hour for an organization AUTH doesn't have. Nobody is refused or allowed anything in Voice because of it: Voice decides by the account. In AUTH, a new tier's permissions come late, and one that ran out still ends by itself. `reason` says why:

- `http_401`, `http_403` or `token_refused`: the client `KIT_PLANS_CLIENT_ID` was revoked, its secret rotated, or it holds another scope than `platform.plans.write`. Register it again (kit `docs/configuration.md`, "Letting Voice's billing say which plan an organization is on") and set both variables.
- `timeout`, `unreachable`, `http_5…`: AUTH is down or slow. Nothing to do.
- `unknown_organization`: AUTH has no organization with that ID. Check it there.

`billing.plan_pushes` has the last tier sent for each organization, when AUTH took it (`accepted_at`), the tries that failed and `last_error`. `plan taken by AUTH, which has no permission for some features` means AUTH is an older release than Voice: update it, and the tier is sent again within a day.

## `no billing managers to tell about the AI credits`

The kit lists nobody with `voice.billing.manage` for the organization. The alert (its `kind`) is still on the organization's event stream and webhooks. Tell its contact by hand and ask them to name a billing manager in the kit.

## A billing alert email keeps failing

`limits.email_alert` retries for about 10 hours, then goes to the dead letters (`GET /v1/ops/jobs?status=failed`). It fails while the kit's people lookup can't answer or the email vendor refuses. Fix the cause, then `POST /v1/ops/jobs/{id}/retry`. Alerts not yet emailed stay in `billing.alerts` with `emailed_at` null, and `limits.email_alerts` sends them again every minute.

## An organization says calls go to its safety net, or texts and AI replies stopped

Its credits are used up or held, or it is suspended. Read its account with `GET /v1/ops/billing/accounts/{org}`: `credits.available` is what new use may take, `credits.held` what running calls hold. With `DR-Act-As`, `GET /v1/billing/credits` lists each lot and `GET /v1/billing/ledger` what used them. A refused call has the outcome `out_of_minutes` or `suspended`, a refused text or email the error `allowance` or `allowance_used`, and a refused chat reply is an instant answer. On a managed account, raise the credits with PUT; any account can be given some ("Give credits" below). An own voice key costs credits too, though fewer.

## Credits stay held

A hold lapses 15 minutes after it was last renewed, so a process that died gives its credits back by itself. If the holds of a call that is over keep being renewed, a runner still follows it (runbook of `modules/calls/runner`).

## An organization stays without credits after its month ended

The month moves on only when `BillingLimits.rollCycle` runs for it: `limits.roll_cycles` sends `limits.roll_cycle` every 5 minutes for each organization whose month has ended. If one is stuck, look for a failed `limits.roll_cycle` in `GET /v1/ops/jobs?status=failed` and retry it. The ended month's unused credits still work for 24 hours.

## Locks

Every write takes the organization's account row lock in the caller's transaction. A slow caller transaction holds the organization's other writes (other calls' clocks, reservations, counts) until it commits: look for long transactions in `pg_stat_activity` holding `billing.accounts` row locks.

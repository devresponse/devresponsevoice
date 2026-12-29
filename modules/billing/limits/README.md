# modules/billing/limits

`@devresponse/voice-billing-limits` (W1-LIM, design 14.3 "Call limit", 14.4 "What counts", 14.5, 14.7): managed plans and limits. It implements the contracts' `BillingLimits` on the Voice database and passes `billingLimitsContract` on Bun and Node 24 against Postgres 18.

| Path | What |
| --- | --- |
| `src/service.ts` | `BillingLimitsService`: the account state's effect (14.5 table), the counters, call setup's check, the dialer's 5-minute reservations, the running clock, countCall, checkUse, rollCycle, countTextSegments, and a managed account's terms |
| `src/plans.ts` | `FREE_PLAN` (14.3's draft Free plan, until W4-CAT's catalog), the cycle arithmetic (BL-6) |
| `src/wrap-up.ts` | `wrapUpFor`: what the runner does with a clock reading (14.5 "During a call") |
| `src/alerts.ts` | The billing managers' emails about allowances and the cap |
| `src/routes.ts` | `PUT` and `DELETE /v1/ops/billing/accounts/{org}/managed` |
| `src/jobs.ts` | `limits.email_alerts` (every minute) and `limits.email_alert`; `limits.roll_cycles` (every 5 minutes) and `limits.roll_cycle` |
| `src/factories.ts` | `createBillingLimits`, the `limits` service |
| `src/tables.ts` | The types of the billing module's limits tables, and `scoped`: every query runs in it, as the billing module |
| `db/migrations/20261229000800_billing_baseline.sql` | `billing.accounts`, `billing.periods`, `billing.live_calls`, `billing.counted_calls`, `billing.text_counts` and `billing.alerts` (QUESTIONS.md Q1) |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## Wiring (apps/server)

```ts
import { createBillingLimits } from '@devresponse/voice-billing-limits';

const limits = createBillingLimits({ events, now }); // events: W1-EVT's createOrgEventSink()
services.domains.limits = limits;                    // edge and runner
```

One per process: it holds no state. Call setup (W1-SETUP), the runner (W1-RUN), the tools (`CallCommands.transferCall`, `CallerVerification`), the carrier's text-status handler, the dialer (W2-DIAL) and W1-API read it as `domain(services, 'limits')`. Each passes its own organization transaction. The jobs need `people` (W1-API's PeopleDirectory) and `failover` (W1-FAIL), through which they send on the `email` dependency (7.3).

## How it works

- **Accounts.** An organization the operator has just enabled has no account: the first method that reads it opens one, `free`, its first cycle starting then (contracts Q253). The operator puts it on a managed plan with `PUT /v1/ops/billing/accounts/{org}/managed` and ends it with `DELETE`; W1-API's `PATCH /v1/ops/orgs/{id}` changes a managed account's terms through `changeManagedTerms`. Paid plans arrive with W4's provider webhooks.
- **The lock.** Every method that writes (reserveOutbound, clock, countCall, countTextSegments, rollCycle, changeManagedTerms) first locks the organization's account row (`SELECT … FOR UPDATE`) in the caller's transaction, so reservations made at the same time are decided one after the other (contracts Q117, Q127). Callers should keep those transactions short: the lock is held until they commit.
- **Tables.** Every query runs inside `inModule(tx, 'billing')` (`scoped`), on schema-qualified `billing.*` tables; the organization's time zone and suspension are read from `core.orgs`, which every module may read. `billing.usage` (one row per call and kind, written by the call runner) is not read here.
- **Counters** (`billing.periods`) move only in countCall and countTextSegments, by 14.4 (text segments in `sms_segments` and `own_key_sms_segments`): calls under 10 s, rejected calls and unanswered outbound calls are free; own-key seconds go to their own meter (BL-7); inbound and outbound share the allowance, outbound drawing at most 50% of it measured by every payer's outbound seconds; the rest is overage. Calls in progress (`billing.live_calls`) hold their reservation or their latest reading, whichever is larger, until counted.
- **Text segments.** Each text's last count is kept in `billing.text_counts`, by carrier message ID: a later status that corrects the count moves the counters by the difference. `billing.usage` can't hold it: it is append-only and has no row to correct.
- **Terms changed.** PUT and DELETE on the managed route and changeManagedTerms publish `billing.limits.changed.v1` (`change`: `managed_put`, `managed_terms` or `managed_ended`) with the terms that apply after the change: state, whose limits, outbound, overage, call limit and allowances. Its aggregate version is the account's `updated_at` in microseconds. A change that changes nothing, and the account opened as `free`, publish none.
- **Cycles.** Nothing but `rollCycle` moves an organization to its next cycle (contracts Q236). `limits.roll_cycles` calls it every 5 minutes for every organization whose cycle has ended (review defect 38; QUESTIONS.md Q13).
- **Alerts.** At 80% and 100% of each allowance (voice, text segments, transfers), and when the overage reaches the spending cap, the count emits `billing.allowance_80`, `billing.allowance_exhausted` or `billing.cap_reached` in its own transaction, at most once per cycle, and writes the alert to `billing.alerts`. With each, it publishes the internal event `billing.alert.raised.v1` to `billing.outbox`, carrying the alert's kind (`voice_80`, `text_segments_100`, `cap_reached` and so on), its allowance (null for the cap) and the event's data. `limits.email_alerts` sends each to the billing managers from a job (`limits.email_alert`), retried while the people lookup or the email vendor can't answer; with nobody to tell, the operator is alerted.
- **Wrap-up.** `wrapUpFor(reading, now)` tells the runner to warn and end the call within 60 s once the clock reads 0 (14.5).

## Section 16 "Billing rating"

`test/rating.test.ts` covers the rows that apply to counters, each table-driven: the 10-second floor, rounding per cycle, the shared allowance and the 50% outbound share, own-key seconds, a key failing mid-cycle, a plan change mid-cycle (managed terms) and cap reached. Left to Wave 4's ledger: credits (`POST /v1/ops/billing/accounts/{org}/credits` is W4-BAPI's, and the counters have no credit field), rated ledger lines and their prices (W4-RATE), and a paid plan changing mid-cycle through the provider's webhooks (W4-BAPI).

## Tests

`bun test modules/billing/limits` and `node toolchain/testing/src/run-node.ts modules/billing/limits`, with `DATABASE_URL` set (packages/db README, "Testing").

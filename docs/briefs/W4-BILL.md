# W4-BILL: Billing

The build plan for the approved [billing design](../design/billing-design.md): tiers, AI credits and payments. Built one feature at a time by the integrator, each a pull request of its own that merges once its checks pass (Yuri, December 30, 2026).

**Goal.** A newly verified AlloPages business gets an account with no operator, tries Pro, picks a tier on a checkout page, and uses one balance of AI credits for calls, texts and chats.

**Where things live.**

| Folder | Holds |
| --- | --- |
| `packages/contracts/src/domains/billing-catalog.ts` | The catalog's schema, the features and the credit events |
| `packages/contracts/src/domains/billing-limits.ts` | `BillingLimits`: what an organization may still use, holds, and what each use costs. The fake and the suite |
| `packages/contracts/src/domains/entitlements.ts` | `Entitlements`: what an organization's tier allows now |
| `packages/contracts/src/vendors/billing-provider.ts` | `BillingProvider`: Stripe and Authorize.net, with what each can't do by itself |
| `modules/billing/service` | `catalog.json`, the credit ledger, the limits, entitlements, trials, promo codes, orders, payment messages, the routes and jobs. `modules/billing/limits` moved here: the limits decide under the ledger's own lock |
| `packages/adapters/billing-stripe`, `billing-authorizenet` | One provider each |

## Steps

Each step ends merged and working on its own. Steps 1 to 7 need no payment account.

| Step | Builds | Done when |
| --- | --- | --- |
| 1. Credits | Catalog and rates in the database, lots, holds, entries, the account lock | 100 uses at once never overspend; a retried grant or use changes nothing; every balance equals the sum of its entries |
| 2. Metering | Calls, transfers, texts in and out, AI chat replies and emails each write one `billing.usage` row and its charge; the separate allowances go | A test month of calls, texts and chats adds up in one place |
| 3. Reading | `/v1/billing/plans`, `account`, `credits`, `entitlements`, `cycles`, `ledger`; operator accounts and gifts | The API, the screens and Claude show the same balance |
| 4. Tiers | `plan_required` in the API and the call engine, limits on agents, storage and numbers | Each feature is allowed or refused for each tier |
| 5. The kit | Plan roles, `PUT /api/v1/organizations/{id}/plan`, the four starting roles; Voice sends the role | A tier change reaches a token within 15 minutes |
| 6. Verified business to account | `PUT /v1/orgs/{id}/enrolment`, the claim hold, the trial | A verified test business reaches a trial with no operator |
| 7. Screens | Plan and billing, credit history, locked features, operator pages | Built on the API alone |
| 8. Payments | Orders, checkout, subscriptions, upgrades, refunds, disputes; Stripe | Repeated, late and out-of-order messages change nothing |
| 9. Packs, codes, top-up | Packs, promo campaigns, automatic top-up | The last use of a code can't be taken twice; the monthly limit holds |
| 10. Second provider | Authorize.net, our own renewals, a switch | The same suite passes; a test subscriber moves across |
| 11. Nightly check | Balances, usage, payments, catalog, plan roles; margins | A planted mismatch is found and pages an operator |

## Constraints

- Credits are `bigint` thousandths (`milli`); money is whole cents with a currency. Never floating point in the ledger.
- Anything that changes a balance locks `billing.accounts` first, then reads.
- A charge is `ceil(quantity × rate)`, for the whole use, never per reading.
- `/v1` changes only add: `bun run openapi:check` passes on every step.
- Migrations only add to a database that already holds data (the local site and the prototype).

## Review focus

| Input or failure | Expected |
| --- | --- |
| Two calls, a text and a chat reply at the same moment on the last credits | Together they never spend more than is left |
| A runner dies in a call | Its hold lapses and the credits come back; the takeover still charges the call once |
| A provider message arrives twice, late, or before the one it follows | One subscription, one grant |
| A month rolls over while a call runs, or a day late | The call is charged once; one month's credits, not several |
| An organization that existed before this build | Works on Free, or on the managed terms it had, with no step by hand |

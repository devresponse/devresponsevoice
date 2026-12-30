# modules/billing/service

`@devresponse/voice-billing-service` (W4-BILL, with W1-LIM's limits): everything billing does, by the approved [billing design](../../../docs/design/billing-design.md), built step by step as [W4-BILL](../../../docs/briefs/W4-BILL.md) lists. It implements the contracts' `BillingLimits` on the Voice database and passes `billingLimitsContract` on Bun and Node 24 against Postgres 18.

| Path | What |
| --- | --- |
| `catalog.json` | Tiers, prices, packs and what each event costs in credits. Reviewed like code: a changed price or term is a new version |
| `src/catalog/catalog.ts` | The catalog in memory, and `planTerms` for a version a newer release sold |
| `src/catalog/apply.ts` | Copies the catalog into the database; refuses to change a version already written |
| `src/catalog/providers.ts` | The same at each payment provider whose keys are set, and whether the providers answer |
| `src/credits/ledger.ts` | Lots, entries and holds: grant, hold, use, give back, close |
| `src/service.ts` | `BillingLimitsService`: what an account may do, the balance and the month, holds for calls, texts and replies, the charge once each is final, the monthly credits, and a managed account's terms |
| `src/account.ts` | An account and its month as read from the database, and the terms they come to |
| `src/months.ts` | The arithmetic of months (BL-6) |
| `src/alerts.ts` | The billing managers' emails at 80% and 100% of the month's credits |
| `src/enrolments.ts`, `src/trials.ts` | Another product's businesses, and the free trial |
| `src/product-holds.ts` | Credits such a product takes for its own AI work |
| `src/notices.ts` | The emails about a trial or a payment, one per occasion |
| `src/payments/deps.ts` | Which payment provider a piece of work uses, and the page a person comes back to |
| `src/payments/items.ts` | What is sold, as the provider's lines: tiers, extra numbers and packs |
| `src/payments/customers.ts` | The organization as the provider's customer, and the provider's page for its card |
| `src/payments/orders.ts` | The checkout: who may buy what, and one open page per organization |
| `src/payments/settle.ts` | What a provider's record changes here: a paid order, a renewal, a refused card |
| `src/payments/subscriptions.ts` | The paid month, what renews, the end of a subscription, and what time alone does to it |
| `src/payments/changes.ts` | Another tier or period, and canceling |
| `src/payments/extra-numbers.ts` | Phone numbers bought beside the ones a tier includes |
| `src/payments/renewals.ts` | Our own renewals, at a provider that only charges cards: the next period, one try at a time, and when a refused card is tried again |
| `src/payments/moves.ts` | Leaving a payment provider: asking its subscribers for their card at the new one, and moving each plan over |
| `src/payments/tax.ts` | The sales tax we add ourselves, at a provider that adds none |
| `src/payments/top-ups.ts` | Automatic top-up: how an owner sets it, and charging the card for a pack |
| `src/payments/invoices.ts` | Our copy of each charge, and the organization's list of them |
| `src/payments/paid-credits.ts` | Which credits a payment brought, and freezing them |
| `src/payments/refunds.ts` | Money that goes back: how much, once, and what it takes with it |
| `src/payments/disputes.ts` | A payment its cardholder disputes at the bank |
| `src/payments/operator.ts` | Every organization's orders and invoices for an operator, an order in review, and ending a plan |
| `src/payments/messages.ts` | The provider's signed messages, and the job that asks when none came |
| `src/promos/terms.ts` | What a code gives: which prices a discount goes with, and what it takes off |
| `src/promos/codes.ts` | Finding a code, counting the tries, and holding and using it under the campaign's lock |
| `src/promos/redeem.ts` | A code that stands by itself: bonus credits, a longer trial, a tier at no charge |
| `src/promos/campaigns.ts` | The operator's campaigns, their codes, and who used them |
| `src/checks/run.ts` | The nightly check: its five comparisons, what is written down, and when an operator is paged |
| `src/checks/balances.ts`, `usage.ts`, `payments.ts`, `copies.ts` | Credits against their entries; calls, texts and replies against what was charged; payments against the provider's; prices and tiers against the copies others keep |
| `src/checks/findings.ts` | What was found, until it is right again or an operator accepts it |
| `src/routes.ts` | `/v1/billing/…`: plans, account, credits, entitlements, months, history, the checkout, promo codes, changes and invoices; `/v1/ops/billing/…`: the catalog and the providers, accounts, managed plans, trials, gifts, promo campaigns, orders, invoices and refunds, and the nightly check; `/hooks/billing/{provider}` |
| `src/views.ts` | How the routes show an account, its credits and its months: thousandths leave as numbers of credits |
| `src/history.ts` | The credits' history (uses, and credits that came or went) and the months, page by page |
| `src/accounts.ts` | Every account, for the operator's list, in a few queries whatever the page's size |
| `src/margins.ts` | What each organization brings and costs in a month, for operators |
| `src/gifts.ts` | Credits an operator gives, and the second operator a large gift waits for |
| `src/plan-roles.ts` | Which tier AUTH is told each organization is on, when, and what it answered |
| `src/jobs.ts` | `billing.apply_catalog` (every 5 minutes); `limits.email_alerts` (every minute) and `limits.email_alert`; `limits.roll_cycles` (every 5 minutes) and `limits.roll_cycle`; `billing.send_plans` (every minute) and `billing.send_plan`; `billing.trials` (hourly) and `billing.trial`; `billing.promo_attempts` (hourly, and it deletes old holds on credits); `billing.payments` (every minute) and `billing.payment`; `billing.plans_due` (every 10 minutes) and `billing.plan_due`; `billing.top_ups` (every minute) and `billing.top_up`; `billing.payments_stuck` (hourly); `billing.nightly_check` (nightly); `billing.email_notices` (every minute) and `billing.email_notice` |
| `src/factories.ts` | `createBillingLimits`, the `limits` service |
| `src/tables.ts` | The types of the billing module's limits tables, and `scoped`: every query runs in it, as the billing module |
| `db/migrations/20261229000800_billing_baseline.sql` | `billing.accounts`, `billing.periods`, `billing.live_calls`, `billing.counted_calls`, `billing.text_counts` and `billing.alerts` (QUESTIONS.md Q1) |
| `db/migrations/20261230120000_billing_credits.sql` | The catalog's tables, `billing.credit_lots`, `billing.credit_entries` and `billing.credit_holds` |
| `db/migrations/20261230130000_billing_metering.sql` | The tier an account is on, the month's counters in credits, and what each use cost |
| `db/migrations/20261230140000_billing_gifts.sql` | `billing.credit_gifts` |
| `db/migrations/20261230150000_billing_plan_pushes.sql` | `billing.plan_pushes`: the last tier sent to AUTH for each organization |
| `db/migrations/20261230160000_billing_enrolments.sql` | `billing.enrolments`, `billing.trials` and `billing.notices` |
| `db/migrations/20261230180000_billing_payments.sql` | `billing.provider_customers`, `billing.subscriptions`, `billing.orders`, `billing.invoices` and `billing.provider_messages` |
| `db/migrations/20261230190000_billing_refunds.sql` | `billing.refunds` and `billing.disputes`, what an operator did about an order, and when a business left its organization |
| `db/migrations/20261230200000_billing_promos.sql` | `billing.promo_campaigns`, `billing.promo_codes`, `billing.promo_redemptions` and `billing.promo_attempts` |
| `db/migrations/20261230210000_billing_top_ups.sql` | `billing.auto_top_ups` |
| `db/migrations/20261230220000_billing_own_renewals.sql` | Renewals as orders of ours, and where the customer pays sales tax |
| `db/migrations/20261230230000_billing_moves.sql` | `billing.provider_exits`, and what a plan leaves behind at the provider it left |
| `db/migrations/20261231000000_billing_extra_numbers.sql` | How many phone numbers were bought beside the tier, and at what price |
| `db/migrations/20261231020000_billing_checks.sql` | `billing.checks` and `billing.findings` |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## Wiring (apps/server)

```ts
import { createBillingLimits } from '@devresponse/voice-billing-service';

const limits = createBillingLimits({ events, now }); // events: W1-EVT's createOrgEventSink()
services.domains.limits = limits;                    // edge and runner
```

One per process: it holds no state. Call setup, the runner, the tools, the sms, chat and email modules, the dialer (W2-DIAL) and the organization API read it as `domain(services, 'limits')`. Each passes its own organization transaction. The jobs need `people` (the PeopleDirectory), `failover`, through which they send on the `email` dependency (7.3), and `planRoles`, the organization API's client for AUTH.

## Credits

- **Amounts** are whole thousandths of a credit, never fractions. A use costs `ceil(quantity × rate)` once, for the whole use.
- **Lots and entries.** A grant is a lot with its own end. Every change to a lot is an entry, and a lot's `remaining` is the sum of its entries; the application can't edit or delete an entry. The lot that ends first is used first; one that never ends, last.
- **The lock.** Every function of `ledger.ts` that changes a balance needs `lockAccount` first, in the same transaction.
- **Never below zero.** A use takes what is left when that is less, and answers what it couldn't take (`absorbed`).
- **Holds** set credits aside while a call, text or reply runs, and lapse by themselves if the process died.
- **Keys.** A grant's `source_key` and an entry's `entry_key` make a repeated message or a retried job change nothing.
- **The catalog** is read from memory. The database's copy is the permanent record: only `on_sale` can change on a written version, which the database's own grants enforce.

## How metering works

- **Accounts.** An organization the operator has just enabled has no account: the first method that reads it opens one, `free`, its first month starting then (contracts Q253), and gives the month's credits. The operator puts it on a managed plan with `PUT /v1/ops/billing/accounts/{org}/managed` and ends it with `DELETE`; `PATCH /v1/ops/orgs/{id}` changes a managed account's terms.
- **The lock.** Every method that writes first locks the organization's account row (`SELECT … FOR UPDATE`) in the caller's transaction, so two calls or texts never hold the same credits. Keep those transactions short: the lock is held until they commit.
- **Before, during, after.** Everything that costs credits is held first and charged once it is final:

| Use | Held | Charged | Given back |
| --- | --- | --- | --- |
| Call | `clock` at 0 seconds when it is answered, then ahead of each reading; `reserveOutbound` before dialling | `countCall`, by the second | `countCall` with `rejected`, or 15 minutes after the last reading |
| Text sent | `holdUse`, by its estimated segments | `countUse`, again when the carrier settles the segments | `releaseUse`, or `countUse` with 0 when the carrier says it failed |
| Text received | not held | `countUse` | |
| AI reply (chat, email) | `holdUse` before the model or the mail provider is asked | `countUse`, with the reply | `releaseUse` |
| Staff email, instant chat answer | nothing: free | recorded, at no price | |

- **`billing.usage`** has one row for each use and kind, with what it cost, the price list's version and why a free one was free. It is append-only: a correction is another row with the next `revision`, and the sum of a source's rows is what it used.
- **Past the last credit.** A call that ends a little after the credits did is charged what was left; the rest is `absorbed_milli`, which the operator can see.
- **Own keys.** A call on the organization's own voice key costs less, and a text or reply on its own account nothing. Neither is refused for want of credits it doesn't need.
- **Outbound's half.** Outbound calls may use at most half of the month's credits (11.2 step 6), measured in credits and shown to the dialer in seconds.
- **Months.** Only `rollCycle` moves an organization to its next month (contracts Q236); `limits.roll_cycles` calls it every 5 minutes for each organization whose month has ended. A month's credits outlive it by up to 24 hours, until the next month's take their place, so nobody is refused while the job or a payment is on its way.
- **Terms changed.** PUT and DELETE on the managed route and changeManagedTerms publish `billing.limits.changed.v1` with the terms that apply after the change. A change that changes nothing publishes none.
- **Alerts.** At 80% and 100% of the month's credits the charge emits `billing.allowance_80` or `billing.allowance_exhausted` (allowance `credits`) in its own transaction, at most once a month, and writes the alert to `billing.alerts` with the internal event `billing.alert.raised.v1`. `limits.email_alerts` sends each to the billing managers from a job (`limits.email_alert`), retried while the people lookup or the mail provider can't answer; with nobody to tell, the operator is alerted.

## Tiers

What a tier has is in `catalog.json`: features (yes or no) and limits (how many). The rest of Voice asks through the contracts' `Entitlements`, which this service implements on the same account as the credits, so a change of tier applies to the next request.

| Asked with | By | Refused as |
| --- | --- | --- |
| `requireFeature` | Routes that name a `planFeature` (the API kit's plan-gate.ts), and replies by text or email in the inbox | `plan_required` (403) with `feature` and the lowest tier that has it |
| `requireRoom` | Adding an agent, a phone number or a document | `plan_required` (403) with `limit` and the lowest tier with room |
| `hasFeature` | The organization's own model keys, webhook deliveries | Nothing: the operator's keys are used, no delivery is made |
| `limitOf` | Which agents work: call setup, the chat, the `paused` field | Nothing: the organization's first agent answers |
| `holdUse` | Texts and emails about to be sent | `plan_required`, the message's error |

- **What stays open.** Reading, deleting, blocking and stopping work on every tier. What an organization has beyond its tier stays: the newest agents pause, documents stay searchable, its own carrier account keeps carrying its numbers.
- **A managed account** has every feature and no limit but its phone numbers, which the operator sets. DevResponse's own organization, and any organization of ours that sends codes or runs a product, must be on one (runbook.md, QUESTIONS.md Q22).
- **AUTH** (the kit) keeps the tier as a role of the organization, and leaves out of everybody's tokens what it lacks (contracts Q284). `billing.send_plans` looks every minute for an account, a catalog or an end that changed, and `billing.send_plan` sends that organization's tier: again after 5 minutes when AUTH didn't take it, and once a day in any case. On a server without `KIT_PLANS_CLIENT_ID` nothing is sent.

## Enrolment and the free trial

- **Enrolment** (`EnrolmentService`, the `enrolments` service). Another product's server says that an organization stands for a business it verified and when the claim is final (contracts Q285). The account opens on Free. Until the claim is final the trial and buying wait; `held_until` on the account says until when.
- **The trial** (`trials.ts`). `POST /v1/billing/trial` gives the tier, credits and days of `catalog.json`'s `trial`, once per business: `billing.trials` has a unique row for each product and business, whichever organization holds it, and outlives the organization's purge. An organization nobody enrolled has one of its own. The credits are a lot that ends with the trial, beside Free's month.
- **An operator's trial** (`POST /v1/ops/billing/accounts/{org}/trial`) is one more, with a reason.
- **The end.** `billing.trials` runs every hour: a reminder three days before the end and one on the last day (the event `billing.trial_ending` and a `billing.notices` row that `billing.email_notices` emails), then the account goes to Free. Free's terms apply from the trial's last second, whether or not the job has come by.

## Payments

A payment provider is one more vendor behind an interface (contracts Q286, `BillingProvider`): the `payments` binding names the one of new purchases (`modules/ops/failover`, switched by hand), and everything sold earlier stays with the provider that holds it. Voice decides what is sold, for how much, and what a payment gives. The provider takes the card, charges it and sends the receipt; no card data comes here.

| Step | What happens |
| --- | --- |
| `POST /v1/billing/checkout` | An order is written, and the provider's page is opened for it. Asked again for the same thing, it answers the same page |
| The person pays | Nothing changes until the provider says so. The page they come back to reads `GET /v1/billing/orders/{id}` |
| `POST /hooks/billing/{provider}` | The signed message is stored once and answered at once |
| `billing.payment` | Reads the record at the provider and settles it, under the lock on the account: credits, tier, invoice and event in one transaction |
| `billing.payments` | Each minute, sends what is still to be looked at: a message whose job was lost, an order nobody told us about, a renewal that is due, terms the provider doesn't have |

- **Never twice.** An order names its sale at the provider, and every change is keyed by the charge, so a repeated request, message or job changes nothing. An older message can't bring back an old state: the job reads the record as it is now.
- **Never held.** The provider is asked outside every transaction. A provider that doesn't answer delays a purchase and never a call.
- **The month.** A tier starts with its first payment, and the credits go up by the difference to what Free gave. Later months start with the renewal; a yearly plan gives its credits each month.
- **Another tier.** A higher one starts at once: the card on file pays the full difference in price, and the difference in credits comes with it. A lower one, or the other period, starts with the renewal and can be undone until then. `GET /v1/billing/change-plan?price=…` says what a change would do and cost.
- **A renewal that fails.** The tier stays for 7 days, with outbound paused, and emails go out at once and on days 3 and 6. Then the organization is on Free. Paying the invoice in the next 23 days brings the tier back; after 30 days the subscription ends.
- **Canceled.** The tier runs until the paid period ends. Packs stay.
- **A provider that only charges cards** (Authorize.net) renews nothing and adds no tax, so we do both. Everything else in this section is the same at either.
  - *Renewals.* The subscription has no `provider_subscription_id`. When its period ends, `billing.payment` writes an order of the kind `renewal` and charges the card on file. Only one try is open at a time, and an answer that was lost is looked for before anything else is charged. A refused card is tried again 1, 3, 5, 7, 14 and 21 days after the first time, and soon after somebody opened the page for the card.
  - *Sales tax.* `BILLING_TAX_RATES` has a rate for each province. The checkout then needs `region`, which the account keeps (`tax_region`), and every charge has that region's tax.
  - *Pages with fields.* The answer of the checkout and of the page for the card can have `fields`: the browser posts them to `url` as a form. Such a page works for minutes only, so each request makes a new one for the same order.
- **Automatic top-up** (`PUT /v1/billing/auto-top-up`). Off until somebody who may buy for the organization says which pack, below how many credits, and the most a month. `billing.top_ups` looks each minute, so a balance may go a little below the number before the card is charged. One charge at a time; a refused one is given up at once and tried again 6 hours later, and after three in a row it is off, with an email. It rests while the plan is canceled or late, a payment is disputed or the organization is suspended, and ends with the plan it was switched on with (QUESTIONS.md Q27).
- **What an operator hears.** A payment that doesn't fit its order gives nothing and waits in `review` (runbook.md).
- **Refunds.** A refund is a row before the provider hears of it, and names itself there, so it is paid once however often it is asked. A pack's credits freeze when its refund starts and go when it is paid. One made at the provider by hand is copied when its message comes.
- **Disputes.** While the bank decides, the unused credits of the payment are frozen, and so are those of each month a disputed yearly payment covers. Won, they are free again. Lost, they go, and the plan ends if the payment was for its current period.
- **Leaving a provider.** New purchases go to the provider that is switched on. Subscribers stay where they are, until an operator says that we leave that provider (`POST /v1/ops/billing/provider/leave`).
  - *Asking.* An email 7 and 2 days before each renewal, and `new_card_by` on the account. "Change the card" (`POST /v1/billing/portal`) then opens the new provider's page, which takes a card and no money (an order of the kind `move`).
  - *Moving.* The plan keeps its price, period, credits, discount and what waits for the renewal. From then on we renew it ourselves at the new provider, whatever that one could do. What the plan was at the old provider stays as an ended row (`end_reason = 'moved'`), which is ended there too, by the job when it doesn't answer at once.
  - *Not moving.* The old provider goes on renewing. Once it is a day late with a renewal, the payment counts as late: 7 days of the tier, then Free, and all of it comes back when the card is entered.
- **Ended from outside.** `billing.plans_due` pauses the renewals of a suspended organization and resumes them, and ends the plan of one that was deleted, or whose business lost its claim (`DELETE /v1/orgs/{id}/enrolment`), which gets the unused time back.

## Promo codes

A campaign says what its codes give and to whom. A code is what a person types. A redemption is one organization's use of one, with a copy of the terms it was promised, so a change to the campaign takes nothing from who has it.

| Kind | Gives | Used with |
| --- | --- | --- |
| `discount` | A part or an amount off each payment of a tier, for so many monthly payments or for all | `promo_code` of the checkout |
| `credits` | Bonus credits with an end of their own | `POST /v1/billing/promo-codes/redeem` |
| `trial` | The business's one free trial, with more days | The same |
| `plan` | A tier at no charge for some months | The same |

- **The last use once.** A code is held under the lock on its campaign before a page is opened. The hold counts as a use while its order is open, and stops counting by itself when the order closes or runs out. Nothing has to give it back.
- **The amount is ours.** The order's amount has the discount off already, the provider gets the discount to charge the same, and a payment of another amount is caught like any other. After each renewal Voice says again what is left of the discount, so a provider that counts months its own way never ends it early or late.
- **A tier at no charge** is an account in the state `canceled` with `free_until`. It gives each month's credits, and emails go out three days before the end and on the last day. Subscribing meanwhile starts the paid month at once.
- **Guessing.** 10 tries an hour for an organization and 20 for one person, right ones included. A code that doesn't exist, ended, is used up or belongs to another organization answers the same.
- **Codes are secrets of a kind.** They are only in the database: never in this repository, a log line or an event.

## The nightly check

`billing.nightly_check` runs at 10:30 UTC, and when an operator asks (`POST /v1/ops/billing/checks`). It repairs nothing.

| Check | Compares | Over |
| --- | --- | --- |
| `balances` | Each lot with its entries, each use with what its entries took, each month's counter with its uses | Every lot; uses and months of 3 days |
| `usage` | Each finished call, text and AI reply with the row that charged it, or that says why it was free | 3 days, but not before the server had the catalog |
| `payments` | Each payment at every provider whose keys are set with our invoices, both ways, and each paid order with its invoice | 32 days: a late renewal is paid up to 30 days after it was asked for |
| `catalog` | The file, the database and the provider's prices | Everything on sale |
| `plan_roles` | The tier with what AUTH last took | Every organization |

- **What happened in the last hour** isn't looked at: its news may still be on its way.
- **A finding** is one row however many nights it is found. It is over when a later check finds the same thing right. An operator can accept one that is explained; with other amounts it opens again.
- **While one is open** an error is logged each night with `alert: 'billing'`, which pages an operator. While one about balances or payments is open, no card is charged by automatic top-up. Everything a person buys goes on.
- **A provider that doesn't answer** fails the job, which tries again twice. The other checks are written down all the same.

## The API

- **One source.** The Voice UI, the connector for Claude and AlloPages read the same calls, so they show the same numbers. `/v1/billing/entitlements` needs only a valid token; the rest needs `voice.billing.read` or `voice.billing.manage`. An operator reads all of them with `DR-Act-As`.
- **The history** (`/v1/billing/ledger`) has one line for each `billing.usage` row, free ones and corrections included, and one for each credit entry of no use. A use that took from two lots is one line. Its cursor holds the row's time to the microsecond.
- **The operator's list** only reads: an account whose next month hasn't been opened yet shows the last one until the organization or the job opens it.
- **Another product's work.** AlloPages holds credits in the account of a business it enrolled, then settles what its AI work cost or releases them (`POST /v1/billing/holds`; the routes are in modules/core/org-api). It shows in the credit history as `product_work`, with what it was for (QUESTIONS.md Q33).
- **Margins** (`GET /v1/ops/billing/margins`) are worked out when asked for, from the invoices, the uses, the phone numbers and `BILLING_UNIT_COSTS`. A payment for a period counts a day at a time, so a year paid at once doesn't make one month look good (QUESTIONS.md Q32).
- **Gifts.** One operator gives an organization up to 5,000 credits in 30 days alone, however many gifts that is. A gift past it is `waiting` until another operator approves it, and gives nothing before (QUESTIONS.md Q21).

## Tests

`bun test modules/billing/service` and `node toolchain/testing/src/run-node.ts modules/billing/service`, with `DATABASE_URL` set (packages/db README, "Testing").

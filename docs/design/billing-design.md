# Billing design: tiers, AI credits and payments

Approved by Yuri on December 30, 2026, with every recommendation accepted. It replaces section 14 of [the Voice design](devresponse-voice-design.md) wherever the two differ. The full document, with the research, the cost figures and the provider comparison behind these rules, is Yuri's "Billing design for Voice, AUTH and AlloPages"; this file holds what the code must do.

## 1. The shape of it

- **One subscription per organization.** Each tier includes a monthly amount of AI credits and unlocks a set of features. Calls, texts, chats and emails draw on the same credits.
- **Voice owns billing for all three products.** The `billing` schema and `/v1/billing` serve Voice, AUTH (the kit) and AlloPages. The kit gets the tier as a plan role; AlloPages reads the plan. Neither handles money.
- **Our ledger is the record.** Credits, trials, promo codes and prices live in our database. The payment provider charges a fixed amount and tells us what happened.
- **A tier is a ceiling.** A person may use a feature only when their own role and the organization's plan both allow it.

## 2. Tiers

| | Free | Starter | Pro | Enterprise |
| --- | --- | --- | --- | --- |
| Month, CAD | 0 | 37 | 87 | Agreed |
| Year, CAD | | 370 | 870 | Agreed |
| AI credits a month | 300 | 2,000 | 6,000 | Agreed |
| Phone numbers included | 0 | 1 | 1 | Agreed |
| Agents | 1 | 2 | 5 | Agreed |
| Knowledge storage | 5 MB | 25 MB | 50 MB | Agreed |
| AlloPages messages a month | 30 | 100 | 300 | Agreed |
| `texts`, `email`, `contacts`, `webhooks` | | Yes | Yes | Yes |
| `outbound` (callbacks and reminders) | | Yes | Yes | Yes |
| `campaigns` | | | Yes | Yes |
| `own_keys` (own carrier and model accounts) | | | Yes | Yes |

Website chat, the inbox, appointments and incoming calls are on every tier; on Free, calls arrive on a number the organization connects itself. An extra phone number costs CA$3 a month. Launch is in Canadian dollars only. A new tier is new rows in the catalog, never new code, and a sold version's terms never change (BL-5).

**Permission keys.** What a tier unlocks is `voice.plan.<feature>`, such as `voice.plan.campaigns`. They are separate from `voice.outbound.manage` and its like (what a person may do) and from `voice.feature.<id>` (unfinished screens).

**Where the tier is enforced.**

| Place | What it does | How fast |
| --- | --- | --- |
| Voice API and call engine | Refuses with `plan_required` and names the lowest tier that has the feature. This is the check that counts | At once |
| Voice UI, Claude's connector | Show the feature locked, from the same API answer | At once |
| Kit tokens | Leave out what the tier lacks | Up to 15 minutes |
| AlloPages | Reads the tier for posting limits | Next event, or 5 minutes |

Reading and deleting what an organization already has always works; the tier gates creating, changing and using. DevResponse's own organization and superusers are exempt.

**After a downgrade** nothing is deleted. Extra agents are paused, campaigns stop, knowledge above the limit stays searchable but can't grow, and extra phone numbers work for 30 more days, then are released after two warnings.

## 3. Credits

One credit is roughly one AI chat reply. Amounts are whole thousandths of a credit (`milli`), money is whole cents with a currency.

| Event | Credits | Final when |
| --- | --- | --- |
| Incoming call, per minute | 10 | The call ends |
| Outbound call, per minute | 12 | The call ends |
| Call on the organization's own keys, per minute | 1.5 | The call ends |
| Call transferred to a person | 2 | The transfer connects |
| Text sent, per segment | 2 | The carrier confirms it |
| Text received, per segment | 1 | On arrival |
| AI chat reply | 1 | The reply is sent |
| AI email reply | 2 | The email is sent |
| AI text reply | 1, plus the text | The text is sent |

**Recorded but free:** staff emails (fair-use limit), instant chat answers, calls under 10 seconds, blocked or spam calls, outbound calls nobody answers, summaries, document reading and indexing, and AlloPages verification codes. A voicemail left counts as a call.

**Lots.** Each grant is a lot with its own end; the lot that ends first is used first, and lots that never end are used last.

| Kind | From | Ends |
| --- | --- | --- |
| `trial` | The one-time trial | With the trial |
| `promo` | A promo code | On the date set |
| `gift` | An operator, with a reason; over 5,000 credits needs a second person | On the date set, or never |
| `plan` | Each month of the subscription, also on yearly plans | At the end of that month, no rollover |
| `pack` | A purchase | Never, while the account is open |

**Packs:** 500 credits for CA$12, 1,000 for CA$20, 2,500 for CA$45. **Automatic top-up** is off until an owner turns it on; the owner picks the pack, the balance that triggers it and the most to spend in a month. Three declined payments in a row turn it off, and the owner is emailed.

**During a call.** Voice holds 50 credits before answering, or what is left if less. The hold grows ahead of the time used. When nothing more can be held, the agent wraps up within 60 seconds. At the end the exact seconds are charged and the rest of the hold returns. If the call ran past zero, we absorb the difference: a balance never goes below zero. Texts and chat replies hold their price, then charge it once sent; a failure on our side returns the hold.

**At zero** a call goes to the safety net, chat stops AI replies and offers to leave a message, and texts are refused. Billing managers are emailed at 80% and 100% of the month's credits.

## 4. Trial, promo codes, gifts

**Trial:** Pro features and 500 credits for 14 days, no card, once per verified AlloPages business (not per person or organization), one phone number. Reminders three days before the end and on the last day. Then Free, with the number kept 14 more days. An operator can grant an extra trial with a reason.

**Promo campaigns** give one of: percent or amount off for some months; bonus credits; a longer trial; a tier at no charge for a while. Each sets its dates, the tiers and periods it applies to, whether only new subscribers qualify, total uses, and uses per organization (one by default). A code is shared, or works for one organization. One price discount per subscription; bonus credits can be combined with it.

- A checkout reserves the code for 24 hours, so a code with one use left can't be used twice.
- At most 10 attempts an hour per organization and 20 per person.
- A wrong, ended or used-up code gives the same answer.
- Yearly prices refuse discounts counted in months.
- Generated codes have enough random letters to resist guessing. Codes never go in this repository.

## 5. Accounts and lifecycle

| State | Credits | Features | Calls |
| --- | --- | --- | --- |
| `free` | Free's, monthly | Free | Until credits run out |
| `trial` | 500 once | Pro | Until credits run out |
| `active` | Plan and packs | The tier's | Until credits run out |
| `past_due` | What is left, no new monthly credits | The tier's | Incoming yes, outbound paused at once |
| `canceled` | Plan and packs | The tier's until the paid period ends | Yes, until then |
| `managed` | Set by the operator | Set by the operator | As agreed |

Suspension stands apart: credits are kept and nothing runs.

- **Opening.** AlloPages verifies a business and asks Voice to open its account (`PUT /v1/orgs/{id}/enrolment`), on Free. The trial, checkout, phone numbers and outbound open when the claim is final, seven days later for businesses verified by text, call or email.
- **Checkout.** An order records the price version, the code and who asked. The owner pays on the provider's page. The provider's signed message is stored once and checked against the order; in one transaction Voice starts the subscription, adds the credits and records the plan role to send. Coming back from the payment page changes nothing by itself, and a job asks the provider when the message is late.
- **Upgrade:** at once, for the full difference in price, with the full difference in credits. The renewal date stays. On a yearly plan the difference is charged for the months left, including the current one.
- **Downgrade and cancellation:** at the end of the paid period, and the owner can undo them until then. Monthly to yearly changes at the next renewal.
- **Renewal fails:** an email at once and on days 3 and 6, outbound pauses, and after 7 days the account moves to Free. If it pays later, the tier returns and the month's credits are added once.
- **Pack refund:** for 90 days, on unused credits. **Dispute:** unused credits from that payment are frozen. A new buyer can spend at most CA$100 on packs in the first 30 days.
- **Claim disputed:** the kit suspends the organization and renewals pause. **Claim lost:** the subscription ends and the unused part of the period is refunded. **Organization deleted:** the subscription ends at once, before the data is removed.

## 6. Payment providers

Stripe goes live first. Authorize.net is the second provider. Polar and Paddle are used only with their written approval, because their policies exclude phone services.

The provider does two things: charge a fixed amount, and tell us what happened. The interface (`BillingProvider`) has no metered usage; it has checkouts for tiers and packs, a charge to a saved card, refunds and disputes, and a list of what the provider can do (`capabilities`). Where a provider can't run renewals or calculate tax, our own job does it. Every adapter passes the same contract suite before it can be switched on, and a provider's name stays inside its adapter.

A switch is an operator's decision: new purchases go to the new provider at once, and current subscribers get a link to enter a card before their next renewal. Credits, tiers, trials and codes don't move, because they were never at the provider.

## 7. API

| Call | Does | Permission |
| --- | --- | --- |
| `GET /v1/billing/plans` | Tiers on sale, prices, features, packs | `voice.billing.read` |
| `GET /v1/billing/account` | Tier, state, credits left, next renewal | `voice.billing.read` |
| `GET /v1/billing/credits` | Lots with their end dates, and history down to each call | `voice.billing.read` |
| `GET /v1/billing/entitlements` | What the organization may use now | Any member |
| `POST /v1/billing/checkout` | Starts a tier or pack purchase, with an optional code | `voice.billing.manage` |
| `GET /v1/billing/orders/{id}` | Whether a purchase has finished | `voice.billing.manage` |
| `POST /v1/billing/change-plan`, `/cancel` | Changes or ends the tier | `voice.billing.manage` |
| `POST /v1/billing/promo-codes/check` | What a code gives | `voice.billing.manage` |
| `PUT /v1/billing/auto-top-up` | Automatic top-up and its monthly limit | `voice.billing.manage`, on the website only |
| `POST /v1/billing/portal`, `GET /v1/billing/invoices` | Cards and receipts | `voice.billing.manage`, `voice.billing.read` |
| `POST /v1/billing/holds`, `/holds/{id}/settle`, `/release` | A trusted product charges credits for its own AI work | A platform client |
| `PUT /v1/orgs/{id}/enrolment` | Opens an account for a verified business | AlloPages' platform client |

Operators get the catalog, accounts, gifts, promo campaigns, margins and provider status under `/v1/ops/billing`. Through Claude an owner can see the plan, credits and usage and ask for a payment link; Claude can't pay, change the tier or switch on automatic top-up.

**Limits:** 10 checkouts an hour per organization, 20 per person, 20 visits to the card page.

**Events:** `billing.plan.changed.v1`, `billing.credits.granted.v1`, `billing.credits.low.v1`, `billing.credits.exhausted.v1`, `billing.payment.failed.v1`, `billing.payment.succeeded.v1`, `billing.trial.ending.v1`, beside `billing.limits.changed.v1` and `billing.alert.raised.v1`.

## 8. Rules the database enforces

- A balance changes only under a lock on the organization's `billing.accounts` row, so two calls can't spend the same credit.
- Every grant and use has a unique key. A repeated payment message or a retried job changes nothing.
- Ledger, usage and payment rows can't be edited or deleted by the application. A correction is a new row. They are kept seven years; when an organization is deleted, names go and amounts stay.
- Sold plan versions, prices and rates can't be changed.
- Each organization sees only its own rows (forced row-level security).

## 9. Security

- Card numbers are typed only on the provider's page and never reach us.
- Payment messages carry a valid signature and are stored once. The amount, currency and organization must match our order; otherwise the payment waits for a person.
- Each service gets the smallest key it needs.
- Every change to a tier, price, gift or code is in the audit log with who made it.

## 10. Jobs and the nightly check

| Job | When | Does |
| --- | --- | --- |
| Apply payment messages | On arrival | Orders, subscriptions, credits |
| Start the next month | Every 5 minutes | Ends old plan credits, adds new ones |
| Send plan roles to the kit | On change, then every 5 minutes until accepted | Keeps the kit up to date |
| Trials and promo endings | Hourly | Emails, then the move to Free |
| Automatic top-up | When a balance falls below its limit | One charge at a time per organization |
| Renewals | Daily | Only for a provider that can't do it |
| Sweep | Every 5 minutes | Finds unfinished work, reports anything over an hour old |
| Nightly check | Daily | Balances equal the sum of their rows; every finished use has a usage row and a charge or a stated reason; every payment matches an order both ways; the catalog, the database and the provider agree; the kit's plan role matches the tier |

A mismatch alerts an operator. A mismatch of balances or payments also pauses automatic top-ups.

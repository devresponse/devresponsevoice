# Runbook: billing

## `billing.apply_catalog` fails: "The billing catalog changes the terms of versions already written"

A release changed a tier, price, pack or credit rate that the database already holds, and someone may have bought it. Nothing was changed, and the terms already written still apply in the database. Put the written terms back in `modules/billing/service/catalog.json`, add the change as a new version with `on_sale: true`, set the old one to `on_sale: false`, and release again. `billing.catalog_runs` lists what each run found.

## Compare the catalog with the payment provider's

`POST /v1/ops/billing/catalog/plan` says what applying the catalog would change in our tables and at each provider whose keys are set, `apply` does it, and `verify` fails when anything differs. A provider learns of an item when it is first sold, so a new item missing there is harmless. `differs` isn't: the provider holds the item at another amount and refuses to sell it. Somebody changed it on the provider's page: put it back there, or sell a new version. `GET /v1/ops/billing/provider` says which provider sells now and whether each answers.

## Put an organization on a managed plan, or end it

`PUT /v1/ops/billing/accounts/{org}/managed` with `{ "allowances": { "voice_minutes", "text_segments", "transfers", "phone_numbers", "ai_credits"? }, "call_limit_seconds"? }` (needs `voice.ops.manage` and `voice.billing.manage`). The month's credits are `ai_credits`, or what the minutes, texts and transfers cost when it is left out. The month and what it counted stay: the credits still unused change to match at once. A first PUT turns outbound on (`all`); turn it off with `PATCH /v1/ops/orgs/{id}` (`outbound_allowed: false`). A trial ends with it, though its credits stay until they would have ended. An organization with a paid subscription answers 409: end it first ("Pay money back" below). `DELETE` on the same path ends the plan: Free limits and outbound off at once, calls in progress untouched.

## Trust another product to enrol its businesses

AlloPages opens a verified business's account with `PUT /v1/orgs/{id}/enrolment` (contracts Q285). It needs three things, and answers 403 without any of them:

1. An OAuth client in AUTH, in AlloPages' own organization, that holds `voice.enrolments.manage`.
2. That organization's kit ID in `VOICE_PRODUCT_ORG_IDS` (separated by commas) on the edge.
3. Voice turned on for that organization, on a managed plan if it also sends codes.

`conflict` says that another product, or another business of the same one, has the organization, or that the business left it for good (`ended_at`): `billing.enrolments` shows which. When a claim is lost, the product calls `DELETE` on the same path: a paid plan ends within minutes and its unused time is paid back. From then on the organization can't buy, use a code or start a trial, and an operator can't give it one; its business has its trial in the organization it is in now. A managed plan is still possible.

## A product can't charge its own AI work

AlloPages holds credits with `POST /v1/billing/holds` before its own AI work and settles them after it. What each refusal means:

| Answer | Why |
| --- | --- |
| 403 | The same three things as for the enrolment above, or the organization is suspended |
| 404 | The product didn't enrol that organization, its business left it, or the hold is another product's |
| 409 on `/holds` | Fewer credits are left than it asked for. It says how many |
| 409 on `/settle` or `/release` | The hold ended the other way already |

A hold that nobody ended gives its credits back at `expires_at`, 15 minutes after it was made unless the product asked for longer.

## A business says it can't start its trial

`GET /v1/billing/account` with `DR-Act-As` says why in `trial.status`. `waiting`: its claim on AlloPages is final at `held_until`. `used`: the business had its one trial, perhaps in an organization that lost the claim (`billing.trials`, by `business_ref`). Give it one more with `POST /v1/ops/billing/accounts/{org}/trial` and `{ "reason", "days"?, "credits"? }`; that also waits for the claim, and doesn't use up the business's own.

`billing.trials` runs every hour: it sends the reminders and moves an ended trial to Free. An ended trial has Free's terms from its last second, whether or not the job has come by.

## A request answers `plan_required`, or a text or email fails with it

The organization's tier lacks the feature or the room, which the answer names (`feature` or `limit`) with the lowest tier that has it (`plan`). `GET /v1/billing/entitlements` with `DR-Act-As` shows what the tier has. The organization buys that tier, or the operator puts it on a managed plan. Nothing it had is deleted: agents beyond the limit are paused, not removed.

One of our own organizations can meet this too. An organization that sends one-time codes for a product (`POST /v1/code-messages`), or that has no subscription because it is ours, needs a managed plan: PUT it on one when the environment is set up.

## `plan not taken by AUTH`

`billing.send_plan` couldn't tell AUTH (the kit) which tier an organization is on, and tries again after 5 minutes, or after an hour for an organization AUTH doesn't have. Nobody is refused or allowed anything in Voice because of it: Voice decides by the account. In AUTH, a new tier's permissions come late, and one that ran out still ends by itself. `reason` says why:

- `http_401`, `http_403` or `token_refused`: the client `KIT_PLANS_CLIENT_ID` was revoked, its secret rotated, or it holds another scope than `platform.plans.write`. Register it again (kit `docs/configuration.md`, "Letting Voice's billing say which plan an organization is on") and set both variables.
- `timeout`, `unreachable`, `http_5…`: AUTH is down or slow. Nothing to do.
- `unknown_organization`: AUTH has no organization with that ID. Check it there.

`billing.plan_pushes` has the last tier sent for each organization, when AUTH took it (`accepted_at`), the tries that failed and `last_error`. `plan taken by AUTH, which has no permission for some features` means AUTH is an older release than Voice: update it, and the tier is sent again within a day.

## Buying answers 503: "Buying isn't open here yet"

No payment provider is set up on this server. Set the live provider's keys on the edge and the runner (packages/adapters/billing-stripe runbook). Trials, gifts and managed plans work without one. `payments_open` in `GET /v1/billing/plans` says the same to the screens.

`The payment provider doesn't answer now` is another matter: `the payment provider failed` in the log has its `kind`. `auth` means the key is wrong or revoked. For the others wait, or switch new purchases to the other provider (modules/ops/failover runbook).

## A customer paid and has nothing

`GET /v1/billing/orders/{id}` with `DR-Act-As`, or their last row in `billing.orders`:

- `open`: the provider hasn't told us. `billing.payments` asks it each minute at first, and every 30 minutes after two hours. If messages don't arrive at all, compare `STRIPE_WEBHOOK_SECRET` with the endpoint's signing secret: a wrong one answers 401 to every message, and the provider's own page lists the refusals. Nothing is lost meanwhile, only late.
- `review`: see below.
- `expired` or `canceled`: nobody paid it. Look the payment up at the provider by the order's ID; it may be for another order.

## `a payment needs an operator`

Money came in and nothing was given, because it doesn't fit. The log line and `billing.orders.reason` say why:

| `reason` | Means |
| --- | --- |
| `another_amount` | The charge isn't what the order asked for, or a renewal of ours was paid with another amount |
| `another_organization` | The customer at the provider belongs to another organization |
| `managed` | The operator put the organization on a managed plan while its page was open |
| `second_subscription` | It has a tier already, bought on another page |
| `subscription_ended`, `changed_meanwhile` | An upgrade was paid after the plan it was for ended or changed |
| `period_over`, `renewal_unpaid` | An upgrade or extra numbers were paid after the period they were for, or while the plan's renewal is unpaid |
| `no_subscription` | The provider has the payment and no subscription for it |
| `paid_after_end` | A renewal was paid after its subscription had ended. `subscription_id` names it. There is an order only when the renewal was ours (Authorize.net) |
| `paid_twice` | Two pages of one order were paid, or two tries of one renewal. `charge_id` or `subscription_id` names it. What was bought was given once |

`GET /v1/ops/billing/orders?status=review` lists those that have an order of their own. Decide with the customer, then `POST /v1/ops/billing/orders/{id}/resolve` with `{ "decision", "reason" }`:

- `refund` pays all of it back.
- `close` keeps the money. Give what they bought another way first: credits as a gift, a tier as a managed plan.

Both end at the provider a subscription that the payment started and nothing here holds, so it never renews. A payment without an order in review (`paid_after_end` of a renewal by the provider, `paid_twice` of an order that is `paid`) is refunded by its invoice (below).

## Set or change the sales tax at a provider that adds none

Stripe works its tax out itself (`STRIPE_TAX`). For Authorize.net the rates are ours: `BILLING_TAX_RATES` on the edge and the runner, such as `CA-ON=13,CA-QC=14.975,…`, with all 13 provinces and territories. The accountant gives them, and says which taxes DevResponse is registered to collect; a rate that isn't collected is left out of the number. Unset, no tax is added there at all.

- A new rate applies from the next charge on. Nothing charged before changes.
- A region outside the list, such as `US-NY`, pays no tax.
- `a payment has no sales tax: nobody said where the customer is`: the organization bought before the rates were set. Its plan went on without tax. Their next checkout asks for it (`tax_region_needed` on the account).

## See what each organization brings and costs

`GET /v1/ops/billing/margins` lists the month so far, the organization that costs most first; `?cycle=2026-11-01` a month before. It needs `BILLING_UNIT_COSTS` on the edge: a list such as `voice_in_minute=…,text_sent=…`, in cents of CAD, with every name below. Without it the call answers 503.

| Name | One unit |
| --- | --- |
| `voice_in_minute`, `voice_out_minute` | A minute of a call: the phone company, the voice model and the server |
| `transfer` | A call handed to a person: its second line |
| `text_sent`, `text_received` | One segment, with the carriers' fees |
| `ai_reply` | An AI reply in a chat, text or email |
| `email` | One email, sent or received |
| `number_month` | A phone number for a month |
| `payment_percent`, `payment_fixed` | The payment provider's part of each payment, in percent and in cents |

Take them from the invoices of a real month, and change them when a vendor changes its price: every month is then shown with the new ones. They are an estimate. Hosting, support and discounts by volume aren't in it. Don't write them into the repository, an issue or a pull request: it is public.

## A renewal at Authorize.net isn't paid

`GET /v1/ops/billing/orders?org_id=…` lists each try (`kind: renewal`), with why it was refused in `reason`. `late.next_try_at` of the account's subscription says when the card is tried next. A customer who changed their card needn't wait: opening the page for the card (`POST /v1/billing/portal`) moves the next try to 10 minutes later, at most once an hour. After the last try, on day 21, only that does.

## Move everybody to the other payment provider

Do this when a provider closes our account, or when we choose another. No card moves between two providers, so each customer enters theirs again. Credits, tiers and prices stay.

1. **Prepare the other one**: `POST /v1/ops/vendors/payments/prepare`. Its keys and its webhook have to be set, and `BILLING_TAX_RATES` when it adds no sales tax.
2. **Switch new purchases**: `POST /v1/ops/vendors/payments/failover` (modules/ops/failover runbook). Nobody who has a plan notices.
3. **Leave the old one**: `POST /v1/ops/billing/provider/leave` with `{ "provider", "reason" }`. From now on each subscriber is emailed 7 and 2 days before their renewal. Keep its keys set: it goes on renewing whoever hasn't moved, and refunds of what it was paid go through it.
4. **Follow it**: `GET /v1/ops/billing/provider` has the `plans` still there. Those paid by the year are asked when their year ends.
5. **Stop asking**: `POST /v1/ops/billing/provider/stay` with `{ "provider" }`, at 0 plans, or when we stay after all.

If the old provider doesn't answer any more, do the same at once. A plan whose renewal is a day overdue counts as late: it keeps its tier for 7 days, the usual emails go out, and it ends after 30. A payment it took and never told us about shows as `paid_after_end` once it answers again: refund it there.

`a plan that left its provider was never ended there` in the log: for 30 days the provider didn't take the end of a plan that has moved. If its account still exists, cancel the subscription by hand on its page (`provider_subscription_id` of the row the line names), or it charges the old card again.

## Run a promo campaign

`POST /v1/ops/billing/promo-campaigns` with `name` (the customer reads it on the receipt), `kind` and what it gives. It gives nothing before it has a code: `POST …/{id}/codes` with a `code` of your own to print on a flyer, or `count` for new ones nobody can guess, each with `max_uses: 1` to hand out one by one. `org_id` makes a code work for one organization only.

- **How it goes**: `GET …/promo-campaigns` counts the uses, with `held` for checkouts that are open now. `GET …/{id}/redemptions` says who.
- **Stop it**: `PATCH …/{id}` with `{ "stopped": true }`. `false` starts it again. `ends_at` and `max_uses` can change too; what it gives can't, so make another campaign for other terms.
- **A code got out**: `DELETE …/{id}/codes/{code}` switches that one off for good.

Whoever used a code keeps what it gave. To end that too, end the plan (below) or put the discount's customer on another tier with them.

## A customer says automatic top-up didn't buy

`GET /v1/billing/account` with `DR-Act-As` has `auto_top_up`. `stopped` says why it is off: `card` (refused three times; they change the card and switch it on again), `pack` (not sold any more), `plan` (they have another plan since) or `refund` (a pack was paid back, or a disputed payment was lost; they switch it on again when they want). If it is on, look at `month_spent` against `month_max`, at the CA$100 of packs a new buyer may have in the first 30 days, and at the plan: it rests while that is canceled or late, or a payment is disputed. Nobody is topped up while the nightly check has a finding about balances or payments open. `billing.orders` of the kind `top_up` has each try, and `next_try_at` in `billing.auto_top_ups` when the next one may be.

## A customer says their promo code doesn't work

The answer never says why, because it would help somebody who guesses. Look at the campaign: not started, ended, stopped, or `used` plus `held` at `max_uses`; the code: switched off, used up, or another organization's. `This code doesn't go with what you chose` is about the tier or the period: a discount for a number of monthly payments goes with no yearly plan, and none goes with a pack. After 10 tries in an hour everything is refused for up to an hour.

## Pay money back

`GET /v1/ops/billing/invoices?org_id=…` has every payment with what is left of it (`refundable`) and what the rules give back of a pack (`refund_offer`: its unused credits' share of the price, for 90 days). `POST /v1/ops/billing/invoices/{id}/refund` with `{ "reason" }` pays the offer back, and with `amount_minor` (cents, before sales tax) that amount instead. The tax goes back in proportion. The customer reads the reason on the credit note.

- Any refund of a pack takes its unused credits, whatever the amount, and switches automatic top-up off, or it would buy the same credits again at once. The customer gets an email.
- A refund of a plan's payment leaves the tier. To end it too, use `POST /v1/ops/billing/accounts/{org}/end-plan` with `{ "refund", "reason" }`: the tier and its credits go at once, packs stay, and `refund: true` pays the unused time back.
- `waiting` means that the provider hasn't answered or the bank is still paying. The job asks again by itself.
- A refund made at the provider's own page is copied here within a minute, and also takes a pack's credits. Prefer the calls above: they are in the audit log.

`a refund failed` in the log: the provider refused it (`why`), or the bank sent the money back later. Its credits are free again. Look the payment up at the provider; pay the customer another way if their card is closed.

## `a payment is disputed`

The cardholder asked their bank for the money back. The credits it paid for are frozen while the bank decides, and nothing can be refunded meanwhile. Answer the bank on the provider's own page before its deadline, with the receipt and the use of the credits (`GET /v1/billing/ledger` with `DR-Act-As`). `GET /v1/ops/billing/invoices?dispute=open` lists the open ones.

- `won`: the credits are free again.
- `lost`: they are gone, with the plan if the payment was for its current period. If it was only the difference for an upgrade or for more numbers, just that goes: the tier before it stays, which other payments paid for. Automatic top-up goes off. Free's credits come with the next month. Suspend the organization if it looks like fraud (`POST /v1/ops/orgs/{id}/suspend`).

## `payments wait for an operator or for a provider`

Hourly, while anything waits longer than an hour. `messages`: the provider's messages nobody could look into (`billing.provider_messages` with `status = 'new'`), usually because the provider doesn't answer. `terms`: subscriptions whose provider doesn't have the last change, so a renewal could charge the old price; `terms_sent` is below `terms_version`. `ends`: plans that ended or moved here more than a day ago, and that a provider we leave hasn't ended yet. `refunds`: refunds the provider hasn't taken (`billing.refunds` with `status = 'waiting'` and no `provider_refund_id`). `review`: the payments above. `paid_twice`: second payments of an order that was carried out for the first, until each is refunded by its invoice. `orders`: charges to a card on file that are neither made nor given up after an hour, because the provider doesn't let us (`billing.orders` with `status` `open` or `failed`); the organization can't start the same thing again until then. `renewals`: plans whose paid time ended six hours ago and whose renewal is neither paid nor refused.

## `a renewal can't be charged`

The provider refused the request itself, not the card, so the next try will be refused too. The line has the organization and the provider's code. The usual causes are an address the sales tax can't be worked out for, a customer somebody deleted at the provider, and a wrong setting there. The plan stays as it is for a day, then counts as late: the customer gets the usual emails, the tier goes after the grace, and the plan ends after 30 days. Repair the cause and the next hourly try charges it.

`this server has no keys for a payment provider's work` means that something was sold with another provider, or with keys of the other mode, test or live. Set that provider's keys again: what it sold stays with it.

## `the nightly check of billing found something that does not agree`

`GET /v1/ops/billing/checks` has the open findings, each with the IDs and amounts that disagree. While one of `balances` or `payments` is open (`top_ups_paused`), nobody is topped up automatically: look today.

| Finding | What it means | What to do |
| --- | --- | --- |
| `lot_differs`, `use_differs`, `month_differs` | Credits changed without an entry, or an entry without the credits. Only a bug or somebody in the database does that | Compare `billing.credit_entries` of the lot or use (`says_milli` is the balance, `rows_milli` its rows). The rows are right as a rule. Give missing credits as a gift; fix the cause |
| `call_not_counted`, `text_not_counted`, `reply_not_counted` | Something ran and nobody was charged | Look for a new way to send or answer that doesn't call `countUse` or `countCall`. Nothing is charged later by itself |
| `free_without_reason` | A priced use that cost nothing | The same |
| `payment_not_here` | The provider was paid for an order of ours, and we have no invoice | See "A customer paid and has nothing". In live mode also after a restore of the database: the order is gone |
| `payment_differs`, `payment_not_there`, `order_without_payment` | An amount or a state that differs, or something given for money nobody paid | Look the charge up at the provider. Somebody may have voided or changed it there |
| `database_differs`, `price_differs` | The terms in the database, or a price at the provider, aren't the file's | "Compare the catalog with the payment provider's" |
| `plan_role_late`, `plan_role_incomplete` | AUTH hasn't taken the tier, or has no permission for a part of it | "`plan not taken by AUTH`" |

Repaired, run it again with `POST /v1/ops/billing/checks`: what is right now is over. Explained but not to be repaired, accept it with `POST /v1/ops/billing/findings/{id}/accept` and a `note`. That changes no balance and no payment, and top-ups go on once nothing about them is open.

`the nightly check of billing could not look at everything` names the provider that didn't answer. It is tried again twice, 15 minutes apart, and the next night. What was open stays open.

## An organization went to Free though it has a plan

`billing.accounts.state` was `past_due` for 7 days: the renewal's card was refused, and the billing managers had three emails. `GET /v1/billing/invoices` with `DR-Act-As` has the open invoice and its `pay_url`. Paid within 30 days of the first refusal, the tier comes back at once; later, the organization buys it again.

## `no billing managers to tell`

The kit lists nobody with `voice.billing.manage` for the organization. What the email was about (its `kind`) is still on the organization's event stream and webhooks. Tell its contact by hand and ask them to name a billing manager in the kit.

## A billing alert email keeps failing

`limits.email_alert` (credits) and `billing.email_notice` (a trial about to end, a payment that failed) retry for about 10 hours, then go to the dead letters (`GET /v1/ops/jobs?status=failed`). It fails while the kit's people lookup can't answer or the email vendor refuses. Fix the cause, then `POST /v1/ops/jobs/{id}/retry`. What isn't emailed yet stays in `billing.alerts` or `billing.notices` with `emailed_at` null, and `limits.email_alerts` or `billing.email_notices` sends it again every minute.

## An organization says calls go to its safety net, or texts and AI replies stopped

Its credits are used up or held, or it is suspended. Read its account with `GET /v1/ops/billing/accounts/{org}`: `credits.available` is what new use may take, `credits.held` what running calls hold. With `DR-Act-As`, `GET /v1/billing/credits` lists each lot and `GET /v1/billing/ledger` what used them. A refused call has the outcome `out_of_minutes` or `suspended`, a refused text or email the error `allowance` or `allowance_used`, and a refused chat reply is an instant answer. On a managed account, raise the credits with PUT; any account can be given some ("Give credits" below). An own voice key costs credits too, though fewer.

## Credits stay held

A hold lapses 15 minutes after it was last renewed, so a process that died gives its credits back by itself. If the holds of a call that is over keep being renewed, a runner still follows it (runbook of `modules/calls/runner`).

## An organization stays without credits after its month ended

The month moves on only when `BillingLimits.rollCycle` runs for it: `limits.roll_cycles` sends `limits.roll_cycle` every 5 minutes for each organization whose month has ended. If one is stuck, look for a failed `limits.roll_cycle` in `GET /v1/ops/jobs?status=failed` and retry it. The ended month's unused credits still work for 24 hours.

## Locks

Every write takes the organization's account row lock in the caller's transaction. A slow caller transaction holds the organization's other writes (other calls' clocks, reservations, counts) until it commits: look for long transactions in `pg_stat_activity` holding `billing.accounts` row locks.

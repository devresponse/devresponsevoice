# Questions: billing (W1-LIM, W4-BILL)

What the design and the contracts left open while building the limits and then the rest of billing, with the reading taken (AGENTS.md rule 9). The most conservative reading was chosen each time; the integrator or Yuri can overrule any of them.

### Q1. Which columns and tables beyond SCHEMA.md?

**Design.** packages/db SCHEMA.md listed `billing.accounts` and `billing.periods` with W1-LIM as owner; their column names are proposals the owner may settle with the integrator. The contracts need more than they hold: a past-due date, the cycle's day of the month, outbound, the managed overage flag, overage seconds, own-key segments, the calls in progress, the calls counted, each text's last count and the alerts sent.

**Reading.** Added: on `billing.accounts`, `cycle_anchor` (cycles end on whole months from it, BL-6), `plan_allowances` and `overage_prices` (Q2), `outbound`, `overage_allowed` (contracts Q128) and `past_due_since`; on `billing.periods`, `overage_seconds` and `own_key_sms_segments`; and four tables, `billing.live_calls`, `billing.counted_calls`, `billing.text_counts` and `billing.alerts`, each an organization table with row-level security (`voice.org_table`). They now live in the billing module's baseline (`db/migrations/20261229000800_billing_baseline.sql`); `billing.text_counts` was added there when the module split, as each text's last count has no other home (`billing.usage` is append-only).

### Q2. Where are a paid plan's allowances and prices until the catalog exists?

**Design.** 14.7 keeps one `price_id` per account; the catalog (W4-CAT) holds the plans and prices. No catalog tables exist in wave 1, but the suite seeds `active`, `past_due` and `canceled` accounts with a plan.

**Reading.** On the account: `plan_allowances` (the managed allowances' shape), `overage_prices` (minor units, in the account's currency) and `call_limit_seconds`, which holds the operator's limit on a managed account and the plan's own on a paid one (null: PLAN_CALL_LIMIT_SECONDS). W4 may replace them with a lookup by `price_id`. Nothing writes a paid plan in wave 1: only the tests do.

### Q3. What do the spec's other `billing.periods` columns hold?

**Reading.** `used_seconds` is the seconds counted against the allowance (`allowanceSeconds`), never overage. `included_seconds` is the included seconds of the allowances that applied at the last count; answers compute it afresh from the allowances that apply now, since changeManagedTerms and a past-due grace change it mid-cycle. `reserved_seconds` is the outbound reservations of calls not yet counted. `overage_minor` is the cycle's overage priced as the spending cap counts it (contracts Q130). `inbound_blocked` and `outbound_blocked` are left false in wave 1: refusals are answers computed at each check, and a read never writes. For W4-RATE to settle.

### Q4. How long are calls in progress and counted calls kept?

**Reading.** A call in progress is deleted when countCall counts it. Counted calls and alerts point at their cycle and are kept with it, and so are text counts, for `billing.closeCycle` (14.8). A call that never reaches countCall (a crash before its usage is final) holds its reading until it is counted: the runner and the dialer count every call they finish (9.1 step 8, 9.2). Retention of ended cycles is W4's.

### Q5. Which Free plan applies before the catalog?

**Reading.** `FREE_PLAN`: 14.3's draft Free plan, 30 voice minutes, 10 text segments, 2 transfers, no numbers, 30-minute calls, as FakeBillingLimits has it. `createBillingLimits({ freePlan })` takes another. Once W4-CAT's catalog exists, the factory should read it from there.

### Q6. What currency does an account nobody priced use?

**Reading.** CAD, the launch catalog's (14.3), for Free and managed accounts. Managed accounts are invoiced by hand, so no amount is computed in it.

### Q7. Which `free` reason does countCall give when several apply? (contracts Q158, left to W1-LIM)

**Reading.** The first in this order: `rejected`, `unanswered`, `under_10_seconds`, as the fake does. Connected transfers count even when the call's seconds are free (14.4: "one per transfer attempt that connects").

### Q8. When are the allowance events raised, and on what?

**Design.** 14.5: events and an email at "80% and 100% of the allowance".

**Reading.** When counted usage crosses them, in countCall and countTextSegments, never from a clock reading: the counters move only there. Voice is measured by the seconds counted against the allowance (`allowanceSeconds`), text segments and transfers by their counts. A count that crosses both raises both, 80% first. Each is raised at most once per cycle (`billing.alerts`, unique per cycle and kind). An allowance of 0 raises nothing. Own-key usage never raises one (BL-7). An allowance lowered by the operator below what was used raises its alerts at the next count.

### Q9. When is the spending cap "reached"?

**Design.** BL-8 and 14.5 name `billing.cap_reached` without saying when overage that is rated in whole minutes "reaches" a cap that may not be a whole number of minutes.

**Reading.** When the account pays overage under a cap, the cycle has some overage, and the cap pays for no more voice (what `clock` and `checkInbound` count as its room is 0), so the next call past the allowance is refused `cap_reached`. The event carries the cap and the overage priced as the cap counts it. A cap of 0 with no overage counted raises nothing, though calls past the allowance are refused.

### Q10. What is the "wrap-up warning"?

**Design.** The card lists a "wrap-up warning"; 14.5: "When nothing is left, the runner warns and wraps up within 60 s".

**Reading.** `wrapUpFor(reading, now, wrappingUpSince)`: `wrap_up` with a warning and a hang-up deadline 60 s later (CALL_TIMING.NO_MINUTES_WRAP_UP_MS) once the clock reads 0; a runner already wrapping up keeps its first deadline. The words of the warning and the hang-up are the runner's (W1-RUN).

### Q11. What do PUT and DELETE /v1/ops/billing/accounts/{org}/managed do to the rest of the account?

**Reading.** PUT keeps the cycle and its counters (as changeManagedTerms does) and sets the allowances and the call limit (left out: null, so 30 minutes). Moving an account onto a managed plan turns outbound on (`all`, 14.3 Enterprise) and the overage flag off; a managed account keeps both. It refuses `active` and `past_due` accounts with 409, since a paid subscription would keep billing: the provider's cancellation comes first (W4). A canceled account may move. DELETE refuses an account that isn't managed with 409, as changeManagedTerms does, and otherwise puts it on `free` with outbound off, keeping the cycle and its counters. Neither emits `billing.plan_changed` (contracts Q35), which no wave 1 package emits: for the integrator, with W4.

### Q12. What does the operator's account view show for a managed account's plan?

**Reading.** `plan_key`, `price_key` and `price_version` are null until W4-CAT's catalog names its plans. `usage.used_seconds` is the deployment-paid seconds counted (allowance and overage), `usage.overage_amount` the overage priced as the cap counts it (0 on a managed account).

### Q13. The job that rolls cycles over (contracts Q236; review defect 38)

**Reading.** `limits.roll_cycles` runs every 5 minutes and sends `limits.roll_cycle` for each organization whose cycle has ended, which calls `rollCycle` in the organization's transaction. Yuri approved it on 9 December 2026 (design 20.5 and 14.8 now name it). Once W4-RATE's `billing.closeCycle` exists, it may call `rollCycle` instead.

### Q14. In which language do the billing emails go?

**Reading.** English only, as W1-CRED's owner emails. `orgs.locale` (fr-CA) could choose French once the fixed texts are translated (review item 104): for Yuri.

**Decided** (Yuri, 9 December 2026, item 17 of the open decisions after Wave 1): English only, until the fixed texts are translated.

### Q15. Which cycle does a corrected text count move?

**Reading.** The current one, by the difference, whichever cycle the first count went to, as the fake does: 14.4 rates "a later correction as the difference", and an ended cycle's row is left as it was for closeCycle.

### Q16. Where does the credit ledger live, and why did `modules/billing/limits` move here?

**Design.** The build plan put the ledger in `modules/billing/service` and left `BillingLimits` in a package of its own, answering from it.

**Reading.** One package. The limits decide on the balance under the same lock as the ledger that changes it, and a module package can't import another one. `@devresponse/voice-billing-limits` became `@devresponse/voice-billing-service`; the `limits` service keeps its name.

### Q17. Is the catalog read from the file or the database?

**Reading.** From the file this release ships, in memory, so a call never waits for a price. The database keeps the permanent copy and answers for a version this process doesn't know: during a deploy, an older process can meet a tier a newer one sold. A version may leave the file only when no account holds it; it then goes off sale in the database and stays there.

### Q18. Which earlier readings did credits replace?

**Reading.** Q5 (the Free plan now comes from the catalog), Q8 (the alerts are at 80% and 100% of the month's credits, one pair instead of three), Q9 (there is no spending cap: overage is gone), Q10 (`wrapUpFor` is gone, the runner reads `secondsLeft`), Q12's `overage_amount` (always 0) and Q15 (a correction moves the month that counted the use, not the current one). They stay above because the code's history refers to them.

### Q19. When do a month's unused credits end?

**Design.** Plan credits don't roll over; the month's end is an instant, and the job that opens the next one runs every 5 minutes.

**Reading.** The month's lot lives until the next month's credits come, and at most 24 hours past the month's end. Otherwise every organization would have no credits for up to 5 minutes a month, and a subscriber none until the payment for the next month arrives.

While that payment is late, the last credits stay until the tier ends, at most the seven days of grace. Section 6 keeps the tier for those days, and a tier whose calls nobody answers is none. They are the credits that were paid for: the late month brings its own only once it is paid. A trial's credits always end with the trial.

### Q20. What does an organization on a managed plan get when the operator names no credits?

**Reading.** What its minutes, texts and transfers cost at the price list (`managedCreditsMilli`), so a managed plan made before credits keeps its size. `ai_credits` in the allowances replaces that sum.

Before credits, calls on the organization's own model keys and texts it received had no limit, and AI chat had an allowance of its own. One balance now pays for all of it, so the migration `billing_review` gave each managed plan of that time a number of `ai_credits` that covers what it could use: 11 for a minute, 3 for a text, 2 for a transfer, one for each AI chat reply it had, and 135,000 more with its own model key (two calls at every hour of a month). An operator sees the number and can change it.

### Q21. Who may give an organization credits, and how many?

**Design.** Section 11, question 11: "Who approves gifts above 5,000 credits, and who gets billing alerts? I need a name for each". Yuri answered "YES Business Owner" (30 December 2026), which names no person.

**Reading.** Any operator with `voice.ops.manage` and `voice.billing.manage` gives up to 5,000 credits to one organization in 30 days alone, all gifts given alone counted together, so a large one can't be given as several small ones. A gift past that waits, gives nothing, and needs another operator than the one who asked. Whoever asked may take it back. The credits of a trial an operator gave and of promo codes the organization used in those 30 days count too, and one campaign gives an organization 5,000 at most, all its uses together. The rule catches a slip, not a dishonest operator, who could make several campaigns or agree a managed plan: those are in the audit log. Each gift is there as well, and in the organization's own credit history with its reason. The alerts about an organization's credits go to its owner and billing managers, as before.

### Q22. How far does a tier reach?

**Design.** Section 3: features and limits per tier, "After a downgrade" nothing is deleted, and DevResponse's own organizations are held to no tier.

**Reading.**

- A managed account has every feature and no limit but its phone numbers. There is no list of exempt organizations: ours go on a managed plan, which one place shows and the audit log records.
- One-time codes for other systems (`one_time_codes`) are in Enterprise only. They cost no credits, so on a tier anyone can buy they would be free texts and calls.
- The gate is on what creates, changes or uses a feature, never on what reads, deletes, blocks or stops. A Free organization can so still read and delete its contacts, but not add one by hand; calls and bookings go on making them.
- An operator who acts as an organization is held to its tier as well. Otherwise support would set up what stops working afterwards.
- After a downgrade the oldest agents keep working and answer for the paused ones, on calls and in chats. Documents past the limit stay and are searched; no new one is taken. The organization's own model keys are kept and unused, so its calls cost the ordinary price. Its own carrier account is still used, since its numbers are there, but can't be changed.
- Webhook deliveries already queued are still made; new events make none.
- Files count towards the stored megabytes as they were uploaded, 1 MB being 1,000,000 bytes.

### Q23. What exactly is one trial per business?

**Design.** Section 7: 14 days of Pro with 500 credits, "Once per verified business, not per person or per organization"; an operator can grant an extra one with a reason. Section 1: it opens when the claim is final.

**Reading.**

- A business is the product's own ID for it, with the product. The first organization to start uses the trial up for every other one of that business, before or after. An organization an operator turned on by hand has no business, so it has one trial as an organization.
- The month's credits of Free stay: a trial that starts mid-month has 500 of its own beside what is left of the 300. Both are used in the order they end.
- A month that starts during a trial brings no credits until the trial is over; then Free's come at once.
- An operator's trial leaves the business its own, waits for the claim like it, and isn't given while another runs or on a paid or agreed tier. A managed plan ends a trial.
- The last reminder goes at most 24 hours before the end. A trial of three days or fewer gets only that one.

### Q24. What the design leaves open about buying and renewing

**Design.** Sections 5, 8 and 9: a page of the provider for the first purchase, upgrades at once and downgrades at the renewal, a week's grace for a renewal that fails, and "a renewal is credited once, by its charge".

**Reading.**

- **Packs go with a paid tier.** On Free, in a trial, on a managed plan or while a payment is late, a pack can't be bought. The credits of a pack bought earlier are still used.
- **One page at a time.** An organization has one open checkout. Asking for another item closes the first, so nobody pays twice in two tabs. A page takes the payment for 23 hours.
- **What an upgrade costs.** The full difference between the two prices, whatever day of the month it is, because the full difference in credits comes with it. On a yearly plan it is that difference for each month left, the current one included. A higher tier with the other period starts now by the period already paid, and changes period at the renewal.
- **A refused upgrade** can be paid by hand for a day and then lapses. Until it is paid the tier stays as it was. An upgrade whose answer was lost is looked for and never charged again: another change waits up to 15 minutes for it.
- **Undoing.** Choosing the present price again drops whatever waits for the renewal, a cancellation too.
- **What counts as a renewal.** A paid charge for the period after the paid one. A provider also makes charges of nothing when a subscription changes; those move no month.
- **Late.** Buying a tier after falling to Free ends the subscription that is owed for. Otherwise the open invoice can be paid for 30 days from the first refusal; then the subscription ends at the provider, so a card that starts working again charges nobody by surprise. Canceling while late ends it at once, since nothing paid for is left.
- **A payment that doesn't fit** (another amount or currency, another organization, a tier for an organization that has one by now) gives nothing. It waits in `review` and an operator is told: guessing would either give away credits or keep money for nothing.
- **A renewal of an unexpected amount** is honoured, with a warning in the log: the customer paid what the provider asked.

### Q25. How much goes back, and when?

**Design.** Section 5: packs refundable "for 90 days on unused credits"; a lost claim "ends the subscription with a refund of the unused time"; a disputed payment freezes "the credits it paid for"; a suspended organization's renewals pause. Section 9: a payment that doesn't fit waits for a person.

**Reading.**

- **A pack** gives back the share of its price that its unused credits are of all it had, down to the cent, within 90 days of the payment. After that, or for more than that, an operator names the amount. Any refund of a pack takes the credits it has left: a customer keeps the credits or the money.
- **A plan** is refunded only when an operator names an amount, which changes no tier, or when it ends early: then by the time left of what was paid for, an upgrade from the day it was paid. Credits already used don't lower it.
- **Tax** goes back in proportion.
- **An early end** (a lost claim, an operator, a lost dispute, a deleted organization) takes the tier and the month's credits at once. Packs stay, because they were paid for by themselves. A deleted organization gets no refund by itself: whoever deletes it is asked in AUTH, and an operator can still refund the invoice.
- **An early end is written down before the provider is asked**, with its reason and whether money goes back. The provider's message of the end can come before its answer, and the answer can be lost: whichever comes first finishes it the same way. It explains an end within three days, as long as a provider repeats its messages.
- **A dispute** freezes only what its payment brought. Losing one ends the plan only when the payment was for the period that runs now. A lost payment of the difference for an upgrade, or for more numbers, takes only that back. The organization then has no credits until its next month on Free, so a payment taken back doesn't buy a month of either. While a dispute is open, and after it is lost, the payment can't be refunded: the bank moves that money.
- **Suspended.** Renewals pause, so nobody pays for a service they can't use. A plan that is canceled already runs out as planned. Back after a renewal date that was skipped, the organization has its tier's features, and new credits with the next renewal; an operator can give credits for the days between.
- **An order in review** that an operator settles is `canceled`, with what was done in `resolution`. Its money goes back in full or is kept in full; a part of it is a refund of its invoice.

### Q26. What the design leaves open about promo codes

**Design.** Section 4: codes for a discount, bonus credits, a longer trial or free months; "The last use of a code can't be taken twice"; "At most 10 attempts an hour per organization and 20 per person"; codes and campaigns are ours, never the provider's.

**Reading.**

- **When a use is taken.** From the moment the code is entered at the checkout until the page closes or runs out, then for good once it is paid. Paid in the last moment, after the hold ran out, it still counts, so a limit can be passed by one: the customer was promised that price.
- **What a try is.** Every check, checkout or redemption that names a code, the right ones too. Otherwise the limit would tell a guesser which were right.
- **A discount counted in payments** goes with monthly prices only: three payments of a yearly plan would be three years. For a yearly plan it is off every payment, or the code isn't for that period.
- **Extra numbers** on the same payment are discounted too. Packs never are.
- **Upgrades** pay the full difference between the list prices, and the discount ends with a tier it isn't for. A move that waits for the renewal keeps it until then, so undoing the move loses nothing.
- **What must be left.** At least CA$1 of every payment, because a card takes no less, or nothing at all. All of the price can be off only for a number of payments; a tier that costs nothing is the kind `plan`, which asks for no card.
- **A tier at no charge** (`plan`) ends by itself. It is refused to an organization that has a tier already, and doesn't extend one at no charge.
- **A longer trial** has more days than the usual 14 and at most 60, and the same credits. It uses up the business's one trial.
- **Bonus credits** of one code are at most what one operator may give alone (5,000). More is a gift, with a second operator.
- **New subscribers** are organizations that never had a paid plan, whatever a trial or a free tier gave them.
- **Until a claim is final** no code can be used, as for the trial and buying.

### Q27. What the design leaves open about automatic top-up

**Design.** Section 4: "The owner picks the pack, the balance that triggers it and the most to spend in a month. After three declined payments in a row it turns itself off and emails the owner." Section 8: "One charge at a time per business". Section 10: switched on by a person on the website, never by Claude.

**Reading.**

- **The balance** is every credit that can be used now, held ones included: a hold for a call that has just started isn't a use yet. Credits frozen by a dispute don't count.
- **The number** is 10 credits at least, and at most what the pack holds, so one purchase always gets back above it and never leads to the next at once.
- **The month** is the account's, which starts with the paid month. Its most is before sales tax, one pack at least and CA$1,000 at most. A pack that was refunded still counts. When one more would pass it, an email says so, once a month, and nothing more is bought until the next month or until the owner allows more.
- **A new buyer's limit** of CA$100 for packs in the first 30 days counts packs of both kinds. A stolen card must not buy more by switching this on.
- **A refused card** is tried again after 6 hours, so three refusals take half a day: time for a bank's passing trouble, and soon enough to tell the owner. The refused charge is given up at once. Nobody is there to pay it by hand, and two could be paid otherwise.
- **A paid plan of its own.** The agreement is to charge the card of this plan. After it ended, another plan needs a new yes, so nobody who comes back a year later is charged by surprise. A canceled plan buys nothing more on its last days.
- **A payment that went back**, a pack's refund or any lost dispute, switches it off. The balance falls below the number at that moment, so the next minute would buy the same pack again from somebody who has just asked for their money.
- **A pack with a new price** is a new version, so the old one isn't sold any more: it goes off with an email, and the owner agrees to the new price.

### Q28. What the design leaves open about our own renewals and sales tax

**Design.** Section 6: Authorize.net is the second provider, with "our own renewals" and the sales tax ours to work out. Section 5: a failed payment keeps the tier for 7 days and ends the subscription after 30; "Sales tax" is added by the provider where it can, with rates the accountant confirms.

**Reading.**

- **When it is tried.** At the end of the paid period, then 1, 3, 5, 7, 14 and 21 days after the first refusal. Card networks limit how often a refused card may be tried; seven tries in 30 days are well inside that. The owner can only pay by entering a card that works, so opening that page brings the next try forward: 10 minutes later, at most once an hour.
- **Each try is an order**, and one that was refused is given up before the next is made. So at most one can be paid, and one that turns out paid after all is found first. A refused try is no invoice: nobody can pay it any more.
- **The period** is counted from the account's first day, so a plan of the 31st is back on the 31st after February. The one that is paid late is still the one that was due.
- **Suspended.** Whole months that passed meanwhile are left out. The plan goes on with the month it comes back in.
- **A payment the provider's filters hold** is neither paid nor refused. The try waits, and so does the tier, until somebody decides at the provider.
- **A payment of nothing**, with a code that takes all of it off, renews without asking the provider.
- **Tax by region.** A rate is one number for each province or territory, its taxes added together. All 13 must be in the setting or none: the federal tax is owed in all of them, and a forgotten one would sell without it. Elsewhere there is none. The customer says where they are; nobody checks it against the card.
- **Without a region** a renewal still goes through, without tax and with a warning in the log. A plan must not stop because we never asked.
- **Moving.** A new region applies from the next charge. Refunds go by the tax that was paid.
- **On the receipt.** Authorize.net's own receipt shows one line of tax and no registration number. If the accountant wants ours on it, that is a setting of the merchant account.

### Q29. What the design leaves open about switching the payment provider

**Design.** Section 6: "New purchases go to the new provider at once. Current subscribers stay where they are. Before their next renewal they get a link to enter a card on the new provider. … If the old provider has stopped completely, paid tiers keep working for a grace period while owners re-enter their cards. Switching is a manual decision by an operator."

**Reading.**

- **Two decisions.** Switching new purchases asks nobody to move. It may be for a day, because a provider is down. That we leave a provider is said by itself, and emails every subscriber in their turn.
- **The link** is the button that changes the card. The email names the place in Voice and has no link: an email that asks for a card and links to a page is what a fraud looks like.
- **When they are asked.** 7 days before the renewal and again 2 days before. A yearly plan isn't asked until its year ends, because nothing is charged before. Canceled plans aren't asked at all.
- **Who doesn't enter it** stays, as long as the old provider still renews, and is asked again before the next renewal. Stopping them would lose a paying customer for our own convenience.
- **Stopped completely** means a renewal that nobody has heard of for a day. Then it is an unpaid renewal like any other: 7 days of the tier, Free, and the end after 30 days. Our emails about it are the usual ones.
- **After the move** we always renew ourselves, also at a provider that could do it. The paid period goes on, and a provider's own subscription would have to start in the middle of it. The customer sees no difference.
- **The last look.** Before a plan moves, the old provider is asked once more, so a month it has just charged isn't charged again. If it doesn't answer, the plan moves all the same, and a payment that shows up later goes to an operator.
- **A plan can end without its provider** when we are leaving it: an owner who cancels, or buys anew, needn't wait for one that doesn't answer. It is told later, for up to 30 days.

### Q30. How extra phone numbers are bought

**Design.** Section 2: "An extra phone number costs CA$3 a month." It doesn't say how one is bought.

**Reading.**

- **Room, then the number.** The owner sets how many extra numbers the plan has. Then `POST /v1/numbers` takes one as before. Choosing a number never charges by itself, so a member who may manage numbers can't spend money that way.
- **More start at once** and cost the whole month, as an upgrade does: "Upgrades take effect at once. The business pays the full difference in price." On a yearly plan they cost the months left, the current one included. They renew with the plan, twelve months at a time on a yearly one.
- **Fewer start with the next payment** and can be undone until then, like a lower tier. Nothing is paid back for the month.
- **They go with the plan.** They end when it ends, and a new plan starts without them. A canceled plan can't get more.
- **Their price stays** as it was sold for as long as the plan has any, also for the ones added later. A new price in the catalog is for new plans.
- **At most 20** without asking us. Each costs us a number at the phone company, and a stolen card must not buy a hundred.
- **On an agreed plan** the operator sets how many numbers the organization may have, as before.

### Q31. What the design leaves open about the nightly check

**Design.** Section 9 has the five sentences that must be true, "A mismatch alerts an operator", and "A mismatch in the first or third check also pauses new top-ups".

**Reading.**

- **It never repairs.** A mismatch is a bug, a restore or somebody's hand. Changing a balance by itself would hide which.
- **New top-ups** are the automatic ones, of every organization: they charge a card with nobody there. What a person buys goes on. A customer isn't told; their usual emails about few credits still come.
- **It stays a finding** until a later look at the same thing finds it right, or an operator accepts it with a note. Otherwise one payment made by hand at the provider would stop top-ups for a month.
- **Whose payments.** The account at the provider may sell other things. A payment that names no order, organization or subscription of ours is left out. With test keys, which several servers often share, so is one that names an order this server doesn't have; with live keys that is a finding.
- **A price the provider doesn't have** is no mismatch: it learns of an item when it first sells it.
- **AUTH isn't asked** which tier it has. Voice tells it each day, and it answers with the version it holds, so a refusal for an hour, or no answer for two days, is the mismatch.
- **Emails** cost nothing and aren't in the design's list, so a missing row for one isn't looked for. Neither is one for an instant answer.
- **What cost nothing has a row too**: a refused call, and an AI reply that broke off (`free_reason` `broken_off`). So a call or reply without a row is always a mismatch, and the operator needn't know why it was free.
- **Other modules' tables.** The check reads the IDs of finished calls, texts and replies as those modules, the way the observability module reads the calls. A list each module offers would only repeat what it counted, and the check is about what it forgot.

### Q32. How margins are worked out

**Design.** Section 14.6 of the main design: "revenue from the ledger and costs from `cost_ledger`, per organization", filled hourly. The billing design keeps the margins page and has no `cost_ledger`.

**Reading.**

- **No cost ledger.** `billing.usage` already has each use, whose account it ran on and its quantity. A second table with our cost of each would be the same rows times a price, and old rows would keep an old guess.
- **One cost for each kind of unit**, in a setting. Nothing here reads the vendors' invoices, so an average from a real month is as good as it gets. All of them are needed: one that was forgotten would make each margin look better than it is. The repository is public, so it has none of the numbers.
- **The month** is a calendar month in UTC, as in the operators' usage. An organization's own month starts on its own day, and organizations couldn't be compared by it.
- **Revenue** is before sales tax, less what was paid back or lost to a dispute. A payment for a period is spread over its days. The difference paid for an upgrade counts on the day it was paid.
- **What credits were given** as gifts, trials and by codes is no revenue, and what was used of them is a cost. That is the point of the page.
- **On the customer's own accounts** a call, a text or a phone number costs us nothing.

### Q33. Where does another product's work show?

**Design.** Section 10 names the three calls (contracts Q287). Nothing says how such a use is shown.

**Reading.** It is a use like any other: a row of `billing.usage` of the kind `product_work`, one per piece of work, whose source is the hold (`billing`, `phold_…`). So the credit history, the month's credits, both alerts, automatic top-ups and the nightly balances need nothing new. `billing.product_holds` keeps which product it was and what for, and is deleted with the organization, while the use is kept for seven years.

No tier is needed for it: what a business may do in AlloPages is AlloPages' to say, and a business on Free has credits as well. In the margins it brings no cost, because Voice doesn't know what the other product paid.

### Q34. What if the provider refuses the request, and not the card?

**Design.** Section 6 says what happens after a refused card. A provider can also refuse to charge at all: no address for the sales tax, a customer that was deleted there, a wrong setting. Nobody is told by a message, and the next try is refused as well.

**Reading.** An operator hears of it at the first refusal. For the customer a renewal refused for a day is a late payment like any other, and so is an automatic top-up refused three times. Otherwise the tier would go on unpaid with nobody knowing, or be tried for ever. While the provider doesn't answer, is busy, or refuses our keys, it is nobody's late payment: the plan waits, and after six hours the hourly alert counts it.

A charge we began and couldn't finish (`draft`) is given up after 15 minutes, never repeated, because a request that failed may have gone through. The next try is an order of its own.

# Questions: Stripe (W4-BILL)

Questions the design didn't answer while building the Stripe adapter, with the reading chosen (AGENTS.md rule 9). The facts about Stripe are from its API reference and the types of its own package for version `2026-12-16.endive`, in December 2026. The requests were checked against Stripe's specification (README, "Testing"). **None was tried on a real account yet**: test/sandbox.ts is for that.

### Q1. Stripe's package, or plain requests?

**Reading.** Plain `fetch`, as the other adapters. The package does more than we need, and one file (`src/client.ts`) holds what it would have given: form encoding, pages of a list, the version and the errors. The version is sent with every request, so changing the account's own version in Stripe changes nothing here.

### Q2. What is "the charge" of a page, a renewal and a charge of ours?

**Reading.** The invoice, for all three. Stripe also has payment intents and charges, but only the invoice has the tax, the number, the lines and the page to pay it. A one-off purchase on a page asks for an invoice too (`invoice_creation`), which Stripe writes just after the payment: until it is there, the checkout reads as `open`.

### Q3. Which card do later charges use?

**Reading.** One card per customer: the customer's default payment method in Stripe. Checkout saves a subscription's card on the subscription, and the portal changes the customer's, so a card changed there would not reach the renewals. So the first `set` moves the subscription's card to the customer. The billing service calls `set` after every purchase. A charge of ours with no default takes the newest card the customer paid with, and makes it the default.

### Q4. How does a change from monthly to yearly wait for the renewal?

Stripe starts a new period at once when the length changes, also without a proration. **Reading.** The new price is written with a trial that ends when the paid month ends (`trial_end`). Stripe then charges the year on that day. Until then the subscription is `trialing`, which reads as `active`, and Stripe writes an invoice of nothing, which `charges` leaves out. Stripe's subscription schedules do this too, but they are a second object that owns the subscription: every later change, by us or in Stripe's dashboard, would have to go through it.

Subscriptions are made in Stripe's `classic` billing mode. The newer `flexible` mode changes how prorations and mixed lengths work, and we use neither.

### Q5. When is a charge `failed`, and when `waiting`?

**Reading.** A renewal's invoice is `waiting` until Stripe or `collect` tried it, though Stripe calls it `draft` for an hour and then `open`. An invoice of ours is charged at once: until its card was tried it is a `draft`, which only `charge` finishes and `giveUp` deletes, and with no card to try `charge` answers `failed`. Stripe announces an invoice as soon as it exists, before its amount is on it, and one of nothing is paid at once, so nothing else may finalize it. `confirm` is Stripe's `authentication_required`: the bank wants its holder to confirm, which the invoice's page does.

### Q6. How does a refund give the tax back?

**Reading.** Stripe's credit note works out the tax of the part that goes back. So the adapter asks for a preview, refunds that total, and writes the credit note for it, with the refund linked. The money goes first: if the note fails, the same call writes it later. The credit note takes a discount off by itself, so its lines name the amount before the discount; the adapter works that out, and refuses when Stripe's preview is more than a cent away from what we asked for.

### Q7. Which failures count against Stripe?

**Reading.** An account that can't charge (not activated, closed, restricted) is `quota`. The same request still running, or a locked object, is `rate_limited`, so a job tries again. A declined card is never a failure of the provider: `charge` and `collect` answer it. The binding is manual, so no breaker ever moves payments by itself.

### Q8. What may the customer do on Stripe's portal page?

**Reading.** Change the card, the address and the tax number, and read receipts. Not cancel or change the subscription: our own pages do, because the credits and the tier follow. The adapter makes the portal's settings itself, marked as ours, so nobody has to set them up. Changing them means a new version of `PORTAL` in `src/index.ts`.

### Q9. How is a request repeated safely?

**Reading.** Every request that creates something for an order or a refund carries an `Idempotency-Key` made from its ID. Stripe keeps those for a day at least. `charge` and `refund` also look for their own mark on what Stripe has, so they are safe later too. A page is remembered by the billing service, which asks for it once.

Stripe keeps the first answer to a key, also when it was a 500 of its own (it doesn't keep a 429, or a refusal of what the request says). So a key is used only where a second object would be a second payment:

- **An invoice, its line, a refund and a credit note** keep their key, whatever Stripe answers. After a 500 the billing service gives the charge up and makes a new order; it never repeats one that may have gone through.
- **A page** is looked for after a 500, and opened again with a new key when there is none.
- **A price, a coupon and the portal's settings** have none. The first two carry an ID or a lookup key of ours, which Stripe takes only once, and a second set of settings does nothing.

### Q10. Are methods other than cards offered?

**Reading.** No, only cards (with Apple Pay and Google Pay, which are cards to Stripe). Bank debits settle days later and can fail after the credits are used. Adding one means the checkout stays `open` meanwhile, which the contract already allows.

### Q11. How long does a discount stay on in Stripe?

**Reading.** Stripe knows `once`, `forever` or a number of months, counted from the day the coupon is put on the subscription. We count payments. So a discount for several payments is a coupon of that many months, and every `set` says what is left: the adapter compares the end Stripe gave with the renewals it has to cover, puts a new coupon on when that would come too early or the coupon is another one, and takes it off when nothing is left. The billing service calls `set` after each renewal that had a discount.

A coupon carries our redemption's ID in its own ID and in its metadata, so a repeated request finds it. Coupons are kept: Stripe's receipts name them.

### Q12. What if the sales tax is switched on later?

**Reading.** Stripe decides for each subscription whether it adds tax. So every `set` compares it with `STRIPE_TAX` and corrects it, and a renewal after that has the tax. A subscription whose terms don't change isn't sent by itself: runbook.md has the step.

Stripe refuses a subscription or an invoice with tax when it can't tell where the customer is. A change of plan goes through without the tax then, because what is charged can't wait for an address. A charge of ours is refused and given up: the customer has to correct the address on the portal page first.

# packages/adapters/billing-stripe

`@devresponse/voice-adapter-billing-stripe` (W4-BILL; [docs/design/billing-design.md](../../../docs/design/billing-design.md), section 6): Stripe, the live payment provider, as the contracts' `BillingProvider`, over its REST API, registered under the ID `stripe`. Stripe charges fixed amounts and tells us what happened. Tiers, credits, codes, trials and what an upgrade costs are ours.

| Path | What |
| --- | --- |
| `src/index.ts` | The provider and `createStripeBilling` |
| `src/client.ts` | Form-encoded requests with a time limit, lists by page, and failures |
| `src/objects.ts` | The parts of Stripe's objects it reads, and how they read as our records |
| `src/webhook.ts` | The signature, and which record each event is about |
| `src/env.ts` | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_TAX` |
| `test/fake-stripe.ts` | An HTTP-level fake of the API, with the rules of Stripe's the adapter leans on |
| `test/stripe.test.ts` | `billingProviderContract` against the fake, with and without Stripe Tax, and the adapter's own tests |
| `test/spec.ts` | Every request checked against Stripe's published specification (below) |
| `test/sandbox.ts` | A first purchase in Stripe's test mode, for the operator (below) |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## What it does

- **A charge is a Stripe invoice**, whichever way it came: the payment on a page, a renewal, or a charge of ours. Each has a number, its tax, and a page to pay or print it. The payment behind it (`pi_…`) is what refunds and disputes name.
- **An item is a Stripe price** whose lookup key is the item's ID (`starter-month-cad@1`). It is made the first time it is sold, or by `syncCatalog`. A price with another amount is reported and never sold.
- **`checkout`** is a Stripe Checkout page for cards only. A monthly or yearly item starts a subscription; a pack is paid once. A discount is a coupon of its own, made for that one redemption: Stripe never holds a code of ours (QUESTIONS.md Q11). `closeCheckout` expires the page.
- **`charge`** writes an invoice for our order, and pays it with the customer's card with nobody present. Our order's ID is on the invoice, so a repeated call finds it: also a day later, when Stripe has forgotten the idempotency key, and after a crash at any step. A refused card leaves the invoice open, with a page where the customer pays it.
- **`renewals`**: Stripe renews subscriptions by itself. `set` writes what the next renewal charges, never with a proration (QUESTIONS.md Q4). `collect` pays an announced renewal now instead of an hour later.
- **One card per customer.** A page saves the card on the subscription; the first `set` moves it to the customer, where Stripe's portal changes it (QUESTIONS.md Q3).
- **`refund`** pays the money back and writes the credit note that takes it off the invoice and its tax.
- **`webhook`** checks the signature and answers which record to `read`. Nothing in the event's own copy is used or kept.
- Failures are `VendorError`s that carry Stripe's codes and no word of its message. A declined card is no failure.

No card data reaches Voice: cards are typed on Stripe's pages alone.

## Settings

In `src/env.ts`, for the edge and the runner, never the parser. All optional, so every role starts without them. Until `STRIPE_SECRET_KEY` is set, `mode` is null and nothing can be bought. The key's name says whether it moves real money (`mode` is `test` or `live`). [runbook.md](runbook.md) sets an account up.

## Wiring

`apps/server/src/adapters.ts` registers it, and the binding `payments` makes it live (`db/migrations/20261230170000_ops_payments_stripe.sql`). That binding is manual: only an operator moves new purchases to another provider.

## Testing

`bun test packages/adapters/billing-stripe` and `node toolchain/testing/src/run-node.ts packages/adapters/billing-stripe`. No key or network is needed.

The fake is ours, so it can't tell whether Stripe would take a request. `test/spec.ts` can: it runs the contract again and sends each request to [stripe-mock](https://github.com/stripe/stripe-mock) too, Stripe's own server that refuses a parameter its specification doesn't have. Run it after changing a request, or `STRIPE_VERSION`:

```sh
docker run -d --name stripe-mock --network host stripe/stripe-mock:v0.208.0
STRIPE_MOCK_URL=http://localhost:12111 bun test ./packages/adapters/billing-stripe/test/spec.ts
```

## In Stripe's test mode

The operator runs this from a shell with a test key (AGENTS.md, "Where keys live"). It makes a customer, sells a pack and a subscription, waits for somebody to pay on each page with the card `4242 4242 4242 4242`, and then charges the saved card, changes the renewal, refunds and ends it all, saying at each step what Stripe answered. It refuses a live key.

```sh
STRIPE_SECRET_KEY=sk_test_... bun packages/adapters/billing-stripe/test/sandbox.ts
```

What it can't show has to be tried by hand once, in Voice with the test key, before the live key is set:

1. Change a plan from monthly to yearly and back. The renewal's date and amount in Stripe are the ones Voice says.
2. Renew with a card that needs the bank's confirmation (`4000 0027 6000 3184`) and with one that is refused later (`4000 0000 0000 0341`), with a test clock in Stripe.
3. Change the card on the customer page. The next renewal uses it.
4. Refund part of a payment that had a discount and tax. Stripe's receipt and Voice's agree to the cent.
5. Suspend an organization and bring it back. Its renewals stop and start again.
6. With `STRIPE_TAX=on`, a customer whose address Stripe can't place: upgrade, cancel, renew.
7. The nightly check finds nothing the morning after.

# Runbook: packages/adapters/billing-stripe

Stripe is the live payment provider. Set it up in test mode first (staging), then the same in live mode (production). A test key and a live key see two separate worlds: customers, prices and webhooks exist in one only.

## Set it up

1. **The account.** In Stripe, activate the account with the business's details and bank account, and set the statement descriptor and the brand's logo and colour, which the payment page and receipts show. Under Settings, Billing, Subscriptions: retry failed payments for about three weeks with smart retries, then **leave the subscription as it is** and the invoice open. Voice ends it (modules/billing/service runbook). Turn on Stripe's emails for receipts; leave its emails about failed payments off, because Voice writes those.
2. **The key.** Developers, API keys, "Create restricted key", with **write** on Checkout Sessions, Coupons, Credit Notes, Customers, Customer portal, Invoices, Payment Intents, Payment Methods (read is enough), Prices, Products, Refunds and Subscriptions, and **read** on Disputes. Put it in `STRIPE_SECRET_KEY` on the edge and the runner.
3. **The webhook.** Developers, Webhooks, "Add endpoint": `https://<the edge>/hooks/billing/stripe`, API version `2026-12-16.endive`, with these events, and its signing secret in `STRIPE_WEBHOOK_SECRET`:
   - `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`
   - `invoice.created`, `invoice.paid`, `invoice.payment_failed`, `invoice.payment_action_required`, `invoice.voided`, `invoice.marked_uncollectible`
   - `customer.subscription.updated`, `customer.subscription.deleted`
   - `refund.created`, `refund.updated`, `refund.failed`
   - `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`
4. **Sales tax.** Only once the accountant says where to register: add the registrations in Stripe Tax, set the default tax category, then `STRIPE_TAX=on`. While it is off, no tax is added to any payment. Switched on when there are paid plans already, it needs one more step (below).
5. **Restart** the edge and the runner, and buy a pack with the test card `4242 4242 4242 4242`.

Prices need no setting up: each is made in Stripe the first time it is sold.

## Switch the sales tax on or off with paid plans running

A plan that is already paid for keeps the tax setting it was bought with until something about it changes. After setting `STRIPE_TAX` and restarting, have Voice send all of them again, in the Voice database:

```sql
-- as voice_billing_platform
update billing.subscriptions set terms_version = terms_version + 1
where provider = 'stripe' and status <> 'ended';
```

`payments wait …` counts them under `terms` until each is sent. Compare a few in Stripe afterwards: "Automatic tax" is on, except for customers whose address Stripe can't place, who pay no tax until they correct it.

## Refusals with `customer_tax_location_invalid`

Stripe can't tell the sales tax, because the customer's address is missing or not whole. Purchases on a page ask for it. A charge of the card on file (an upgrade, extra numbers, an automatic top-up) is refused: ask the customer to correct the address under "Manage card and receipts", then try again.

## Everything fails with `auth`

`STRIPE_SECRET_KEY` is not set, was deleted in Stripe, or is a restricted key without one of the permissions above; the message names the request that was refused.

## `quota`

The account can't take payments: it isn't activated, or Stripe restricted or closed it. Stripe's dashboard says what it wants. Nobody can buy until then; paid plans go on.

## Webhooks are refused

- "the webhook's signature doesn't match": `STRIPE_WEBHOOK_SECRET` is another endpoint's, or the test one in production. Copy the endpoint's own.
- "signed too long ago": the server's clock is wrong by minutes.

Nothing is lost meanwhile. Stripe tries each again for three days, and Voice's own job asks for what it expects.

## Replace the webhook's secret

In Stripe, roll the endpoint's secret and keep the old one valid for 24 hours. Stripe signs with both, so set the new one in `STRIPE_WEBHOOK_SECRET` within that time.

## "Stripe has … with another amount or period"

Somebody changed the catalog without a new version, or made a price in Stripe with our lookup key. A price never changes: give the item a new version in the catalog (modules/billing/service runbook), or archive the wrong price in Stripe and remove its lookup key.

## A refund or a change made in Stripe's dashboard

Voice sees it by its webhook, and an operator's page lists it. Make refunds in Voice all the same: only there do the credits go back too.

# Runbook: packages/adapters/billing-authorizenet

Authorize.net is the second payment provider. New purchases go to Stripe until an operator switches. Set it up with a sandbox account first (staging), then the same with the merchant account (production).

## Set it up

1. **The account.** A sandbox account from developer.authorize.net, or a merchant account from a bank or reseller that takes Canadian dollars and allows telecom services. An account takes one currency: put it in `AUTHORIZENET_CURRENCY` when it isn't `CAD`.
2. **What the account needs switched on.** The Customer Information Manager, which keeps the cards. Under Account, Settings: "Transaction Details API" enabled, and the email receipt to customers. Leave the fraud filters on: a payment they hold waits, and Voice follows what a person decides about it.
3. **The keys.** Account, Settings, "API Credentials & Keys": the API Login ID, a new Transaction Key and a new Signature Key. Put them in `AUTHORIZENET_API_LOGIN_ID`, `AUTHORIZENET_TRANSACTION_KEY` and `AUTHORIZENET_SIGNATURE_KEY`, on the edge and the runner.
4. **The mode.** `AUTHORIZENET_MODE` is `test` for a sandbox account, and `live` for the merchant account. The keys don't say which they are, and the wrong mode fails as `auth`.
5. **The webhook.** Account, Settings, "Webhooks", "Add endpoint": `https://<the edge>/hooks/billing/authorizenet`, active, with these events:
   - `net.authorize.payment.authcapture.created`, `net.authorize.payment.capture.created`, `net.authorize.payment.priorAuthCapture.created`
   - `net.authorize.payment.fraud.held`, `net.authorize.payment.fraud.approved`, `net.authorize.payment.fraud.declined`
   - `net.authorize.payment.refund.created`, `net.authorize.payment.void.created`
6. **Restart** the edge and the runner. Prepare it under the operator's vendors (`POST /v1/ops/vendors/payments/prepare` with `authorizenet`), which checks the keys and the currency.
7. **Try it** with a sandbox card such as `4007000000027`, and go through the list in QUESTIONS.md before real money.

## Everything fails with `auth`

The login ID or the transaction key is wrong, was replaced, or is of the other mode. A new Transaction Key ends the old one within 24 hours, or at once when that box is ticked.

## Webhooks are refused

"the webhook's signature doesn't match": `AUTHORIZENET_SIGNATURE_KEY` is not the account's present one. Making a new Signature Key ends the old one, at once or a day later. Nothing is lost meanwhile: Authorize.net tries again for some days and then switches the endpoint off, and Voice's own job asks for what it expects. Switch the endpoint on again when it was off.

## A customer disputes a payment

Authorize.net doesn't tell Voice. The bank that holds the merchant account writes to its owner, and answers go to the bank. When a dispute is lost, end the plan or take the pack's credits by hand (modules/billing/service runbook).

## A refund waits

Part of a payment can go back only once the bank has the payment: the evening it was made, or after a weekend. Voice asks again every few hours. A refund of the whole works at once.
Authorize.net pays back for 180 days. Later ones are refused, and the operator is told: pay those back another way.

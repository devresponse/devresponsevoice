# packages/adapters/billing-authorizenet

`@devresponse/voice-adapter-billing-authorizenet` (W4-BILL; [docs/design/billing-design.md](../../../docs/design/billing-design.md), section 6): Authorize.net, the second payment provider, as the contracts' `BillingProvider`, over its JSON API, registered under the ID `authorizenet`. It is a card gateway: it charges cards and keeps them, and that is all. So it shows the least a provider can do. `renewals` is null and `salesTax` is false: renewals and sales tax are the billing service's own work.

| Path | What |
| --- | --- |
| `src/index.ts` | The provider and `createAuthorizeNetBilling` |
| `src/client.ts` | One request to the API, its time limit, and what its message codes mean |
| `src/references.ts` | How our IDs travel: the invoice number, the end of the description, and the IDs of pages, voids and charges that were never made |
| `src/objects.ts` | The parts of its objects the adapter reads, and how they read as our records |
| `src/webhook.ts` | The signature, and which record each event is about |
| `src/env.ts` | `AUTHORIZENET_*` |
| `test/fake-authorizenet.ts` | An HTTP-level fake of the API, which also refuses fields that are out of the schema's order |
| `test/authorizenet.test.ts` | `billingProviderContract` against the fake, and the adapter's own tests |
| `QUESTIONS.md` | What the design left open, and the reading taken |

## What it does

- **A charge is a transaction.** It has no number of its own and no page for a receipt: Authorize.net emails one.
- **Our order's ID is the only guard against charging twice.** The API has no idempotency keys. Every sale carries an invoice number made from the order, and `charge` and `refund` look for that first. Two copies that ask at the same moment are stopped by the API's own rule: the same amount, card and invoice number within eight hours is refused as a duplicate.
- **`checkout`** is an Accept Hosted page, which opens by posting a form (`fields`) and works for 15 minutes. The same order gets a new page under the same ID until `expiresAt`. The page can't be closed. When nothing is due it is the page that only takes a card.
- **The card.** The page has a box to save the card, which the customer may leave empty. A plan can't renew without one, so the adapter then saves the card of the paid transaction itself. The card entered last is the one later charges use.
- **`refund`.** Before the day's payments have gone to the bank, a whole payment is taken back (`void_…`), and part of one has to wait, which answers null. After that it is a refund, on its way until the bank has it.
- **`giveUp`** makes no request for a refused charge: nothing at Authorize.net tries it again, and nobody can pay it there.
- **`webhook`** checks the signature over the raw body and answers which record to `read`. Its messages carry no signed time.
- Failures are `VendorError`s that carry its codes and no word of its messages. A declined card is no failure.

No card data reaches Voice: cards are typed on Authorize.net's pages alone.

## Settings

In `src/env.ts`, for the edge and the runner, never the parser. All optional, so every role starts without them. Until the login ID and the transaction key are set, `mode` is null and nothing can be bought. [runbook.md](runbook.md) sets an account up.

## Wiring

`apps/server/src/adapters.ts` registers it, second in the binding `payments` and at the level `coded`. An operator prepares it, which runs `check`, and then moves new purchases to it (modules/ops/failover).

## Testing

`bun test packages/adapters/billing-authorizenet` and `node toolchain/testing/src/run-node.ts packages/adapters/billing-authorizenet`. No key or network is needed. The fake is ours, written from Authorize.net's published API reference and the schema in its own package, so it can't tell whether the real API does the same: QUESTIONS.md lists what a sandbox account has to confirm.

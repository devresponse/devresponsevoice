# Questions: Authorize.net (W4-BILL)

Questions the design didn't answer while building the Authorize.net adapter, with the reading chosen (AGENTS.md rule 9). The facts are from its published API reference and support pages, and from the schema in its own npm package `authorizenet` 1.0.10, in December 2026. **None was tried on a real account.** Q10 lists what a sandbox account has to confirm before anybody pays there.

### Q1. Its own recurring billing, or ours?

**Reading.** Ours. Its recurring billing (ARB) can't change the length of a period, runs once a day and tells of a failed payment by a report. `renewals` is null, and the billing service charges the card on file by itself.

### Q2. How is a charge asked for twice safely?

There is no idempotency key. **Reading.** Three guards, in this order. The order's ID is in the invoice number (20 characters, so a hash of it) and in full at the end of the description, and `charge` looks for both among the customer's and the unsettled transactions before it asks. The request asks for the longest duplicate window, eight hours, in which the API refuses the same amount, card and invoice number. And the billing service never charges an order again when it doesn't know what became of it.

### Q3. How does a page know that it was paid?

The API can't read a page: only the transactions it made. **Reading.** The ID of a page is made of the order, the organization, the customer and its end, so `read` can look for the order's transaction. Before it calls a page expired, it also looks through the batches settled in that time.

### Q4. What if the customer doesn't save the card?

The page offers a box, and has no setting to tick it for them. **Reading.** A plan needs a card on file, as the page says in the item's description, so the adapter saves the card of a plan's paid transaction itself (`createCustomerProfileFromTransactionRequest`). A pack's card is saved only when the customer ticks the box.

### Q5. What is a purchase of nothing?

A plan with a code that takes everything off has nothing to charge, and the API refuses an amount of 0. **Reading.** The page then only takes a card (`/customer/addPayment`), and the order counts as paid once a card newer than the ones before is on file. A customer who enters a card that is on file already adds nothing, and the page stays open for them.

### Q6. Which card is charged?

**Reading.** The one with the highest ID, which is the one entered last. The API keeps a default card too, but its own pages don't always set it when a card is added.

### Q7. What does a refused charge leave behind?

**Reading.** Nothing that can be paid later: `payUrl` is null, and `giveUp` answers `void` without a request. When the customer has no card, no transaction exists at all, so the charge gets an ID of its own (`unmade_…`) that holds what was asked for.

### Q8. Money that goes back before the payment has settled

Until the day's payments go to the bank, a payment can only be taken back whole. **Reading.** A refund of the whole does that, and its record is `void_` and the payment's ID. For part of a payment, `refund` answers null, "not yet", and the caller asks again. The contract got that answer for this.

### Q9. What isn't there?

- **Disputes.** The API has none, so `read` answers null, and the bank writes to the account's owner (runbook.md).
- **A receipt's address and number.** Authorize.net emails the receipt.
- **A signed time on webhooks.** An old message can be sent again by whoever has seen one, and changes nothing, because a message only names what to read.

### Q10. What a sandbox account has to confirm

1. The page's description shows our text, and an order shorter than 255 characters passes with the brackets and the underscore in it.
2. The transactions of the hosted page appear in the customer's list when the box was not ticked. If not, the unsettled list and the batches find them.
3. A card can be saved from a page's transaction when the customer profile is on it already.
4. The page for cards only (`addPayment`) opens with the same token as `manage`.
5. `currencyCode` CAD is taken on the page and with a stored card.
6. `processingOptions.isStoredCredentials` is taken with a stored card. Card networks ask for it on charges the customer isn't there for.
7. The signature is made with the Signature Key as text.
8. A charge the issuer wants confirmed answers `1A` in `rawResponseCode`.

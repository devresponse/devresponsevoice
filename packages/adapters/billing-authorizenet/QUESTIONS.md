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
6. The marks for the card networks are taken with a stored card, and no charge is refused for them: `processingOptions.isStoredCredentials` for one the customer starts, `isSubsequentAuth` for an automatic top-up, and the setting `recurringBilling` for a renewal (Q11).
7. The signature is made with the Signature Key as text.
8. A charge the issuer wants confirmed answers `1A` in `rawResponseCode`.
9. A refund can be held for review, and what its `transactionStatus` is then.
10. An eleventh card answers `E00042`, also from a payment page's transaction.
11. Which reason codes a declined, an expired and an invalid card answer, and whether each has a `transId`.
12. What the same charge sent twice within the duplicate window answers.
13. A charge held for review reads right after it is approved, and after it is declined.
14. A void before settlement, a refund after it, and a part of a payment that isn't settled.
15. A renewal after the customer profile was deleted there: the plan is late and asks for a card.
16. A return address with `&` in it, and the signature and `eventDate` of a real webhook.
17. The nightly check over a settlement near midnight UTC.

### Q11. How are charges of a stored card marked?

Card networks want to hear who starts a charge. The API's page "Card on File" has a mark for each: `isStoredCredentials` when the customer does, `recurringBilling` for payments on a schedule, and `isSubsequentAuth` for others that an agreement allows. **Reading.** `ChargeRequest.startedBy` says which it is: an upgrade is the customer's, a renewal is on a schedule, and an automatic top-up is by agreement. The first payment's network ID, which the later ones have to name, isn't sent: with a customer profile the API adds it. Whether the hosted page marks the first payment of a series by itself isn't written anywhere.

### Q12. What if a customer has too many cards?

One profile holds ten cards. **Reading.** Only the newest is ever charged, so the oldest is deleted to make room when the page's payment has to be saved. Without that, a renewal would charge an older card than the customer paid with.

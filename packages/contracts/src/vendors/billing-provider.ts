// The payment provider (docs/design/billing-design.md, sections 6 and 9): Stripe live, Authorize.net
// second. "The provider does two things: charge a fixed amount, and tell us what happened. Everything
// else is ours": tiers, prices, credits, trials and codes never live at the provider, so it can be
// switched. What a provider can't do by itself (`renewals`, `salesTax`), our own jobs do.
//
// - A sale is named by our order: the provider carries `orderId` and answers it with the payment, and
//   the same order never charges twice.
// - A webhook is only a hint. `webhook` checks its signature and says which record to look at; `read`
//   asks the provider for that record as it is now. So a message that is late, repeated or out of order
//   changes nothing, no personal details are stored with it, and a job that asks by itself, because no
//   message came, uses the same path.
// - Amounts are before sales tax unless a name says otherwise.
//
// The binding `payments` names the provider of new purchases, and only an operator moves it. Work on a
// subscription or a payment uses the provider that holds it (AdapterLookup.adapter).

import { z } from 'zod';
import type { Money, OrgId } from '../common.ts';

export const BillingProviderIdSchema = z.enum(['stripe', 'authorizenet']);
export type BillingProviderId = z.infer<typeof BillingProviderIdSchema>;

/** 14.5; docs/design/billing-design.md, section 5. */
export const BillingAccountStateSchema = z.enum(['free', 'trial', 'managed', 'active', 'past_due', 'canceled']);
export type BillingAccountState = z.infer<typeof BillingAccountStateSchema>;

export const BillingIntervalSchema = z.enum(['month', 'year']);
export type BillingInterval = z.infer<typeof BillingIntervalSchema>;

/** Whether the provider's keys move real money. */
export const BillingProviderModeSchema = z.enum(['test', 'live']);
export type BillingProviderMode = z.infer<typeof BillingProviderModeSchema>;

// What is sold ----------------------------------------------------------------------------------------

/**
 * A price or a pack of our catalog, as a provider sells it. A version's amount never changes, so a
 * provider that keeps a catalog of its own keeps one entry per `id`.
 */
export interface SoldItem {
  /** key@version, such as `starter-month-cad@1`. */
  id: string;
  /** What the payment page and the receipt call it, such as `Starter`. */
  name: string;
  /** Null: paid once. */
  interval: BillingInterval | null;
  amount: Money;
}

export interface SoldLine {
  item: SoldItem;
  quantity: number;
}

/** What a promo code takes off the payments of a subscription, or off a pack. */
export interface SaleDiscount {
  /** Ours. A subscription that has the discount with this ID keeps it as it is. */
  id: string;
  /** What the receipt calls it. */
  name: string;
  off: { percent: number } | { amount: Money };
  /** For how many of a subscription's monthly payments, the next one included; null for every payment. */
  payments: number | null;
}

/** What `syncCatalog` found or did about one item; an item that is right as it is isn't listed. */
export interface CatalogChange {
  itemId: string;
  /** `differs`: the provider has it with another amount, which nothing repairs: it is never sold. */
  action: 'create' | 'retire' | 'differs';
  detail: string;
}

export interface CheckoutRequest {
  /** Our order. The provider answers it with the payment; the same order gets the same page again. */
  orderId: string;
  orgId: OrgId;
  /** From `saveCustomer`. */
  customerId: string;
  /** Items paid each month or year start a subscription at a provider with `renewals`. */
  lines: readonly SoldLine[];
  discount: SaleDiscount | null;
  /** Null at a provider with `salesTax`, which adds it itself. */
  tax: Money | null;
  /** Whether a one-off purchase keeps the card for later charges. A subscription always does. */
  keepCard: boolean;
  /** Where the customer goes after paying, and after giving up. Neither says anything about the payment. */
  returnUrl: string;
  cancelUrl: string;
  /** When the page stops taking the payment: 30 minutes to a day from now. */
  expiresAt: Date;
}

/** A page that takes a card and no money; see CheckoutRequest for each field. */
export type CardPageRequest = Pick<
  CheckoutRequest,
  'orderId' | 'orgId' | 'customerId' | 'returnUrl' | 'cancelUrl' | 'expiresAt'
>;

/**
 * A page of the provider's. With `fields`, it is opened by posting them as a form; such a page may work for
 * minutes only, so it is asked for again each time somebody goes there.
 */
export interface ProviderPage {
  url: string;
  fields: Readonly<Record<string, string>> | null;
}

export interface CheckoutPage extends ProviderPage {
  checkoutId: string;
}

export interface ChargeRequest {
  /** Our order; the same order is charged once. One that was only begun may be finished when it is asked again. */
  orderId: string;
  orgId: OrgId;
  customerId: string;
  /** What the receipt says, such as `Pro instead of Starter`. */
  description: string;
  amount: Money;
  /** Null at a provider with `salesTax`. */
  tax: Money | null;
  /**
   * Who starts it, which card networks want to hear: the customer, just now; a `renewal` on its date; or
   * another charge that an `agreement` with the customer allows, such as an automatic top-up.
   */
  startedBy: 'customer' | 'renewal' | 'agreement';
}

export interface RefundRequest {
  /** Our refund; the same refund is paid once. */
  refundId: string;
  chargeId: string;
  /** What goes back, before tax: no more than what is left of the charge. The tax on it goes back too. */
  amount: Money;
  /** Null at a provider with `salesTax`. */
  tax: Money | null;
  /** What the credit note says. */
  reason: string;
}

// What the provider holds -------------------------------------------------------------------------------

export const PROVIDER_RECORD_KINDS = ['checkout', 'charge', 'subscription', 'refund', 'dispute'] as const;
export const ProviderRecordKindSchema = z.enum(PROVIDER_RECORD_KINDS);
export type ProviderRecordKind = z.infer<typeof ProviderRecordKindSchema>;

/** One record at the provider, by the provider's own ID. */
export interface ProviderRef {
  kind: ProviderRecordKind;
  id: string;
}

export interface CheckoutRecord {
  kind: 'checkout';
  id: string;
  orderId: string | null;
  orgId: OrgId | null;
  /** `paid`: the money is there, or nothing was due. `open` also while a slow payment is on its way. */
  status: 'open' | 'paid' | 'expired';
  customerId: string | null;
  /** What it charged; null until then. When nothing was due, some providers have a charge of nothing. */
  chargeId: string | null;
  /** The subscription it started, at a provider with `renewals`. */
  subscriptionId: string | null;
}

export interface ChargeRecord {
  kind: 'charge';
  id: string;
  orgId: OrgId | null;
  /** The order it is for; null for a renewal. */
  orderId: string | null;
  /** The subscription whose period it pays, at a provider with `renewals`. */
  subscriptionId: string | null;
  customerId: string | null;
  /**
   * - `draft`: a `charge` of ours that was begun, and whose card was never tried. The provider does nothing
   *   about it by itself: `charge` with the same order may finish it, and `giveUp` always drops it.
   * - `waiting`: not tried yet, such as a renewal the provider announced, or held for a person to look at.
   * - `failed`: tried and refused; `retryAt` when the provider tries again.
   * - `void`: given up, by us or by the provider.
   */
  status: 'draft' | 'waiting' | 'paid' | 'failed' | 'void';
  /** Before tax, less any discount. */
  amount: Money;
  tax: Money;
  /** What refunds and disputes name; null until a payment was tried. */
  paymentId: string | null;
  /** Why it was refused: `card` for the card, `confirm` when the bank wants its holder to confirm it. */
  failure: 'card' | 'confirm' | null;
  retryAt: Date | null;
  /** Where the customer pays it by hand while it isn't paid. */
  payUrl: string | null;
  /** The receipt's number and page. */
  number: string | null;
  receiptUrl: string | null;
  /** What a subscription's charge pays for; null for any other. */
  period: { start: Date; end: Date } | null;
  createdAt: Date;
  paidAt: Date | null;
}

export interface SubscriptionRecord {
  kind: 'subscription';
  id: string;
  orgId: OrgId | null;
  /** The order that started it. */
  orderId: string | null;
  customerId: string;
  /** `late`: its last charge isn't paid. */
  status: 'active' | 'late' | 'ended';
  /** What the next renewal charges. */
  lines: ReadonlyArray<{ itemId: string | null; quantity: number }>;
  period: { start: Date; end: Date };
  /** It ends at the period's end instead of renewing. */
  cancels: boolean;
  paused: boolean;
  endedAt: Date | null;
  /** Its newest charge, for a look that no message asked for; null before the first. */
  lastChargeId: string | null;
}

export interface RefundRecord {
  kind: 'refund';
  id: string;
  /** Ours; null for one made at the provider by hand, and where the provider keeps no note on it. */
  refundId: string | null;
  paymentId: string | null;
  status: 'waiting' | 'paid' | 'failed';
  /** With the tax that went back. */
  total: Money;
  createdAt: Date;
}

export interface DisputeRecord {
  kind: 'dispute';
  id: string;
  paymentId: string | null;
  /** `won`: the payment stays. A question from the bank that takes no money is `open`, then `won`. */
  status: 'open' | 'won' | 'lost';
  /** With tax. */
  total: Money;
  createdAt: Date;
}

export type ProviderRecord = CheckoutRecord | ChargeRecord | SubscriptionRecord | RefundRecord | DisputeRecord;

/** A webhook, checked: something about this record changed. */
export interface ProviderMessage {
  /** The provider's ID of the message, which is the same when it sends it again. */
  id: string;
  /** What the provider calls it, for the operator's pages. */
  type: string;
  occurredAt: Date;
  about: ProviderRef;
}

// The interface -----------------------------------------------------------------------------------------

/** What a subscription does at the end of its paid period, and from then on. */
export interface RenewalTerms {
  /** What it charges next. Changing it charges nothing now and keeps the renewal date. */
  lines: readonly SoldLine[];
  /** End then, instead of renewing. */
  cancel: boolean;
  /** Charge nothing until this is false again. */
  paused: boolean;
  /**
   * What comes off the next payments; null for nothing, also when a discount was on it until now. A
   * provider may count months where this counts payments, so the terms are set again after each renewal
   * that has a discount.
   */
  discount: SaleDiscount | null;
}

/** Subscriptions the provider renews by itself. */
export interface ProviderRenewals {
  /**
   * Makes the subscription's next renewal as `terms` say, whatever they were: the same terms twice change
   * nothing, and an earlier choice is dropped. Nothing is charged or credited now, also when the next
   * period is of another length.
   */
  set(subscriptionId: string, terms: RenewalTerms): Promise<SubscriptionRecord>;
  /**
   * Ends it now, and gives up what it still owes. Gives no money back: `refund` does. One that has ended
   * already stays as it is.
   */
  end(subscriptionId: string): Promise<void>;
  /**
   * Tries a renewal's charge that is `waiting` now, instead of when the provider would have. Anything else,
   * a `draft` of ours too, stays as it is.
   */
  collect(chargeId: string): Promise<ChargeRecord>;
}

export interface BillingProvider {
  readonly id: BillingProviderId;
  /** Null until its keys are set: then every method fails as `auth` and nothing can be bought. */
  readonly mode: BillingProviderMode | null;
  /** Whether it works out and adds the sales tax. When false, the caller gives the tax of each charge. */
  readonly salesTax: boolean;
  /** Null when the provider can't renew subscriptions: our own jobs `charge` each period instead. */
  readonly renewals: ProviderRenewals | null;

  /**
   * Compares the provider's catalog with ours, and without `dryRun` makes it follow: what is missing is
   * created, and what isn't in `items` any more is taken off sale. A provider with no catalog of its own
   * answers no changes. Selling an item the provider doesn't have yet creates it too.
   */
  syncCatalog(items: readonly SoldItem[], options: { dryRun: boolean }): Promise<CatalogChange[]>;

  /** Keeps the customer's name and address for receipts, creating the customer when `customerId` is null. */
  saveCustomer(customer: { customerId: string | null; orgId: OrgId; name: string; email: string }): Promise<string>;

  /** A page of the provider's where the customer enters the card and pays. No card data ever reaches us. */
  checkout(request: CheckoutRequest): Promise<CheckoutPage>;

  /**
   * A page where the customer enters the card that every later charge uses, and pays nothing: how a
   * subscriber comes over from another provider. Its record is a checkout, `paid` once the card is on file,
   * with no charge and no subscription.
   */
  cardPage(request: CardPageRequest): Promise<CheckoutPage>;

  /**
   * Closes a page nobody paid on, so it can't be paid any more: another purchase took its place. One that
   * is paid or expired stays as it is, and a provider that can't close a page leaves it to expire.
   */
  closeCheckout(checkoutId: string): Promise<void>;

  /**
   * Charges the customer's saved card now, with nobody present. A refused charge isn't an error: it comes
   * back `failed`, with `payUrl` where the customer can pay it by hand. No card on file is `failed` too.
   */
  charge(request: ChargeRequest): Promise<ChargeRecord>;

  /** Gives up a charge that isn't paid, so nobody can pay it any more: `void`. A paid one stays paid. */
  giveUp(chargeId: string): Promise<ChargeRecord>;

  /**
   * Pays back a charge, or part of it. Null when the provider can't yet, such as part of a payment the bank
   * hasn't had: nothing was asked, and the same request later is.
   */
  refund(request: RefundRequest): Promise<RefundRecord | null>;

  /** A page of the provider's where the customer changes the card and finds receipts, and nothing else. */
  customerPage(input: { customerId: string; returnUrl: string }): Promise<ProviderPage>;

  /** The record as it is now; null when the provider has none with this ID. */
  read(ref: ProviderRef): Promise<ProviderRecord | null>;

  /** Every charge created in the time from `from` until before `to`, whatever became of it. */
  charges(from: Date, to: Date): Promise<ChargeRecord[]>;

  /**
   * Checks a webhook's signature with the provider's signing secret and says which records it is about; a
   * message about anything else is none. Throws on a bad signature, when no secret is set (never a check
   * with an empty key), and when the time the provider signed is more than
   * INBOUND_WEBHOOKS.REPLAY_WINDOW_MS from now, where it signs one.
   */
  webhook(request: Request): Promise<ProviderMessage[]>;

  /** A read-only API check (13.4). Throws a VendorError. */
  check(): Promise<void>;
}

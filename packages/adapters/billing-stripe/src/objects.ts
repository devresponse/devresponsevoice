// The parts of Stripe's objects this adapter reads (API reference, version STRIPE_VERSION), and how they
// read as the contracts' records. A field that names another object holds its ID unless the request
// asked for the object itself (`expand`).

import type {
  ChargeRecord,
  CheckoutRecord,
  DisputeRecord,
  Money,
  RefundRecord,
  SubscriptionRecord,
} from '@devresponse/voice-contracts';

type Metadata = Readonly<Record<string, string>> | null;
export type Ref<T extends { id: string }> = string | T | null | undefined;

export interface StripeList<T> {
  data: T[];
  has_more?: boolean;
}

export interface StripePrice {
  id: string;
  active: boolean;
  currency: string;
  lookup_key: string | null;
  metadata: Metadata;
  unit_amount: number | null;
  recurring: { interval: string; interval_count: number } | null;
}

export interface StripeCustomer {
  id: string;
  invoice_settings?: { default_payment_method: Ref<{ id: string }> };
}

export interface StripeSession {
  id: string;
  status: string | null;
  payment_status: string;
  url: string | null;
  amount_total: number | null;
  customer: Ref<{ id: string }>;
  invoice: Ref<{ id: string }>;
  subscription: Ref<{ id: string }>;
  metadata: Metadata;
}

interface PaymentIntent {
  id: string;
  status?: string;
  last_payment_error?: { code?: string; decline_code?: string } | null;
}

export interface StripeInvoice {
  id: string;
  status: string | null;
  attempted: boolean;
  billing_reason: string | null;
  created: number;
  currency: string;
  customer: Ref<{ id: string }>;
  hosted_invoice_url?: string | null;
  metadata: Metadata;
  next_payment_attempt: number | null;
  number: string | null;
  parent: { subscription_details: { metadata: Metadata; subscription: Ref<{ id: string }> } | null } | null;
  payments?: StripeList<{ status: string; payment: { payment_intent?: Ref<PaymentIntent> } }>;
  status_transitions: { paid_at: number | null };
  total: number;
  total_excluding_tax: number | null;
  lines: StripeList<StripeInvoiceLine>;
}

export interface StripeInvoiceLine {
  id: string;
  amount: number;
  discount_amounts: ReadonlyArray<{ amount: number }> | null;
  parent: { type: string } | null;
  period: { start: number; end: number };
}

export interface StripeDiscount {
  id: string;
  /** When a discount for some months ends; null for one that is for a payment or for good. */
  end: number | null;
  source: { coupon: Ref<{ id: string }> };
}

export interface StripeSubscription {
  id: string;
  status: string;
  automatic_tax: { enabled: boolean };
  cancel_at_period_end: boolean;
  customer: Ref<{ id: string }>;
  default_payment_method: Ref<{ id: string }>;
  /** Only their IDs, unless asked for. */
  discounts?: Array<string | StripeDiscount>;
  ended_at: number | null;
  items: StripeList<{
    id: string;
    current_period_start: number;
    current_period_end: number;
    price: StripePrice;
    quantity?: number;
  }>;
  latest_invoice?: Ref<{ id: string }>;
  metadata: Metadata;
  pause_collection: { behavior: string } | null;
}

export interface StripeRefund {
  id: string;
  amount: number;
  created: number;
  currency: string;
  metadata: Metadata;
  payment_intent: Ref<{ id: string }>;
  status: string | null;
}

export interface StripeCreditNote {
  id: string;
  metadata: Metadata;
  status: string;
  total: number;
  total_excluding_tax: number | null;
  /** `amount` is before any discount. */
  lines: StripeList<{ invoice_line_item: string | null; amount: number }>;
}

export interface StripeDispute {
  id: string;
  amount: number;
  created: number;
  currency: string;
  payment_intent: Ref<{ id: string }>;
  status: string;
}

/** The names of what we write on Stripe's objects. */
export const META = {
  org: 'voice_org',
  order: 'voice_order',
  refund: 'voice_refund',
  item: 'voice_item',
  discount: 'voice_discount',
} as const;

export const idOf = <T extends { id: string }>(ref: Ref<T>): string | null =>
  ref == null ? null : typeof ref === 'string' ? ref : ref.id;

const at = (seconds: number): Date => new Date(seconds * 1_000);
const orNull = (seconds: number | null | undefined): Date | null => (seconds == null ? null : at(seconds));
const money = (amountMinor: number, currency: string): Money =>
  ({ amountMinor, currency: currency.toUpperCase() }) as Money;

export function checkoutRecord(session: StripeSession): CheckoutRecord {
  const chargeId = idOf(session.invoice);
  // Stripe writes the invoice of a one-off payment just after it: until it is there, the payment is
  // still on its way.
  const settled =
    session.payment_status === 'no_payment_required' ||
    (session.payment_status === 'paid' && (chargeId !== null || session.amount_total === 0));
  return {
    kind: 'checkout',
    id: session.id,
    orderId: session.metadata?.[META.order] ?? null,
    orgId: session.metadata?.[META.org] ?? null,
    status: session.status === 'expired' ? 'expired' : session.status === 'complete' && settled ? 'paid' : 'open',
    customerId: idOf(session.customer),
    chargeId: settled ? chargeId : null,
    subscriptionId: idOf(session.subscription),
  };
}

export function chargeRecord(invoice: StripeInvoice): ChargeRecord {
  const { currency } = invoice;
  const subscription = invoice.parent?.subscription_details ?? null;
  // A subscription's first invoice is our order's; every later one is a renewal.
  const orderId =
    invoice.metadata?.[META.order] ??
    (invoice.billing_reason === 'subscription_create' ? subscription?.metadata?.[META.order] : undefined) ??
    null;
  const amount = invoice.total_excluding_tax ?? invoice.total;
  const status = chargeStatus(invoice, subscription !== null);
  const intent = paymentIntentOf(invoice);
  return {
    kind: 'charge',
    id: invoice.id,
    orgId: invoice.metadata?.[META.org] ?? subscription?.metadata?.[META.org] ?? null,
    orderId,
    subscriptionId: idOf(subscription?.subscription),
    customerId: idOf(invoice.customer),
    status,
    amount: money(amount, currency),
    tax: money(invoice.total - amount, currency),
    paymentId: idOf(intent),
    failure: status === 'failed' ? failureOf(intent) : null,
    retryAt: status === 'failed' ? orNull(invoice.next_payment_attempt) : null,
    payUrl: status === 'failed' ? (invoice.hosted_invoice_url ?? null) : null,
    number: invoice.number,
    receiptUrl: invoice.hosted_invoice_url ?? null,
    period: subscription === null ? null : periodOf(invoice),
    createdAt: at(invoice.created),
    paidAt: status === 'paid' ? (orNull(invoice.status_transitions.paid_at) ?? at(invoice.created)) : null,
  };
}

function chargeStatus(invoice: StripeInvoice, renews: boolean): ChargeRecord['status'] {
  // Stripe tries a renewal by itself. One of ours is tried by `charge` alone.
  const untried = renews ? 'waiting' : 'draft';
  switch (invoice.status) {
    case 'paid':
      return 'paid';
    case 'void':
    case 'uncollectible':
      return 'void';
    case 'draft':
      return untried;
    default:
      return invoice.attempted || wasRefused(paymentIntentOf(invoice)) ? 'failed' : untried;
  }
}

/** The payment says it before the invoice does. */
const wasRefused = (intent: Ref<PaymentIntent>): boolean =>
  intent != null &&
  typeof intent !== 'string' &&
  (intent.status === 'requires_action' || intent.last_payment_error != null);

/** The payment that paid it, or else the last one tried. */
function paymentIntentOf(invoice: StripeInvoice): Ref<PaymentIntent> {
  const payments = invoice.payments?.data ?? [];
  const paid = payments.find((payment) => payment.status === 'paid') ?? payments[0];
  return paid?.payment.payment_intent;
}

function failureOf(intent: Ref<PaymentIntent>): 'card' | 'confirm' {
  if (intent == null || typeof intent === 'string') return 'card';
  const error = intent.last_payment_error;
  const asks = intent.status === 'requires_action' || error?.code === 'authentication_required';
  return asks || error?.decline_code === 'authentication_required' ? 'confirm' : 'card';
}

/** What the subscription's lines pay for: the longest of their periods. */
function periodOf(invoice: StripeInvoice): ChargeRecord['period'] {
  const lines = invoice.lines.data.filter((line) => line.parent?.type === 'subscription_item_details');
  const of = (lines.length > 0 ? lines : invoice.lines.data).map((line) => line.period);
  if (of.length === 0) return null;
  const latest = of.reduce((a, b) => (b.end > a.end ? b : a));
  return { start: at(latest.start), end: at(latest.end) };
}

export function subscriptionRecord(subscription: StripeSubscription): SubscriptionRecord {
  const items = subscription.items.data;
  const period = {
    start: at(Math.min(...items.map((item) => item.current_period_start))),
    end: at(Math.max(...items.map((item) => item.current_period_end))),
  };
  return {
    kind: 'subscription',
    id: subscription.id,
    orgId: subscription.metadata?.[META.org] ?? null,
    orderId: subscription.metadata?.[META.order] ?? null,
    customerId: idOf(subscription.customer) ?? '',
    status: hasEnded(subscription) ? 'ended' : isLate(subscription) ? 'late' : 'active',
    lines: items.map((item) => ({ itemId: item.price.lookup_key, quantity: item.quantity ?? 1 })),
    period,
    cancels: subscription.cancel_at_period_end,
    paused: subscription.pause_collection !== null,
    endedAt: orNull(subscription.ended_at),
    lastChargeId: idOf(subscription.latest_invoice),
  };
}

export const hasEnded = ({ status }: StripeSubscription): boolean =>
  status === 'canceled' || status === 'incomplete_expired';
const isLate = ({ status }: StripeSubscription): boolean =>
  status === 'past_due' || status === 'unpaid' || status === 'incomplete';

export function refundRecord(refund: StripeRefund): RefundRecord {
  return {
    kind: 'refund',
    id: refund.id,
    refundId: refund.metadata?.[META.refund] ?? null,
    paymentId: idOf(refund.payment_intent),
    status:
      refund.status === 'succeeded'
        ? 'paid'
        : refund.status === 'failed' || refund.status === 'canceled'
          ? 'failed'
          : 'waiting',
    total: money(refund.amount, refund.currency),
    createdAt: at(refund.created),
  };
}

export function disputeRecord(dispute: StripeDispute): DisputeRecord {
  const { status } = dispute;
  return {
    kind: 'dispute',
    id: dispute.id,
    paymentId: idOf(dispute.payment_intent),
    // `warning_closed` and `prevented` took no money, or gave it back.
    status:
      status === 'lost'
        ? 'lost'
        : status === 'won' || status === 'warning_closed' || status === 'prevented'
          ? 'won'
          : 'open',
    total: money(dispute.amount, dispute.currency),
    createdAt: at(dispute.created),
  };
}

// A BillingProvider in memory (docs/design/billing-design.md, section 6): checkout pages, charges to a
// saved card, subscriptions that renew by themselves, refunds, disputes and signed webhooks. As `stripe`
// it renews and adds sales tax. As `authorizenet` it does neither, so our own jobs must; its pages are
// opened with a form, a refused charge can't be paid by hand, and part of a payment goes back only once
// the bank has it (`settle`). Deterministic: IDs come from counters and times from the clock option;
// nothing is sent anywhere.
//
// Its webhooks use a fake signature: the header FAKE_BILLING_SIGNATURE_HEADER holds `t=<t>,v1=<mac>`,
// where <t> is when the provider signed, in whole seconds since the Unix epoch, and <mac> the lowercase
// hex HMAC-SHA256 of `<t>.` followed by the raw body, keyed with the secret. The body is JSON
// `{ "messages": [{ id, type, occurredAt, about: { kind, id } }] }`; a message about a kind of record the
// contract doesn't know is skipped, as providers send many.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { Money, OrgId } from '../common.ts';
import { INBOUND_WEBHOOKS } from '../constants.ts';
import type { BillingProviderDriver, CardAnswer, ProviderCatalogEntry } from '../suites/billing-provider.ts';
import type {
  BillingInterval,
  BillingProvider,
  BillingProviderId,
  BillingProviderMode,
  CardPageRequest,
  CatalogChange,
  ChargeRecord,
  ChargeRequest,
  CheckoutPage,
  CheckoutRecord,
  CheckoutRequest,
  DisputeRecord,
  ProviderMessage,
  ProviderPage,
  ProviderRecord,
  ProviderRecordKind,
  ProviderRef,
  ProviderRenewals,
  RefundRecord,
  RefundRequest,
  RenewalTerms,
  SaleDiscount,
  SoldItem,
  SoldLine,
  SubscriptionRecord,
} from '../vendors/billing-provider.ts';
import { ProviderRecordKindSchema } from '../vendors/billing-provider.ts';
import { VendorError, type VendorFailureKind } from '../vendors/errors.ts';

/** The header of the fake webhook signature: `t=<seconds since the epoch>,v1=<lowercase hex HMAC-SHA256>`. */
export const FAKE_BILLING_SIGNATURE_HEADER = 'fake-billing-signature';
/** The secret it signs with unless it is given another. */
export const FAKE_BILLING_WEBHOOK_SECRET = 'fake-billing-webhook-secret';
/** The sales tax the fake adds as a provider with `salesTax`: Ontario's 13%. */
export const FAKE_BILLING_TAX_PERCENT = 13;

const PAGES = 'https://pay.example.com';

export interface FakeBillingProviderOptions {
  /** The provider it stands for. Default `stripe`. */
  id?: BillingProviderId;
  /** Default `test`; null for one whose keys aren't set. */
  mode?: BillingProviderMode | null;
  /** Whether it renews subscriptions and adds sales tax by itself. Default: as `id` does. */
  renewals?: boolean;
  salesTax?: boolean;
  /** Default FAKE_BILLING_WEBHOOK_SECRET; null for none set. */
  webhookSecret?: string | null;
  /** Default: stopped at 2026-01-01T00:00:00Z. */
  now?: () => Date;
}

interface Customer {
  orgId: OrgId;
  name: string;
  email: string;
  /** Whether a card is kept for later charges. */
  card: boolean;
}

interface Subscription extends Omit<SubscriptionRecord, 'lines'> {
  sold: SoldLine[];
  /** Its `payments` are those that are left. */
  discount: SaleDiscount | null;
  /** The day of the month it started on, which a short month doesn't move. */
  anchor: Date;
}

interface Checkout extends CheckoutRecord {
  request: CheckoutRequest;
}

const MessageSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  occurredAt: z.coerce.date(),
  about: z.object({ kind: z.string(), id: z.string().min(1) }),
});
const BodySchema = z.object({ messages: z.array(MessageSchema) });

export class FakeBillingProvider implements BillingProvider, BillingProviderDriver {
  readonly id: BillingProviderId;
  readonly mode: BillingProviderMode | null;
  readonly salesTax: boolean;
  readonly renewals: ProviderRenewals | null;
  readonly #secret: string | null;
  readonly #now: () => Date;
  readonly #catalog = new Map<string, ProviderCatalogEntry>();
  readonly #customers = new Map<string, Customer>();
  readonly #checkouts = new Map<string, Checkout>();
  readonly #charges = new Map<string, ChargeRecord>();
  readonly #subscriptions = new Map<string, Subscription>();
  readonly #refunds = new Map<string, RefundRecord>();
  readonly #disputes = new Map<string, DisputeRecord>();
  /** The payments the bank has. */
  readonly #settled = new Set<string>();
  #messages: ProviderMessage[] = [];
  #failures: VendorFailureKind[] = [];
  #breaksOff = 0;
  #card: CardAnswer = 'paid';
  #count = 0;

  constructor(options: FakeBillingProviderOptions = {}) {
    this.id = options.id ?? 'stripe';
    this.mode = options.mode === undefined ? 'test' : options.mode;
    this.salesTax = options.salesTax ?? this.id === 'stripe';
    this.#secret = options.webhookSecret === undefined ? FAKE_BILLING_WEBHOOK_SECRET : options.webhookSecret;
    this.#now = options.now ?? (() => new Date('2026-01-01T00:00:00Z'));
    const renews = options.renewals ?? this.id === 'stripe';
    this.renewals = renews
      ? {
          set: async (id, terms) => this.#setRenewal(id, terms),
          end: async (id) => this.#end(id),
          collect: async (id) => this.#collect(id),
        }
      : null;
  }

  // The interface ----------------------------------------------------------------------------------------

  async syncCatalog(items: readonly SoldItem[], options: { dryRun: boolean }): Promise<CatalogChange[]> {
    this.#start();
    const changes: CatalogChange[] = [];
    for (const item of items) {
      const entry = this.#catalog.get(item.id);
      if (entry === undefined || !entry.onSale) {
        changes.push({ itemId: item.id, action: 'create', detail: item.name });
        if (!options.dryRun) this.#sell(item);
      } else if (!sameMoney(entry.amount, item.amount) || entry.interval !== item.interval) {
        changes.push({ itemId: item.id, action: 'differs', detail: 'the provider has another amount' });
      }
    }
    for (const entry of this.#catalog.values()) {
      if (!entry.onSale || items.some((item) => item.id === entry.itemId)) continue;
      changes.push({ itemId: entry.itemId, action: 'retire', detail: 'not on sale any more' });
      if (!options.dryRun) entry.onSale = false;
    }
    return changes;
  }

  async saveCustomer(input: { customerId: string | null; orgId: OrgId; name: string; email: string }): Promise<string> {
    this.#start();
    const { orgId, name, email } = input;
    if (input.customerId !== null) {
      Object.assign(this.#customer(input.customerId), { name, email });
      return input.customerId;
    }
    const id = this.#newId('cus');
    this.#customers.set(id, { orgId, name, email, card: false });
    return id;
  }

  async checkout(request: CheckoutRequest): Promise<CheckoutPage> {
    if (request.lines.length === 0) throw this.#error('invalid_request', 'nothing to sell');
    if (this.salesTax !== (request.tax === null)) throw this.#error('invalid_request', 'who works out the tax?');
    return this.#open(request);
  }

  #open(request: CheckoutRequest): CheckoutPage {
    this.#start();
    this.#customer(request.customerId);
    for (const { item } of request.lines) this.#sell(item);
    const earlier = [...this.#checkouts.values()].find((checkout) => checkout.orderId === request.orderId);
    const id = earlier?.id ?? this.#newId('checkout');
    if (earlier === undefined) {
      this.#checkouts.set(id, {
        kind: 'checkout',
        id,
        orderId: request.orderId,
        orgId: request.orgId,
        status: 'open',
        customerId: request.customerId,
        chargeId: null,
        subscriptionId: null,
        request,
      });
    }
    return { checkoutId: id, ...this.#page(`checkout/${id}`) };
  }

  async cardPage(request: CardPageRequest): Promise<CheckoutPage> {
    const nothing = { amountMinor: 0, currency: 'CAD' };
    return this.#open({ ...request, lines: [], discount: null, tax: nothing, keepCard: true });
  }

  async closeCheckout(checkoutId: string): Promise<void> {
    this.#start();
    const checkout = this.#found(this.#checkouts.get(checkoutId), 'checkout');
    if (checkout.status === 'open') this.expire(checkoutId);
  }

  async giveUp(chargeId: string): Promise<ChargeRecord> {
    this.#start();
    const charge = this.#found(this.#charges.get(chargeId), 'charge');
    if (charge.status === 'draft') {
      this.#charges.delete(chargeId);
      return { ...charge, status: 'void' };
    }
    if (charge.status !== 'paid' && charge.status !== 'void') this.#void(charge);
    return { ...charge };
  }

  async charge(request: ChargeRequest): Promise<ChargeRecord> {
    this.#start();
    const customer = this.#customer(request.customerId);
    if (this.salesTax !== (request.tax === null)) throw this.#error('invalid_request', 'who works out the tax?');
    const earlier = [...this.#charges.values()].find((charge) => charge.orderId === request.orderId);
    if (earlier !== undefined && earlier.status !== 'draft') return { ...earlier };
    const { customerId, amount, tax, orderId } = request;
    const charge = earlier ?? this.#newCharge(customerId, amount, tax, { orderId });
    if (this.#breaksOff > 0) {
      this.#breaksOff -= 1;
      this.#tell('charge', charge.id);
      throw this.#error('unavailable', 'the charge was begun and not made');
    }
    return this.#try(charge, customer.card ? this.#card : 'card');
  }

  async refund(request: RefundRequest): Promise<RefundRecord | null> {
    this.#start();
    const earlier = this.#refunds.get(`re_${request.refundId}`);
    if (earlier !== undefined) return { ...earlier };
    const charge = this.#found(this.#charges.get(request.chargeId), 'charge');
    if (charge.status !== 'paid') throw this.#error('invalid_request', 'the charge was never paid');
    const tax = this.salesTax
      ? Math.round((charge.tax.amountMinor * request.amount.amountMinor) / Math.max(1, charge.amount.amountMinor))
      : (request.tax?.amountMinor ?? 0);
    const back = request.amount.amountMinor + tax;
    const before = [...this.#refunds.values()]
      .filter((refund) => refund.paymentId === charge.paymentId)
      .reduce((sum, refund) => sum + refund.total.amountMinor, 0);
    if (before + back > charge.amount.amountMinor + charge.tax.amountMinor) {
      throw this.#error('invalid_request', 'more than the charge has left');
    }
    const whole = back === charge.amount.amountMinor + charge.tax.amountMinor;
    if (this.id === 'authorizenet' && !whole && !this.#settled.has(charge.id)) return null;
    const record: RefundRecord = {
      kind: 'refund',
      id: `re_${request.refundId}`,
      refundId: request.refundId,
      paymentId: charge.paymentId,
      status: 'paid',
      total: { ...request.amount, amountMinor: back },
      createdAt: this.#now(),
    };
    this.#refunds.set(record.id, record);
    this.#tell('refund', record.id);
    return { ...record };
  }

  async customerPage(input: { customerId: string; returnUrl: string }): Promise<ProviderPage> {
    this.#start();
    this.#customer(input.customerId);
    return this.#page(`customer/${input.customerId}`);
  }

  async read(ref: ProviderRef): Promise<ProviderRecord | null> {
    this.#start();
    switch (ref.kind) {
      case 'checkout': {
        const checkout = this.#checkouts.get(ref.id);
        if (checkout === undefined) return null;
        const { request, ...record } = checkout;
        if (record.status === 'open' && request.expiresAt <= this.#now()) record.status = 'expired';
        return { ...record };
      }
      case 'charge':
        return copy(this.#charges.get(ref.id));
      case 'subscription': {
        const subscription = this.#subscriptions.get(ref.id);
        return subscription === undefined ? null : subscriptionRecord(subscription);
      }
      case 'refund':
        return copy(this.#refunds.get(ref.id));
      case 'dispute':
        return copy(this.#disputes.get(ref.id));
    }
  }

  async charges(from: Date, to: Date): Promise<ChargeRecord[]> {
    this.#start();
    return [...this.#charges.values()]
      .filter((charge) => charge.createdAt >= from && charge.createdAt < to)
      .map((charge) => ({ ...charge }));
  }

  async webhook(request: Request): Promise<ProviderMessage[]> {
    if (this.#secret === null || this.#secret === '') throw new Error('no webhook secret is set');
    const body = await request.text();
    const header = request.headers.get(FAKE_BILLING_SIGNATURE_HEADER) ?? '';
    const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header);
    const at = match?.[1];
    const mac = match?.[2];
    if (at === undefined || mac === undefined) throw new Error('the webhook has no signature');
    if (!timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(signature(this.#secret, at, body), 'hex'))) {
      throw new Error("the webhook's signature doesn't match");
    }
    if (Math.abs(this.#now().getTime() - Number(at) * 1_000) > INBOUND_WEBHOOKS.REPLAY_WINDOW_MS) {
      throw new Error('the webhook was signed too long ago');
    }
    return BodySchema.parse(JSON.parse(body)).messages.flatMap(({ about, ...message }) => {
      const kind = ProviderRecordKindSchema.safeParse(about.kind);
      return kind.success ? [{ ...message, about: { kind: kind.data, id: about.id } }] : [];
    });
  }

  async check(): Promise<void> {
    this.#start();
  }

  // The provider's side ------------------------------------------------------------------------------------

  /** The time the subject checks webhooks against. */
  now(): Date {
    return this.#now();
  }

  /** Makes the next call fail the way `kind` names. */
  failNext(kind: VendorFailureKind): void {
    this.#failures.push(kind);
  }

  /** The next `charge` fails after it was begun, as when a provider needs several requests for one. */
  breakOff(times = 1): void {
    this.#breaksOff = times;
  }

  /** What the bank answers from now on when a card is charged. */
  cards(answer: CardAnswer): void {
    this.#card = answer;
  }

  /** The customer enters a card on the page and pays. A refused card leaves the page open. */
  pay(checkoutId: string): void {
    const checkout = this.#found(this.#checkouts.get(checkoutId), 'checkout');
    const { request } = checkout;
    if (checkout.status !== 'open' || request.expiresAt <= this.#now()) throw new Error('the page is closed');
    if (this.#card !== 'paid') return;
    const recurring = request.lines.some(({ item }) => item.interval !== null);
    const customer = this.#customer(request.customerId);
    if (recurring || request.keepCard) customer.card = true;
    const amount = request.lines.length === 0 ? null : discounted(sumOf(request.lines), request.discount);
    const now = this.#now();
    if (recurring && this.renewals !== null) {
      const id = this.#newId('sub');
      const interval = request.lines.find(({ item }) => item.interval !== null)?.item.interval ?? 'month';
      this.#subscriptions.set(id, {
        kind: 'subscription',
        id,
        orgId: request.orgId,
        orderId: request.orderId,
        customerId: request.customerId,
        status: 'active',
        sold: request.lines.filter(({ item }) => item.interval !== null),
        period: { start: now, end: later(now, interval, 1) },
        cancels: false,
        paused: false,
        endedAt: null,
        lastChargeId: null,
        discount: oneLess(request.discount),
        anchor: now,
      });
      checkout.subscriptionId = id;
      this.#tell('subscription', id);
    }
    if (amount !== null && amount.amountMinor > 0) {
      const charge = this.#newCharge(request.customerId, amount, request.tax, {
        orderId: request.orderId,
        subscriptionId: checkout.subscriptionId,
      });
      checkout.chargeId = charge.id;
      this.#try(charge, 'paid');
    }
    checkout.status = 'paid';
    this.#tell('checkout', checkout.id);
  }

  /** The page's time runs out. */
  expire(checkoutId: string): void {
    const checkout = this.#found(this.#checkouts.get(checkoutId), 'checkout');
    if (checkout.status !== 'open') throw new Error('the page is closed');
    checkout.status = 'expired';
    this.#tell('checkout', checkoutId);
  }

  /** The bank gets the payments made until now. */
  settle(): void {
    for (const charge of this.#charges.values()) this.#settled.add(charge.id);
  }

  /** The customer pays a refused charge by hand, at its `payUrl`. */
  payCharge(chargeId: string): void {
    const charge = this.#found(this.#charges.get(chargeId), 'charge');
    if (charge.status !== 'failed') throw new Error('nothing to pay');
    if (charge.customerId !== null) this.#customer(charge.customerId).card = true;
    this.#try(charge, 'paid');
  }

  /**
   * The subscription's paid period ends: it ends too, or the next one starts and its charge waits for the
   * provider to try it (`tryCharge`, or `renewals.collect`). Answers that charge; null when there is none.
   */
  renew(subscriptionId: string): string | null {
    const subscription = this.#found(this.#subscriptions.get(subscriptionId), 'subscription');
    if (subscription.status === 'ended') throw new Error('it has ended');
    const { end } = subscription.period;
    if (subscription.cancels) {
      Object.assign(subscription, { status: 'ended', endedAt: end });
      this.#tell('subscription', subscriptionId);
      return null;
    }
    const interval = subscription.sold.find(({ item }) => item.interval !== null)?.item.interval ?? 'month';
    subscription.period = { start: end, end: nextEnd(subscription.anchor, end, interval) };
    this.#tell('subscription', subscriptionId);
    if (subscription.paused) return null;
    const amount = discounted(sumOf(subscription.sold), subscription.discount);
    subscription.discount = oneLess(subscription.discount);
    const charge = this.#newCharge(subscription.customerId, amount, null, { subscriptionId });
    this.#tell('charge', charge.id);
    return charge.id;
  }

  /** The provider tries a charge by itself, as it does soon after a renewal and later for a refused one. */
  tryCharge(chargeId: string): void {
    const charge = this.#found(this.#charges.get(chargeId), 'charge');
    if (charge.status === 'paid' || charge.status === 'void') throw new Error('it is settled');
    this.#try(charge, this.#card);
  }

  /** The provider stops trying a charge and ends its subscription. */
  stopTrying(chargeId: string): void {
    const charge = this.#found(this.#charges.get(chargeId), 'charge');
    this.#void(charge);
    if (charge.subscriptionId !== null) this.#end(charge.subscriptionId);
  }

  /** The cardholder disputes a payment. Answers the dispute. */
  dispute(paymentId: string): string {
    const charge = this.#found(
      [...this.#charges.values()].find((item) => item.paymentId === paymentId && item.status === 'paid'),
      'charge',
    );
    const id = this.#newId('dp');
    const total = { ...charge.amount, amountMinor: charge.amount.amountMinor + charge.tax.amountMinor };
    this.#disputes.set(id, { kind: 'dispute', id, paymentId, status: 'open', total, createdAt: this.#now() });
    this.#tell('dispute', id);
    return id;
  }

  /** The bank decides a dispute. */
  decide(disputeId: string, outcome: 'won' | 'lost'): void {
    this.#found(this.#disputes.get(disputeId), 'dispute').status = outcome;
    this.#tell('dispute', disputeId);
  }

  takeWebhooks(options: { secret?: string; offsetMs?: number } = {}): Request[] {
    const messages = this.#messages;
    this.#messages = [];
    return messages.map((message) => this.#deliver([message], options));
  }

  sells(): ProviderCatalogEntry[] {
    return [...this.#catalog.values()].map((entry) => ({ ...entry }));
  }

  customer(customerId: string): { name: string; email: string } | null {
    const found = this.#customers.get(customerId);
    return found === undefined ? null : { name: found.name, email: found.email };
  }

  // Inside --------------------------------------------------------------------------------------------------

  #start(): void {
    if (this.mode === null) throw this.#error('auth', 'its keys are not set');
    const failure = this.#failures.shift();
    if (failure !== undefined) throw this.#error(failure, `made to fail as ${failure}`);
  }

  #error(kind: VendorFailureKind, message: string): VendorError {
    return new VendorError({ kind, adapter: this.id, message: `${this.id}: ${message}` });
  }

  #found<T>(record: T | undefined, what: string): T {
    if (record === undefined) throw this.#error('not_found', `no such ${what}`);
    return record;
  }

  #customer(id: string): Customer {
    return this.#found(this.#customers.get(id), 'customer');
  }

  #newId(prefix: string): string {
    this.#count += 1;
    return `${prefix}_fake_${this.#count}`;
  }

  #page(path: string): ProviderPage {
    return this.id === 'authorizenet'
      ? { url: `${PAGES}/${path}`, fields: { token: path } }
      : { url: `${PAGES}/${path}`, fields: null };
  }

  /** The item on sale at the provider, which must cost what we say. */
  #sell(item: SoldItem): void {
    const entry = this.#catalog.get(item.id);
    if (entry !== undefined && (!sameMoney(entry.amount, item.amount) || entry.interval !== item.interval)) {
      throw this.#error('invalid_request', `it has ${item.id} with another amount`);
    }
    const { id: itemId, name, interval, amount } = item;
    this.#catalog.set(itemId, { itemId, name, interval, amount: { ...amount }, onSale: true });
  }

  #newCharge(
    customerId: string,
    amount: Money,
    tax: Money | null,
    of: { orderId?: string | null; subscriptionId?: string | null },
  ): ChargeRecord {
    const id = this.#newId('ch');
    const subscription = of.subscriptionId == null ? undefined : this.#subscriptions.get(of.subscriptionId);
    const percent = this.salesTax ? FAKE_BILLING_TAX_PERCENT : 0;
    const charge: ChargeRecord = {
      kind: 'charge',
      id,
      orgId: this.#customer(customerId).orgId,
      orderId: of.orderId ?? null,
      subscriptionId: of.subscriptionId ?? null,
      customerId,
      status: of.orderId == null ? 'waiting' : 'draft',
      amount: { ...amount },
      tax: tax ?? { ...amount, amountMinor: Math.round((amount.amountMinor * percent) / 100) },
      paymentId: null,
      failure: null,
      retryAt: null,
      payUrl: null,
      number: null,
      receiptUrl: null,
      period: subscription === undefined ? null : { ...subscription.period },
      createdAt: this.#now(),
      paidAt: null,
    };
    this.#charges.set(id, charge);
    if (subscription !== undefined) subscription.lastChargeId = id;
    return charge;
  }

  /** Tries the card and tells what came of it. */
  #try(charge: ChargeRecord, answer: CardAnswer): ChargeRecord {
    const paid = answer === 'paid';
    const renewal = charge.subscriptionId !== null && charge.orderId === null;
    Object.assign(charge, {
      status: paid ? 'paid' : 'failed',
      paymentId: charge.paymentId ?? `pay_${charge.id}`,
      failure: paid ? null : answer,
      retryAt: paid || !renewal ? null : new Date(this.#now().getTime() + 3 * 86_400_000),
      payUrl: paid || this.id === 'authorizenet' ? null : `${PAGES}/charge/${charge.id}`,
      number: charge.number ?? `FAKE-${charge.id}`,
      receiptUrl: `${PAGES}/receipt/${charge.id}`,
      paidAt: paid ? this.#now() : null,
    } satisfies Partial<ChargeRecord>);
    const subscription = charge.subscriptionId === null ? undefined : this.#subscriptions.get(charge.subscriptionId);
    if (subscription !== undefined && subscription.status !== 'ended') subscription.status = paid ? 'active' : 'late';
    this.#tell('charge', charge.id);
    return { ...charge };
  }

  #setRenewal(id: string, terms: RenewalTerms): SubscriptionRecord {
    this.#start();
    const subscription = this.#found(this.#subscriptions.get(id), 'subscription');
    if (subscription.status === 'ended') throw this.#error('invalid_request', 'the subscription has ended');
    if (!terms.lines.some(({ item }) => item.interval !== null)) {
      throw this.#error('invalid_request', 'a subscription renews something');
    }
    for (const { item } of terms.lines) this.#sell(item);
    const before = JSON.stringify(subscriptionRecord(subscription));
    const { discount } = terms;
    Object.assign(subscription, { sold: [...terms.lines], cancels: terms.cancel, paused: terms.paused });
    if (discount === null || subscription.discount?.id !== discount.id) subscription.discount = discount;
    if (JSON.stringify(subscriptionRecord(subscription)) !== before) this.#tell('subscription', id);
    return subscriptionRecord(subscription);
  }

  #void(charge: ChargeRecord): void {
    Object.assign(charge, { status: 'void', retryAt: null, payUrl: null });
    this.#tell('charge', charge.id);
  }

  #end(id: string): void {
    this.#start();
    const subscription = this.#found(this.#subscriptions.get(id), 'subscription');
    if (subscription.status === 'ended') return;
    for (const charge of this.#charges.values()) {
      const owed = charge.subscriptionId === id && (charge.status === 'waiting' || charge.status === 'failed');
      if (owed) this.#void(charge);
    }
    Object.assign(subscription, { status: 'ended', endedAt: this.#now() });
    this.#tell('subscription', id);
  }

  #collect(chargeId: string): ChargeRecord {
    this.#start();
    const charge = this.#found(this.#charges.get(chargeId), 'charge');
    return charge.status === 'waiting' ? this.#try(charge, this.#card) : { ...charge };
  }

  #tell(kind: ProviderRecordKind, id: string): void {
    this.#messages.push({
      id: this.#newId('msg'),
      type: `fake.${kind}`,
      occurredAt: this.#now(),
      about: { kind, id },
    });
  }

  #deliver(messages: readonly ProviderMessage[], options: { secret?: string; offsetMs?: number }): Request {
    const at = String(Math.floor((this.#now().getTime() + (options.offsetMs ?? 0)) / 1_000));
    const body = JSON.stringify({ messages });
    const mac = signature(options.secret ?? this.#secret ?? '', at, body);
    return new Request(`https://voice.example.com/hooks/billing/${this.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [FAKE_BILLING_SIGNATURE_HEADER]: `t=${at},v1=${mac}` },
      body,
    });
  }
}

function signature(secret: string, at: string, body: string): string {
  return createHmac('sha256', secret).update(`${at}.${body}`, 'utf8').digest('hex');
}

const copy = <T extends object>(record: T | undefined): T | null => (record === undefined ? null : { ...record });

function subscriptionRecord(subscription: Subscription): SubscriptionRecord {
  const { sold, discount: _discount, anchor: _anchor, ...record } = subscription;
  return {
    ...record,
    period: { ...record.period },
    lines: sold.map(({ item, quantity }) => ({ itemId: item.id, quantity })),
  };
}

const sameMoney = (a: Money, b: Money): boolean => a.amountMinor === b.amountMinor && a.currency === b.currency;

function sumOf(lines: readonly SoldLine[]): Money {
  const first = lines[0];
  if (first === undefined) throw new Error('no lines');
  const amountMinor = lines.reduce((sum, { item, quantity }) => sum + item.amount.amountMinor * quantity, 0);
  return { amountMinor, currency: first.item.amount.currency };
}

/** The discount after one more payment with it. */
function oneLess(discount: SaleDiscount | null): SaleDiscount | null {
  if (discount === null || discount.payments === null) return discount;
  return discount.payments <= 1 ? null : { ...discount, payments: discount.payments - 1 };
}

function discounted(amount: Money, discount: SaleDiscount | null): Money {
  if (discount === null) return amount;
  const off =
    'percent' in discount.off
      ? Math.round((amount.amountMinor * discount.off.percent) / 100)
      : discount.off.amount.amountMinor;
  return { ...amount, amountMinor: Math.max(0, amount.amountMinor - off) };
}

/** `count` whole months or years after `from`, on the same day or the month's last, in UTC. */
function later(from: Date, interval: BillingInterval, count: number): Date {
  const month = from.getUTCMonth() + (interval === 'year' ? 12 : 1) * count;
  const lastDay = new Date(Date.UTC(from.getUTCFullYear(), month + 1, 0)).getUTCDate();
  const at = new Date(from);
  at.setUTCFullYear(from.getUTCFullYear(), month, Math.min(from.getUTCDate(), lastDay));
  return at;
}

/** The end of the period that starts at `start`, counted from the subscription's own day. */
function nextEnd(anchor: Date, start: Date, interval: BillingInterval): Date {
  let months = (start.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + start.getUTCMonth() - anchor.getUTCMonth();
  months += interval === 'year' ? 12 : 1;
  return later(anchor, 'month', months);
}

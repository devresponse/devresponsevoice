// Stripe, the live payment provider (docs/design/billing-design.md, section 6), as a BillingProvider, over
// its REST API. Stripe's part is small on purpose: a checkout page, invoices charged to a saved card, one
// subscription per customer that repeats a fixed amount, refunds and disputes. Tiers, credits, codes and
// what an upgrade costs are ours, so nothing here prorates, meters or decides.
//
// - A charge is a Stripe invoice, whichever way it came: the first payment and the receipt of a page, a
//   renewal, or a charge of ours. So each has a number, its tax and a page to pay or print it.
// - An item is a Stripe price whose lookup key is the item's ID. It is made the first time it is sold.
// - What names our order, refund and organization is metadata on Stripe's own objects.
// - The customer has one card for everything: the customer's default payment method. The portal changes
//   it there, so a subscription keeps no card of its own (`#adoptCard`).

import {
  type BillingProvider,
  type BillingProviderMode,
  type CardPageRequest,
  type CatalogChange,
  type ChargeRecord,
  type ChargeRequest,
  type CheckoutPage,
  type CheckoutRequest,
  type ProviderMessage,
  type ProviderPage,
  type ProviderRecord,
  type ProviderRef,
  type ProviderRenewals,
  type RefundRecord,
  type RefundRequest,
  type RenewalTerms,
  type SaleDiscount,
  Secret,
  type SoldItem,
  type SubscriptionRecord,
  VendorError,
} from '@devresponse/voice-contracts';
import { type ClientSettings, type Params, STRIPE_ID, StripeClient, StripeError } from './client.ts';
import { env } from './env.ts';
import {
  chargeRecord,
  checkoutRecord,
  disputeRecord,
  hasEnded,
  idOf,
  META,
  refundRecord,
  type StripeCreditNote,
  type StripeCustomer,
  type StripeDispute,
  type StripeInvoice,
  type StripeInvoiceLine,
  type StripePrice,
  type StripeRefund,
  type StripeSession,
  type StripeSubscription,
  subscriptionRecord,
} from './objects.ts';
import { readWebhook } from './webhook.ts';

export { type Fetch, STRIPE_ID, STRIPE_VERSION } from './client.ts';
export { env } from './env.ts';
export { EVENTS as STRIPE_EVENTS } from './webhook.ts';

/** What a charge's record needs beside the invoice: the payment, and why the bank refused it. */
const WITH_PAYMENT: Params = { expand: ['payments.data.payment.payment_intent'] };
/** How many lookup keys one request may name. */
const KEYS_PER_REQUEST = 10;
/** Stripe's code for a customer whose address is missing or not enough to work out the sales tax. */
const NO_TAX_LOCATION = 'customer_tax_location_invalid';
/** How long a key made after a failure stays the same, so two requests at once open one page. */
const KEY_MS = 600_000;
/** Marks the portal's configuration that is ours, and which version of it. */
const PORTAL = { key: 'voice_portal', version: '1' };

export interface StripeBillingSettings extends Omit<ClientSettings, 'secretKey'> {
  /** `STRIPE_SECRET_KEY`. */
  secretKey?: Secret | undefined;
  /** `STRIPE_WEBHOOK_SECRET`. */
  webhookSecret?: Secret | undefined;
  /** `STRIPE_TAX`. Default off. */
  tax?: boolean;
  /** The clock. Default: the system's. */
  now?: () => Date;
}

/** The settings in the environment (src/env.ts). */
export function stripeSettingsFromEnv(source?: Readonly<Record<string, string | undefined>>): StripeBillingSettings {
  const values = env.read(source);
  const secret = (value: string | undefined): Secret | undefined =>
    value === undefined ? undefined : new Secret(value);
  return {
    secretKey: secret(values.STRIPE_SECRET_KEY),
    webhookSecret: secret(values.STRIPE_WEBHOOK_SECRET),
    tax: values.STRIPE_TAX === 'on',
  };
}

export class StripeBilling implements BillingProvider {
  readonly id = STRIPE_ID;
  readonly mode: BillingProviderMode | null;
  /** Stripe Tax adds it. Until it is on, the tax is 0. */
  readonly salesTax = true;
  readonly renewals: ProviderRenewals = {
    set: (id, terms) => this.#setRenewal(id, terms),
    end: (id) => this.#end(id),
    collect: (id) => this.#collect(id),
  };
  readonly #settings: StripeBillingSettings;
  readonly #stripe: StripeClient;
  /** Prices never change, so an item found once is known until the process ends, or until it is retired here. */
  readonly #prices = new Map<string, { terms: string; id: string }>();
  #portal: string | null = null;

  constructor(settings: StripeBillingSettings) {
    this.#settings = settings;
    this.#stripe = new StripeClient({ ...settings, secretKey: settings.secretKey });
    const key = settings.secretKey?.reveal();
    this.mode = key === undefined ? null : key.includes('_live_') ? 'live' : 'test';
  }

  // The catalog and customers ---------------------------------------------------------------------------

  async syncCatalog(items: readonly SoldItem[], options: { dryRun: boolean }): Promise<CatalogChange[]> {
    const known = await this.#knownPrices(items.map((item) => item.id));
    const changes: CatalogChange[] = [];
    for (const item of items) {
      const price = known.get(item.id);
      if (price !== undefined && !sameTerms(price, item)) {
        changes.push({ itemId: item.id, action: 'differs', detail: 'Stripe has it with another amount or period' });
      } else if (price === undefined || !price.active) {
        changes.push({ itemId: item.id, action: 'create', detail: item.name });
        if (!options.dryRun) await this.#sell(item, price ?? null);
      }
    }
    const wanted = new Set(items.map((item) => item.id));
    for (const price of await this.#stripe.list<StripePrice>('/v1/prices', { active: true })) {
      const itemId = price.metadata?.[META.item];
      if (itemId === undefined || wanted.has(itemId)) continue;
      changes.push({ itemId, action: 'retire', detail: 'not on sale any more' });
      if (options.dryRun) continue;
      await this.#stripe.post(`/v1/prices/${price.id}`, { active: false });
      this.#prices.delete(itemId);
    }
    return changes;
  }

  async #knownPrices(itemIds: readonly string[]): Promise<Map<string, StripePrice>> {
    const known = new Map<string, StripePrice>();
    for (let from = 0; from < itemIds.length; from += KEYS_PER_REQUEST) {
      const keys = itemIds.slice(from, from + KEYS_PER_REQUEST);
      for (const price of await this.#stripe.list<StripePrice>('/v1/prices', { lookup_keys: keys })) {
        if (price.lookup_key !== null) known.set(price.lookup_key, price);
      }
    }
    return known;
  }

  /** The Stripe price of an item, made when Stripe doesn't have it. One with another amount is never sold. */
  async #priceOf(item: SoldItem): Promise<string> {
    const cached = this.#prices.get(item.id);
    if (cached?.terms === termsOf(item)) return cached.id;
    const price = (await this.#knownPrices([item.id])).get(item.id) ?? null;
    if (price !== null && !sameTerms(price, item)) {
      throw this.#error('invalid_request', `Stripe has ${item.id} with another amount or period`);
    }
    return this.#sell(item, price);
  }

  async #sell(item: SoldItem, price: StripePrice | null): Promise<string> {
    const { id, active } = price ?? (await this.#newPrice(item));
    if (!active) await this.#stripe.post(`/v1/prices/${id}`, { active: true });
    this.#prices.set(item.id, { terms: termsOf(item), id });
    return id;
  }

  /**
   * No idempotency key: only one price can have the lookup key, so a second one is refused, while a key
   * would repeat a failure of Stripe's own for a day to everybody who buys the item.
   */
  async #newPrice(item: SoldItem): Promise<StripePrice> {
    try {
      return await this.#stripe.post<StripePrice>('/v1/prices', {
        currency: item.amount.currency.toLowerCase(),
        unit_amount: item.amount.amountMinor,
        lookup_key: item.id,
        tax_behavior: 'exclusive',
        ...(item.interval === null ? {} : { recurring: { interval: item.interval } }),
        product_data: { name: item.name, metadata: { [META.item]: item.id } },
        metadata: { [META.item]: item.id },
      });
    } catch (error) {
      // Somebody else has made it a moment ago.
      const theirs = isRefused(error) ? (await this.#knownPrices([item.id])).get(item.id) : undefined;
      if (theirs === undefined || !sameTerms(theirs, item)) throw error;
      return theirs;
    }
  }

  async saveCustomer(customer: {
    customerId: string | null;
    orgId: string;
    name: string;
    email: string;
  }): Promise<string> {
    const { customerId, orgId, name, email } = customer;
    const path = customerId === null ? '/v1/customers' : `/v1/customers/${encodeURIComponent(customerId)}`;
    return (await this.#stripe.post<{ id: string }>(path, { name, email, metadata: { [META.org]: orgId } })).id;
  }

  // Checkout ----------------------------------------------------------------------------------------------

  async checkout(request: CheckoutRequest): Promise<CheckoutPage> {
    if (request.lines.length === 0) throw this.#error('invalid_request', 'nothing to sell');
    if (request.tax !== null) throw this.#error('invalid_request', 'Stripe adds the tax itself');
    const { orderId, orgId } = request;
    const metadata = { [META.order]: orderId, [META.org]: orgId };
    const recurring = request.lines.some(({ item }) => item.interval !== null);
    const lines: Params[] = [];
    for (const { item, quantity } of request.lines) lines.push({ price: await this.#priceOf(item), quantity });
    const coupon = request.discount === null ? null : await this.#coupon(request.discount);
    const session = await this.#newSession(request, {
      mode: recurring ? 'subscription' : 'payment',
      customer: request.customerId,
      // The address decides the sales tax, also of later charges.
      customer_update: { address: 'auto' },
      client_reference_id: orderId,
      metadata,
      line_items: lines,
      ...(coupon === null ? {} : { discounts: [{ coupon }] }),
      automatic_tax: { enabled: this.#taxed },
      allowed_payment_method_types: ['card'],
      success_url: request.returnUrl,
      cancel_url: request.cancelUrl,
      expires_at: request.expiresAt,
      ...(recurring
        ? {
            // A first payment of nothing still needs the card of the later ones.
            payment_method_collection: 'always',
            subscription_data: { metadata, billing_mode: { type: 'classic' } },
          }
        : {
            invoice_creation: { enabled: true, invoice_data: { metadata } },
            ...(request.keepCard ? { payment_intent_data: { setup_future_usage: 'off_session' } } : {}),
          }),
    });
    if (session.url === null) throw this.#error('unavailable', 'the checkout has no page');
    return { checkoutId: session.id, url: session.url, fields: null };
  }

  /**
   * Opens the order's one page. Stripe keeps the first answer to an idempotency key for a day, a failure of
   * its own too: after one, the page is looked for, and asked for with a key of the present ten minutes.
   */
  async #newSession(request: CardPageRequest, params: Params): Promise<StripeSession> {
    const { orderId, customerId } = request;
    const path = '/v1/checkout/sessions';
    const key = `checkout:${orderId}`;
    try {
      return await this.#stripe.post<StripeSession>(path, params, key);
    } catch (error) {
      if (!(error instanceof StripeError) || error.refusal.status < 500) throw error;
    }
    const open = await this.#stripe.list<StripeSession>(path, { customer: customerId, status: 'open' });
    const made = open.find((session) => session.metadata?.[META.order] === orderId);
    return made ?? this.#stripe.post<StripeSession>(path, params, `${key}:${Math.floor(this.#now() / KEY_MS)}`);
  }

  /** A page in Stripe's `setup` mode. The address it asks for decides the sales tax of later charges. */
  async cardPage(request: CardPageRequest): Promise<CheckoutPage> {
    const { orderId, orgId, customerId } = request;
    const metadata = { [META.order]: orderId, [META.org]: orgId };
    // Without a card of its own, the customer's newest is charged: the one this page takes.
    await this.#stripe.post(`/v1/customers/${encodeURIComponent(customerId)}`, {
      invoice_settings: { default_payment_method: '' },
    });
    const session = await this.#newSession(request, {
      mode: 'setup',
      customer: customerId,
      customer_update: { address: 'auto' },
      billing_address_collection: 'required',
      client_reference_id: orderId,
      metadata,
      setup_intent_data: { metadata },
      allowed_payment_method_types: ['card'],
      success_url: request.returnUrl,
      cancel_url: request.cancelUrl,
      expires_at: request.expiresAt,
    });
    if (session.url === null) throw this.#error('unavailable', 'the page for the card has no address');
    return { checkoutId: session.id, url: session.url, fields: null };
  }

  /**
   * A coupon for this discount alone, so Stripe never has a code of ours that anybody could type. Its ID is
   * ours, so it needs no idempotency key.
   */
  async #coupon(discount: SaleDiscount): Promise<string> {
    const { off, payments } = discount;
    const id = `${couponPrefix(discount)}${payments ?? 'all'}`;
    try {
      await this.#stripe.post('/v1/coupons', {
        id,
        name: discount.name.slice(0, 40),
        metadata: { [META.discount]: discount.id },
        ...('percent' in off
          ? { percent_off: off.percent }
          : { amount_off: off.amount.amountMinor, currency: off.amount.currency.toLowerCase() }),
        ...(payments === null
          ? { duration: 'forever' }
          : payments === 1
            ? { duration: 'once' }
            : { duration: 'repeating', duration_in_months: payments }),
      });
    } catch (error) {
      if (!(error instanceof StripeError) || error.refusal.code !== 'resource_already_exists') throw error;
    }
    return id;
  }

  async closeCheckout(checkoutId: string): Promise<void> {
    const path = `/v1/checkout/sessions/${encodeURIComponent(checkoutId)}`;
    if ((await this.#stripe.get<StripeSession>(path)).status !== 'open') return;
    try {
      await this.#stripe.post(`${path}/expire`);
    } catch (error) {
      // Paid or expired in between: it stays as it is.
      if (!(error instanceof StripeError) || error.kind !== 'invalid_request') throw error;
      if ((await this.#stripe.get<StripeSession>(path)).status === 'open') throw error;
    }
  }

  // Charges of ours -----------------------------------------------------------------------------------------

  async charge(request: ChargeRequest): Promise<ChargeRecord> {
    if (request.tax !== null) throw this.#error('invalid_request', 'Stripe adds the tax itself');
    const { orderId, orgId, customerId, amount, description } = request;
    const currency = amount.currency.toLowerCase();
    // Stripe forgets an idempotency key after a day, so the invoice itself is looked for too.
    const theirs = await this.#stripe.list<StripeInvoice>('/v1/invoices', { customer: customerId });
    let invoice = theirs.find((candidate) => candidate.metadata?.[META.order] === orderId) ?? null;
    invoice ??= await this.#stripe.post<StripeInvoice>(
      '/v1/invoices',
      {
        customer: customerId,
        currency,
        description,
        auto_advance: false,
        automatic_tax: { enabled: this.#taxed },
        pending_invoice_items_behavior: 'exclude',
        metadata: { [META.order]: orderId, [META.org]: orgId },
      },
      `charge:${orderId}`,
    );
    const { id, status } = invoice;
    if (status === 'draft') {
      if (invoice.lines.data.length === 0) {
        await this.#stripe.post(
          '/v1/invoiceitems',
          {
            customer: customerId,
            invoice: id,
            amount: amount.amountMinor,
            currency,
            description,
            discountable: false,
            tax_behavior: 'exclusive',
          },
          `charge-line:${orderId}`,
        );
      }
      await this.#stripe.post(`/v1/invoices/${id}/finalize`, { auto_advance: false });
    }
    // One that was tried already isn't tried again: the customer pays it by hand, or it is given up.
    if (status === 'draft' || (status === 'open' && !invoice.attempted)) {
      const card = await this.#card(customerId);
      if (card === null) {
        const { receiptUrl: payUrl, ...unpaid } = await this.#charged(id);
        // No card to try is as good as a refused one: the customer pays it by hand.
        if (unpaid.status === 'draft')
          return { ...unpaid, status: 'failed', failure: 'card', payUrl, receiptUrl: payUrl };
      } else await this.#pay(id, card);
    }
    return this.#charged(id);
  }

  /** The card every later charge uses: the customer's own, or else the newest one it paid with. */
  async #card(customerId: string): Promise<string | null> {
    const path = `/v1/customers/${encodeURIComponent(customerId)}`;
    const own = idOf((await this.#stripe.get<StripeCustomer>(path)).invoice_settings?.default_payment_method);
    if (own !== null) return own;
    const { data } = await this.#stripe.get<{ data: Array<{ id: string }> }>(`${path}/payment_methods`, { limit: 1 });
    const newest = data[0]?.id ?? null;
    if (newest !== null) await this.#stripe.post(path, { invoice_settings: { default_payment_method: newest } });
    return newest;
  }

  /** Pays an open invoice now. A refusal by the bank is no error: the invoice stays open and says why. */
  async #pay(invoiceId: string, card: string | null): Promise<void> {
    try {
      await this.#stripe.post(`/v1/invoices/${encodeURIComponent(invoiceId)}/pay`, {
        off_session: true,
        ...(card === null ? {} : { payment_method: card }),
      });
    } catch (error) {
      if (!(error instanceof StripeError)) throw error;
      const { type, code } = error.refusal;
      if (type === 'card_error' || code === 'invoice_payment_intent_requires_action') return;
      // Stripe tried it at the same moment.
      if (code !== 'invoice_already_paid') throw error;
    }
  }

  async #charged(invoiceId: string): Promise<ChargeRecord> {
    const path = `/v1/invoices/${encodeURIComponent(invoiceId)}`;
    return chargeRecord(await this.#stripe.get<StripeInvoice>(path, WITH_PAYMENT));
  }

  async giveUp(chargeId: string): Promise<ChargeRecord> {
    const path = `/v1/invoices/${encodeURIComponent(chargeId)}`;
    const invoice = await this.#stripe.get<StripeInvoice>(path);
    const { status } = invoice;
    // A draft of ours has no number yet and can be deleted, also when Stripe can't finalize it.
    if (status === 'draft' && invoice.parent?.subscription_details == null) {
      await this.#stripe.delete(path);
      return { ...chargeRecord(invoice), status: 'void' };
    }
    // Stripe neither deletes nor voids a subscription's: it is finalized first, with nothing trying to collect it.
    if (status === 'draft') await this.#stripe.post(`${path}/finalize`, { auto_advance: false });
    if (status === 'draft' || status === 'open' || status === 'uncollectible') {
      await this.#stripe.post(`${path}/void`);
    }
    return this.#charged(chargeId);
  }

  // Refunds ---------------------------------------------------------------------------------------------------

  /**
   * A refund of the payment, and the credit note that takes it off the invoice and its tax. The refund
   * comes first, because it is the money; a second call finds it and writes a note that is missing.
   */
  async refund(request: RefundRequest): Promise<RefundRecord> {
    if (request.tax !== null) throw this.#error('invalid_request', 'Stripe gives the tax back itself');
    const { refundId, chargeId, amount } = request;
    const invoice = await this.#stripe.get<StripeInvoice>(`/v1/invoices/${encodeURIComponent(chargeId)}`, WITH_PAYMENT);
    const { paymentId, status } = chargeRecord(invoice);
    if (status !== 'paid' || paymentId === null) throw this.#error('invalid_request', 'the charge took no money');
    const ours = (candidate: StripeRefund | StripeCreditNote) => candidate.metadata?.[META.refund] === refundId;
    const made = await this.#stripe.list<StripeRefund>('/v1/refunds', { payment_intent: paymentId });
    const notes = await this.#stripe.list<StripeCreditNote>('/v1/credit_notes', { invoice: invoice.id });
    const earlier = made.find(ours);
    if (earlier !== undefined && notes.some(ours)) return refundRecord(earlier);

    const lines = linesOf(invoice.lines.data, notes, amount.amountMinor);
    if (lines === null) throw this.#error('invalid_request', 'more than the charge has left');
    let refund = earlier;
    if (refund === undefined) {
      const preview = await this.#stripe.get<StripeCreditNote>('/v1/credit_notes/preview', {
        invoice: invoice.id,
        lines,
      });
      // A discount is shared out by Stripe, which rounds its own way: a cent either side is the same.
      if (Math.abs((preview.total_excluding_tax ?? preview.total) - amount.amountMinor) > 1) {
        throw this.#error('invalid_request', 'Stripe would give another amount back');
      }
      refund = await this.#stripe.post<StripeRefund>(
        '/v1/refunds',
        { payment_intent: paymentId, amount: preview.total, metadata: { [META.refund]: refundId } },
        `refund:${refundId}`,
      );
    }
    await this.#stripe.post(
      '/v1/credit_notes',
      {
        invoice: invoice.id,
        lines,
        memo: request.reason,
        metadata: { [META.refund]: refundId },
        refunds: [{ refund: refund.id, amount_refunded: refund.amount }],
      },
      `credit-note:${refundId}`,
    );
    return refundRecord(refund);
  }

  // Subscriptions ---------------------------------------------------------------------------------------------

  #subscription(id: string, params: Params = {}): Promise<StripeSubscription> {
    return this.#stripe.get<StripeSubscription>(`/v1/subscriptions/${encodeURIComponent(id)}`, params);
  }

  /**
   * Writes what the next renewal charges, without a proration. When the length of the period changes,
   * Stripe would start a new one now: a trial until the end of the paid period keeps the date, and
   * charges nothing before it.
   */
  async #setRenewal(id: string, terms: RenewalTerms): Promise<SubscriptionRecord> {
    const interval = terms.lines.find(({ item }) => item.interval !== null)?.item.interval;
    if (interval == null) throw this.#error('invalid_request', 'a subscription renews something');
    const before = await this.#subscription(id, { expand: ['discounts'] });
    if (hasEnded(before)) throw this.#error('invalid_request', 'the subscription has ended');
    await this.#adoptCard(before);

    const unused = [...before.items.data];
    const items: Params[] = [];
    const wanted: Array<{ price: string; quantity: number }> = [];
    for (const { item, quantity } of terms.lines) wanted.push({ price: await this.#priceOf(item), quantity });
    // An item with this price keeps its place; the others take the place of what goes.
    const places = wanted.map(({ price }) => take(unused, (item) => item.price.id === price));
    for (const [index, line] of wanted.entries()) {
      const place = places[index] ?? unused.shift();
      if (place === undefined) items.push({ price: line.price, quantity: line.quantity });
      else if (place.price.id !== line.price || (place.quantity ?? 1) !== line.quantity) {
        items.push({ id: place.id, price: line.price, quantity: line.quantity });
      }
    }
    for (const item of unused) items.push({ id: item.id, deleted: true });
    const update: Params = {};
    if (items.length > 0) {
      Object.assign(update, { items, proration_behavior: 'none' });
      const { data } = before.items;
      if (before.status === 'trialing' || data.some((item) => item.price.recurring?.interval !== interval)) {
        update.trial_end = Math.max(...data.map((item) => item.current_period_end));
      }
    }
    if (before.cancel_at_period_end !== terms.cancel) update.cancel_at_period_end = terms.cancel;
    if ((before.pause_collection !== null) !== terms.paused) {
      update.pause_collection = terms.paused ? { behavior: 'void' } : '';
    }
    // Its tax was decided when it was bought, and `STRIPE_TAX` may have changed since.
    if (before.automatic_tax.enabled !== this.#taxed) update.automatic_tax = { enabled: this.#taxed };
    const { discount } = terms;
    if (discount === null) {
      if ((before.discounts ?? []).length > 0) update.discounts = '';
    } else if (!holdsDiscount(before, discount)) update.discounts = [{ coupon: await this.#coupon(discount) }];
    if (Object.keys(update).length === 0) return subscriptionRecord(before);
    const path = `/v1/subscriptions/${encodeURIComponent(id)}`;
    try {
      return subscriptionRecord(await this.#stripe.post<StripeSubscription>(path, update));
    } catch (error) {
      const { automatic_tax: tax, ...rest } = update;
      if (tax === undefined || !(error instanceof StripeError) || error.refusal.code !== NO_TAX_LOCATION) throw error;
      // Stripe can't tell the tax without a whole address. What it charges can't wait for one.
      if (Object.keys(rest).length === 0) return subscriptionRecord(before);
      return subscriptionRecord(await this.#stripe.post<StripeSubscription>(path, rest));
    }
  }

  /**
   * Moves the card a page saved on the subscription to the customer, where the portal changes it. It is
   * the newest choice: after this the subscription has none of its own.
   */
  async #adoptCard(subscription: StripeSubscription): Promise<void> {
    const card = idOf(subscription.default_payment_method);
    const customerId = idOf(subscription.customer);
    if (card === null || customerId === null) return;
    await this.#stripe.post(`/v1/customers/${customerId}`, { invoice_settings: { default_payment_method: card } });
    await this.#stripe.post(`/v1/subscriptions/${subscription.id}`, { default_payment_method: '' });
  }

  async #end(id: string): Promise<void> {
    const before = await this.#subscription(id);
    if (!hasEnded(before)) await this.#stripe.delete(`/v1/subscriptions/${encodeURIComponent(id)}`);
    for (const status of ['draft', 'open']) {
      const owed = await this.#stripe.list<StripeInvoice>('/v1/invoices', { subscription: id, status });
      for (const invoice of owed) await this.giveUp(invoice.id);
    }
  }

  async #collect(chargeId: string): Promise<ChargeRecord> {
    const before = await this.#charged(chargeId);
    if (before.status !== 'waiting') return before;
    const path = `/v1/invoices/${encodeURIComponent(chargeId)}`;
    const { status } = await this.#stripe.get<StripeInvoice>(path);
    // From here on Stripe tries again by itself when the card is refused.
    if (status === 'draft') await this.#stripe.post(`${path}/finalize`, { auto_advance: true });
    if (before.amount.amountMinor > 0) await this.#pay(chargeId, null);
    return this.#charged(chargeId);
  }

  // Pages, records and the rest ---------------------------------------------------------------------------------

  async customerPage(input: { customerId: string; returnUrl: string }): Promise<ProviderPage> {
    this.#portal ??= await this.#portalConfiguration();
    const session = await this.#stripe.post<{ url: string }>('/v1/billing_portal/sessions', {
      customer: input.customerId,
      configuration: this.#portal,
      return_url: input.returnUrl,
    });
    return { url: session.url, fields: null };
  }

  /** The portal as we want it: the card, the address and the receipts. Tiers are changed with us. */
  // Two made at once do no harm, so it needs no idempotency key, which would repeat a failure for a day.
  async #portalConfiguration(): Promise<string> {
    const known = await this.#stripe.list<{ id: string; metadata: Record<string, string> | null }>(
      '/v1/billing_portal/configurations',
      { active: true },
    );
    const ours = known.find((candidate) => candidate.metadata?.[PORTAL.key] === PORTAL.version);
    if (ours !== undefined) return ours.id;
    const made = await this.#stripe.post<{ id: string }>('/v1/billing_portal/configurations', {
      features: {
        customer_update: { enabled: true, allowed_updates: ['address', 'email', 'name', 'tax_id'] },
        invoice_history: { enabled: true },
        payment_method_update: { enabled: true },
        subscription_cancel: { enabled: false },
        subscription_update: { enabled: false },
      },
      metadata: { [PORTAL.key]: PORTAL.version },
    });
    return made.id;
  }

  async read(ref: ProviderRef): Promise<ProviderRecord | null> {
    const id = encodeURIComponent(ref.id);
    const read = async <T>(path: string, record: (found: T) => ProviderRecord, params?: Params) => {
      const found = await this.#stripe.find<T>(`${path}/${id}`, params);
      return found === null ? null : record(found);
    };
    switch (ref.kind) {
      case 'checkout':
        return read<StripeSession>('/v1/checkout/sessions', checkoutRecord);
      case 'charge':
        return read<StripeInvoice>('/v1/invoices', chargeRecord, WITH_PAYMENT);
      case 'subscription':
        return read<StripeSubscription>('/v1/subscriptions', subscriptionRecord);
      case 'refund':
        return read<StripeRefund>('/v1/refunds', refundRecord);
      case 'dispute':
        return read<StripeDispute>('/v1/disputes', disputeRecord);
    }
  }

  async charges(from: Date, to: Date): Promise<ChargeRecord[]> {
    const invoices = await this.#stripe.list<StripeInvoice>('/v1/invoices', {
      created: { gte: from, lt: to },
      expand: ['data.payments'],
    });
    // Moving the renewal date writes an invoice of nothing, which is no charge.
    return invoices
      .filter((invoice) => !(invoice.billing_reason === 'subscription_update' && invoice.total === 0))
      .map(chargeRecord);
  }

  webhook(request: Request): Promise<ProviderMessage[]> {
    return readWebhook(request, this.#settings.webhookSecret, this.#settings.now?.() ?? new Date());
  }

  async check(): Promise<void> {
    await this.#stripe.get('/v1/prices', { limit: 1 });
  }

  /** Whether Stripe adds the sales tax. */
  get #taxed(): boolean {
    return this.#settings.tax === true;
  }

  #now(): number {
    return (this.#settings.now?.() ?? new Date()).getTime();
  }

  #error(kind: 'invalid_request' | 'unavailable', message: string): VendorError {
    return new VendorError({ kind, adapter: STRIPE_ID, message: `${STRIPE_ID}: ${message}` });
  }
}

/** The adapter with the settings given, or those in the environment. */
export function createStripeBilling(settings: StripeBillingSettings = stripeSettingsFromEnv()): StripeBilling {
  return new StripeBilling(settings);
}

function sameTerms(price: StripePrice, item: SoldItem): boolean {
  const interval = price.recurring?.interval ?? null;
  return (
    price.unit_amount === item.amount.amountMinor &&
    price.currency === item.amount.currency.toLowerCase() &&
    interval === item.interval &&
    (price.recurring?.interval_count ?? 1) === 1
  );
}

/** What makes an item another one to sell. */
const termsOf = ({ amount, interval }: SoldItem): string => `${amount.amountMinor} ${amount.currency} ${interval}`;

const isRefused = (error: unknown): boolean => error instanceof StripeError && error.kind === 'invalid_request';

const couponPrefix = (discount: Pick<SaleDiscount, 'id'>): string => `voice_${discount.id}_`;

/**
 * Whether the subscription has the discount for as many renewals as it should. Stripe counts months from
 * the day it was put on, so one that went on through a pause may end too early.
 */
function holdsDiscount(subscription: StripeSubscription, discount: SaleDiscount): boolean {
  const renewsAt = Math.max(...subscription.items.data.map((item) => item.current_period_end));
  return (subscription.discounts ?? []).some((held) => {
    if (typeof held === 'string' || !idOf(held.source.coupon)?.startsWith(couponPrefix(discount))) return false;
    if (held.end === null || discount.payments === null) return true;
    return monthsAfter(renewsAt, discount.payments - 1) < held.end;
  });
}

/** Whole months later, on the same day or the month's last, in UTC. */
function monthsAfter(seconds: number, months: number): number {
  const at = new Date(seconds * 1_000);
  const month = at.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(at.getUTCFullYear(), month + 1, 0)).getUTCDate();
  at.setUTCFullYear(at.getUTCFullYear(), month, Math.min(at.getUTCDate(), lastDay));
  return at.getTime() / 1_000;
}

/** Takes the first match out of the list. */
function take<T>(list: T[], match: (item: T) => boolean): T | undefined {
  const index = list.findIndex(match);
  return index === -1 ? undefined : list.splice(index, 1)[0];
}

/**
 * An amount before tax as lines of a credit note, over what earlier notes left of the invoice's lines;
 * null when they hold less. Stripe takes the discount off a credited line itself, so each names the
 * amount before it.
 */
function linesOf(
  lines: readonly StripeInvoiceLine[],
  notes: readonly StripeCreditNote[],
  amountMinor: number,
): Array<{ type: 'invoice_line_item'; invoice_line_item: string; amount: number }> | null {
  const credited = notes.filter((note) => note.status !== 'void').flatMap((note) => note.lines.data);
  const found = [];
  let left = amountMinor;
  for (const { id, amount, discount_amounts } of lines) {
    if (left === 0) break;
    const back = credited.filter((line) => line.invoice_line_item === id);
    const gross = amount - sumOf(back);
    const paid = amount - sumOf(discount_amounts ?? []);
    if (gross <= 0 || paid <= 0) continue;
    const net = Math.round((gross * paid) / amount);
    const part = Math.min(left, net);
    left -= part;
    found.push({
      type: 'invoice_line_item' as const,
      invoice_line_item: id,
      amount: part === net ? gross : Math.round((part * amount) / paid),
    });
  }
  return left === 0 && found.length > 0 ? found : null;
}

const sumOf = (amounts: ReadonlyArray<{ amount: number }>): number =>
  amounts.reduce((sum, { amount }) => sum + amount, 0);

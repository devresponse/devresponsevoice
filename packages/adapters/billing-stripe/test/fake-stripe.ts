// An HTTP-level fake of the parts of Stripe's API the adapter uses, built from its API reference: form
// bodies, `Idempotency-Key`, lists by page, `expand`, errors with their type and code, and signed
// webhooks. It keeps Stripe's own rules where the adapter leans on them: what can be finalized, voided
// or expired, the card each charge takes, the invoice of nothing a moved renewal writes, coupons that
// run out, and a credit note's share of the discount and the tax. `test/spec.ts` checks the adapter's
// requests against Stripe's published specification, which this fake can't stand for.

import { createHmac } from 'node:crypto';
import type { Money, VendorFailureKind } from '@devresponse/voice-contracts';
import type { BillingProviderDriver, CardAnswer, ProviderCatalogEntry } from '@devresponse/voice-contracts/suites';

/** The sales tax the fake adds when `automatic_tax` is on: Ontario's 13%. */
export const FAKE_TAX_PERCENT = 13;
const DAY = 86_400;

// biome-ignore lint/suspicious/noExplicitAny: Stripe's objects as JSON; the adapter's types say what they hold
type Json = Record<string, any>;

/** A request the adapter sent, as Stripe reads it. */
export interface SeenRequest {
  method: string;
  path: string;
  params: Json;
  idempotencyKey: string | null;
  version: string | null;
}

/** Requests that fail, whatever else the fake would answer. */
export interface Fault {
  method: string;
  path: RegExp;
  status: number;
  code?: string;
  /** How many of them. Default 1. */
  times?: number;
  /** Stripe does it all the same, and fails after that. */
  acts?: boolean;
}

export interface FakeStripeOptions {
  secretKey: string;
  webhookSecret: string;
  now?: () => Date;
}

class Refused extends Error {
  readonly status: number;
  readonly body: Json;
  constructor(status: number, body: Json) {
    super(JSON.stringify(body));
    this.status = status;
    this.body = body;
  }
}

const bad = (message: string, code?: string, param?: string): Refused =>
  new Refused(400, { type: 'invalid_request_error', message, code, param });

export class FakeStripe implements BillingProviderDriver {
  readonly requests: SeenRequest[] = [];
  readonly #options: FakeStripeOptions;
  readonly #objects = new Map<string, Json>();
  readonly #answers = new Map<string, { form: string; status: number; body: string }>();
  readonly #events: Json[] = [];
  readonly #failures: VendorFailureKind[] = [];
  #faults: Array<Fault & { left: number }> = [];
  #card: CardAnswer = 'paid';
  #count = 0;

  constructor(options: FakeStripeOptions) {
    this.#options = options;
  }

  // HTTP --------------------------------------------------------------------------------------------------

  readonly fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const form = request.method === 'GET' ? url.search.slice(1) : await request.text();
    const idempotencyKey = request.headers.get('idempotency-key');
    const seen = {
      method: request.method,
      path: url.pathname,
      params: decode(form),
      idempotencyKey,
      version: request.headers.get('stripe-version'),
    };
    const planned = this.#failures.shift();
    if (planned !== undefined) return failure(planned, request);
    if (request.headers.get('authorization') !== `Bearer ${this.#options.secretKey}`) {
      return answer(401, { error: { type: 'invalid_request_error', message: 'Invalid API Key provided' } });
    }
    this.requests.push(seen);
    const earlier = idempotencyKey === null ? undefined : this.#answers.get(idempotencyKey);
    if (earlier !== undefined) {
      if (earlier.form === form) return new Response(earlier.body, { status: earlier.status });
      return answer(400, { error: { type: 'idempotency_error', message: 'Keys can only be used with the same' } });
    }
    let status = 200;
    let body: Json;
    const fault = this.#faults.find(
      (one) => one.left > 0 && one.method === request.method && one.path.test(url.pathname),
    );
    if (fault !== undefined) fault.left -= 1;
    try {
      const failed = () => {
        const type = (fault?.status ?? 0) >= 500 ? 'api_error' : 'invalid_request_error';
        return new Refused(fault?.status ?? 0, { type, code: fault?.code, message: 'made to fail' });
      };
      if (fault !== undefined && fault.acts !== true) throw failed();
      body = this.#route(seen.method, seen.path.split('/').slice(2), seen.params);
      body = this.#expanded(structuredClone(body), seen.params.expand ?? []);
      if (fault !== undefined) throw failed();
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      status = error.status;
      body = { error: error.body };
    }
    const text = JSON.stringify(body);
    // Failures of its own too, for at least a day; a request it had no room for was never worked on.
    if (idempotencyKey !== null && status !== 429) this.#answers.set(idempotencyKey, { form, status, body: text });
    return new Response(text, { status, headers: { 'content-type': 'application/json' } });
  };

  #route(method: string, path: string[], params: Json): Json {
    const [resource = '', id = '', action = ''] = path;
    switch (`${method} ${resource}`) {
      case 'GET prices':
        return this.#list('price', params, (price) => {
          const keys: string[] | undefined = params.lookup_keys;
          return (
            (keys === undefined || keys.includes(price.lookup_key)) &&
            (params.active === undefined || String(price.active) === params.active)
          );
        });
      case 'POST prices':
        return id === ''
          ? this.#newPrice(params)
          : this.#change(this.#get(id, 'price'), { active: params.active === 'true' });
      case 'GET customers':
        if (action === '') return this.#get(id, 'customer');
        return this.#list('payment_method', params, (card) => card.customer === id);
      case 'POST customers':
        return this.#saveCustomer(id, params);
      case 'POST coupons':
        return this.#newCoupon(params);
      case 'GET checkout':
        if (action !== '') return this.#get(action, 'checkout.session');
        return this.#list('checkout.session', params, (session) => {
          const { customer, status } = params;
          return (
            (customer === undefined || session.customer === customer) &&
            (status === undefined || session.status === status)
          );
        });
      case 'POST checkout':
        if (action === '') return this.#newSession(params);
        return this.#expireSession(this.#get(action, 'checkout.session'));
      case 'GET invoices':
        if (id !== '') return this.#get(id, 'invoice');
        return this.#list('invoice', params, (invoice) => {
          const { customer, subscription, status, created } = params;
          return (
            (customer === undefined || invoice.customer === customer) &&
            (subscription === undefined || subscriptionOf(invoice) === subscription) &&
            (status === undefined || invoice.status === status) &&
            (created === undefined || (invoice.created >= Number(created.gte) && invoice.created < Number(created.lt)))
          );
        });
      case 'POST invoices':
        if (id === '') return this.#newInvoice(params);
        if (action === 'finalize') return this.#finalize(this.#get(id, 'invoice'), params.auto_advance === 'true');
        if (action === 'pay') return this.#payInvoice(this.#get(id, 'invoice'), params);
        if (action === 'void') return this.#voidInvoice(this.#get(id, 'invoice'));
        break;
      case 'DELETE invoices':
        return this.#deleteInvoice(this.#get(id, 'invoice'));
      case 'POST invoiceitems':
        return this.#newInvoiceItem(params);
      case 'GET subscriptions':
        return this.#get(id, 'subscription');
      case 'POST subscriptions':
        return this.#changeSubscription(this.#get(id, 'subscription'), params);
      case 'DELETE subscriptions':
        return this.#cancelSubscription(this.#get(id, 'subscription'));
      case 'GET refunds':
        if (id !== '') return this.#get(id, 'refund');
        return this.#list('refund', params, (refund) => refund.payment_intent === params.payment_intent);
      case 'POST refunds':
        return this.#newRefund(params);
      case 'GET credit_notes':
        if (id === 'preview') return this.#creditNote(params);
        return this.#list('credit_note', params, (note) => note.invoice === params.invoice);
      case 'POST credit_notes':
        return this.#newCreditNote(params);
      case 'GET disputes':
        return this.#get(id, 'dispute');
      case 'GET billing_portal':
        return this.#list('billing_portal.configuration', params, () => true);
      case 'POST billing_portal': {
        if (id === 'configurations') {
          return this.#add('bpc', 'billing_portal.configuration', {
            active: true,
            metadata: params.metadata ?? {},
            features: params.features,
          });
        }
        this.#get(params.customer, 'customer');
        this.#get(params.configuration, 'billing_portal.configuration');
        const session = this.#add('bps', 'billing_portal.session', { return_url: params.return_url });
        return Object.assign(session, { url: `https://billing.stripe.test/p/session/${session.id}` });
      }
    }
    throw new Refused(404, { type: 'invalid_request_error', message: `Unrecognized request URL (${method} ${path})` });
  }

  // Objects ------------------------------------------------------------------------------------------------

  #newId(prefix: string): string {
    this.#count += 1;
    return `${prefix}_${String(this.#count).padStart(14, '0')}`;
  }

  #seconds(): number {
    return Math.floor((this.#options.now?.() ?? new Date()).getTime() / 1_000);
  }

  #add(prefix: string, object: string, fields: Json, id = this.#newId(prefix)): Json {
    const added = { id, object, created: this.#seconds(), ...fields };
    this.#objects.set(id, added);
    return added;
  }

  #get(id: string, object: string): Json {
    const found = this.#objects.get(id);
    if (found?.object === object) return found;
    throw new Refused(404, {
      type: 'invalid_request_error',
      code: 'resource_missing',
      message: `No such ${object}: '${id}'`,
      param: 'id',
    });
  }

  #of(object: string): Json[] {
    return [...this.#objects.values()].filter((item) => item.object === object);
  }

  #change(object: Json, fields: Json): Json {
    return Object.assign(object, fields);
  }

  /** Newest first, as Stripe lists. */
  #list(object: string, params: Json, matches: (item: Json) => boolean): Json {
    const all = this.#of(object).filter(matches).reverse();
    const from =
      params.starting_after === undefined ? 0 : all.findIndex((item) => item.id === params.starting_after) + 1;
    const limit = Number(params.limit ?? 10);
    if (limit < 1 || limit > 100) throw bad('Invalid limit', undefined, 'limit');
    return { object: 'list', data: all.slice(from, from + limit), has_more: all.length > from + limit };
  }

  /** Puts the object in place of its ID along each path; `payments` is only there when asked for. */
  #expanded(body: Json, paths: string[]): Json {
    const invoices: Json[] = body.object === 'list' ? body.data : [body];
    const wanted = paths.some((path) => /^(data\.)?payments(\.|$)/.test(path));
    for (const item of invoices) if (item.object === 'invoice' && !wanted) delete item.payments;
    const walk = (at: Json[string], [name, ...rest]: string[]): void => {
      if (name === undefined || at == null) return;
      if (Array.isArray(at)) {
        for (const one of at) walk(one, [name, ...rest]);
        return;
      }
      const objectOf = (id: Json[string]) =>
        typeof id === 'string' ? structuredClone(this.#objects.get(id) ?? id) : id;
      at[name] = Array.isArray(at[name]) ? at[name].map(objectOf) : objectOf(at[name]);
      walk(at[name], rest);
    };
    for (const path of paths) walk(body, path.split('.'));
    return body;
  }

  #tell(type: string, object: Json): void {
    this.#events.push({
      id: this.#newId('evt'),
      object: 'event',
      type,
      created: this.#seconds(),
      data: { object: structuredClone(object) },
    });
  }

  // What the adapter asks for -------------------------------------------------------------------------------

  #newPrice(params: Json): Json {
    if (this.#of('price').some((price) => price.lookup_key === params.lookup_key)) {
      throw bad('A price already uses that lookup key.', undefined, 'lookup_key');
    }
    const { interval } = params.recurring ?? {};
    return this.#add('price', 'price', {
      active: true,
      currency: params.currency,
      lookup_key: params.lookup_key,
      metadata: params.metadata ?? {},
      recurring: interval === undefined ? null : { interval, interval_count: 1 },
      tax_behavior: params.tax_behavior,
      unit_amount: Number(params.unit_amount),
      name: params.product_data.name,
    });
  }

  #saveCustomer(id: string, params: Json): Json {
    const customer =
      id === ''
        ? this.#add('cus', 'customer', { metadata: {}, invoice_settings: { default_payment_method: null } })
        : this.#get(id, 'customer');
    const { invoice_settings, ...rest } = params;
    const card = invoice_settings?.default_payment_method;
    if (card === '') customer.invoice_settings.default_payment_method = null;
    else if (card !== undefined) {
      if (this.#get(card, 'payment_method').customer !== customer.id) throw bad('The card must be attached first.');
      customer.invoice_settings.default_payment_method = card;
    }
    return this.#change(customer, rest);
  }

  #newCoupon(params: Json): Json {
    if (this.#objects.has(params.id)) throw bad('Coupon already exists.', 'resource_already_exists');
    if ((params.duration === 'repeating') !== (params.duration_in_months !== undefined)) throw bad('duration');
    return this.#add('', 'coupon', { ...params, times_redeemed: 0 }, params.id);
  }

  #newSession(params: Json): Json {
    this.#get(params.customer, 'customer');
    if (params.mode === 'setup' && params.line_items !== undefined) throw bad('line_items', undefined, 'mode');
    const lines: Json[] = (params.mode === 'setup' ? [] : params.line_items).map((line: Json) => ({
      price: this.#get(line.price, 'price'),
      quantity: Number(line.quantity),
    }));
    const recurring = lines.some(({ price }) => price.recurring !== null);
    if (recurring !== (params.mode === 'subscription'))
      throw bad('The mode and the prices disagree.', undefined, 'mode');
    if (lines.some(({ price }) => !price.active)) throw bad('The price is inactive.', undefined, 'line_items');
    const left = Number(params.expires_at) - this.#seconds();
    if (left < 1_800 || left > DAY)
      throw bad('expires_at must be 30 minutes to 24 hours away.', undefined, 'expires_at');
    const coupon = params.discounts?.[0]?.coupon;
    if (coupon !== undefined) this.#get(coupon, 'coupon');
    const session = this.#add('cs', 'checkout.session', {
      amount_total: null,
      customer: params.customer,
      expires_at: Number(params.expires_at),
      invoice: null,
      metadata: params.metadata ?? {},
      mode: params.mode,
      payment_status: 'unpaid',
      status: 'open',
      subscription: null,
      asked: params,
      lines,
    });
    return Object.assign(session, { url: `https://checkout.stripe.test/c/pay/${session.id}` });
  }

  #expireSession(session: Json): Json {
    if (session.status !== 'open') throw bad('Only Checkout Sessions with a status in ["open"] can be expired.');
    this.#change(session, { status: 'expired', url: null });
    this.#tell('checkout.session.expired', session);
    return session;
  }

  #newInvoice(params: Json): Json {
    this.#get(params.customer, 'customer');
    const invoice = this.#invoice({
      customer: params.customer,
      currency: params.currency,
      metadata: params.metadata ?? {},
      auto_advance: params.auto_advance === 'true',
      taxed: params.automatic_tax?.enabled === 'true',
      billing_reason: 'manual',
    });
    this.#tell('invoice.created', invoice);
    return invoice;
  }

  #deleteInvoice(invoice: Json): Json {
    if (invoice.status !== 'draft') throw bad('You can only delete draft invoices.');
    if (subscriptionOf(invoice) !== null) throw bad("You can't delete invoices created by subscriptions.");
    this.#objects.delete(invoice.id);
    return { id: invoice.id, object: 'invoice', deleted: true };
  }

  #invoice(fields: Json): Json {
    return this.#add('in', 'invoice', {
      attempted: false,
      hosted_invoice_url: null,
      lines: { object: 'list', data: [], has_more: false },
      next_payment_attempt: null,
      number: null,
      parent: null,
      payments: { object: 'list', data: [] },
      status: 'draft',
      status_transitions: { paid_at: null },
      total: 0,
      total_excluding_tax: 0,
      ...fields,
    });
  }

  #newInvoiceItem(params: Json): Json {
    const invoice = this.#get(params.invoice, 'invoice');
    if (invoice.status !== 'draft' || invoice.customer !== params.customer) throw bad('The invoice is not editable.');
    const now = this.#seconds();
    this.#addLines(
      invoice,
      [{ amount: Number(params.amount), parent: { type: 'invoice_item_details' }, period: { start: now, end: now } }],
      null,
    );
    return this.#add('ii', 'invoiceitem', { invoice: invoice.id });
  }

  /** Adds lines, their share of the discount, and the tax on what is left. */
  #addLines(invoice: Json, lines: Json[], coupon: Json | null): void {
    const sum = lines.reduce((total, line) => total + line.amount, 0);
    let off = 0;
    if (coupon !== null) {
      off =
        coupon.percent_off === undefined
          ? Number(coupon.amount_off)
          : Math.round((sum * Number(coupon.percent_off)) / 100);
      off = Math.min(off, sum);
    }
    let left = off;
    for (const [index, line] of lines.entries()) {
      const part = index === lines.length - 1 ? left : Math.round((off * line.amount) / Math.max(1, sum));
      left -= part;
      invoice.lines.data.push({
        id: this.#newId('il'),
        discount_amounts: part === 0 ? [] : [{ amount: part }],
        ...line,
      });
    }
    invoice.total_excluding_tax += sum - off;
    invoice.total = withTax(invoice.total_excluding_tax, invoice.taxed);
  }

  #finalize(invoice: Json, autoAdvance: boolean): Json {
    if (invoice.status !== 'draft') throw bad('This invoice is already finalized.', 'invoice_not_editable');
    this.#change(invoice, {
      status: 'open',
      auto_advance: autoAdvance,
      number: `VOICE-${String(this.#of('invoice').indexOf(invoice) + 1).padStart(4, '0')}`,
      hosted_invoice_url: `https://invoice.stripe.test/i/${invoice.id}`,
    });
    if (invoice.total === 0) this.#paid(invoice);
    return invoice;
  }

  #payInvoice(invoice: Json, params: Json): Json {
    if (invoice.status === 'paid') throw bad('Invoice is already paid', 'invoice_already_paid');
    if (invoice.status !== 'open') throw bad('Only open invoices can be paid.');
    const card = params.payment_method ?? this.#cardOf(invoice);
    if (card === null) throw bad('Cannot charge a customer that has no active card', 'missing');
    if (this.#get(card, 'payment_method').customer !== invoice.customer) throw bad('Not a card of this customer');
    if (this.#try(invoice, this.#card)) return invoice;
    const asks = this.#card === 'confirm';
    throw new Refused(402, {
      type: 'card_error',
      code: asks ? 'authentication_required' : 'card_declined',
      decline_code: asks ? 'authentication_required' : 'generic_decline',
      message: 'Your card was declined.',
    });
  }

  #voidInvoice(invoice: Json): Json {
    if (invoice.status !== 'open' && invoice.status !== 'uncollectible')
      throw bad('You can only pass in open invoices.');
    this.#change(invoice, { status: 'void', next_payment_attempt: null });
    this.#tell('invoice.voided', invoice);
    return invoice;
  }

  /** The subscription's own card, or else the customer's. */
  #cardOf(invoice: Json): string | null {
    const id = subscriptionOf(invoice);
    const own = id === null ? null : this.#get(id, 'subscription').default_payment_method;
    return own ?? this.#get(invoice.customer, 'customer').invoice_settings.default_payment_method;
  }

  /** The bank's answer to a charge; true when it was paid. */
  #try(invoice: Json, card: CardAnswer): boolean {
    let payment = invoice.payments.data[0];
    if (payment === undefined) {
      const intent = this.#add('pi', 'payment_intent', {
        status: 'requires_payment_method',
        last_payment_error: null,
        invoice: invoice.id,
      });
      payment = { status: 'open', payment: { type: 'payment_intent', payment_intent: intent.id } };
      invoice.payments.data.push(payment);
    }
    const intent = this.#get(payment.payment.payment_intent, 'payment_intent');
    invoice.attempted = true;
    if (card === 'paid') {
      this.#change(intent, { status: 'succeeded', last_payment_error: null, amount: invoice.total });
      payment.status = 'paid';
      this.#paid(invoice);
      return true;
    }
    const code = card === 'confirm' ? 'authentication_required' : 'card_declined';
    this.#change(intent, { last_payment_error: { type: 'card_error', code } });
    invoice.next_payment_attempt = invoice.auto_advance ? this.#seconds() + 3 * DAY : null;
    this.#late(invoice, 'past_due');
    this.#tell('invoice.payment_failed', invoice);
    return false;
  }

  #paid(invoice: Json): void {
    this.#change(invoice, {
      status: 'paid',
      attempted: true,
      next_payment_attempt: null,
      status_transitions: { paid_at: this.#seconds() },
    });
    this.#late(invoice, 'active');
    this.#tell('invoice.paid', invoice);
  }

  #late(invoice: Json, status: 'active' | 'past_due'): void {
    const id = subscriptionOf(invoice);
    if (id === null) return;
    const subscription = this.#get(id, 'subscription');
    if (subscription.status === 'canceled' || subscription.status === 'trialing' || subscription.status === status)
      return;
    subscription.status = status;
    this.#tell('customer.subscription.updated', subscription);
  }

  #changeSubscription(subscription: Json, params: Json): Json {
    if (subscription.status === 'canceled') throw bad('A canceled subscription can only update its metadata.');
    if (params.default_payment_method !== undefined) {
      subscription.default_payment_method = params.default_payment_method || null;
    }
    if (params.cancel_at_period_end !== undefined) {
      subscription.cancel_at_period_end = params.cancel_at_period_end === 'true';
    }
    if (params.automatic_tax !== undefined) {
      subscription.automatic_tax = { enabled: params.automatic_tax.enabled === 'true' };
    }
    if (params.pause_collection !== undefined) subscription.pause_collection = params.pause_collection || null;
    if (params.items !== undefined) this.#changeItems(subscription, params);
    if (params.discounts === '') subscription.discounts = [];
    else if (params.discounts !== undefined) {
      // Some moment into the paid period, also when nothing has moved the clock since it began.
      const start = Math.max(this.#seconds(), subscription.items.data[0].current_period_start + 1);
      this.#putDiscount(subscription, this.#get(params.discounts[0].coupon, 'coupon'), start);
    }
    this.#tell('customer.subscription.updated', subscription);
    return subscription;
  }

  #changeItems(subscription: Json, params: Json): void {
    const items: Json[] = subscription.items.data;
    const { current_period_start, current_period_end } = items[0] as Json;
    const interval = items[0]?.price.recurring.interval;
    for (const change of params.items as Json[]) {
      const index = items.findIndex((item) => item.id === change.id);
      if (change.id !== undefined && index === -1) throw bad('No such subscription item', 'resource_missing');
      if (change.deleted === 'true') {
        items.splice(index, 1);
        continue;
      }
      const price = this.#get(change.price, 'price');
      if (items.some((item, at) => at !== index && item.price.id === price.id))
        throw bad('Cannot add multiple items with the same price');
      const fields = { price, quantity: Number(change.quantity ?? 1), current_period_start, current_period_end };
      if (index === -1) items.push({ id: this.#newId('si'), ...fields });
      else this.#change(items[index] as Json, fields);
    }
    if (new Set(items.map((item) => item.price.recurring.interval)).size > 1)
      throw bad('Prices must have the same interval');
    if (params.proration_behavior !== 'none') throw new Error('the adapter never prorates');
    if (params.trial_end !== undefined) {
      // Stripe starts a trial now, and writes its invoice of nothing.
      const start = this.#seconds();
      for (const item of items)
        Object.assign(item, { current_period_start: start, current_period_end: Number(params.trial_end) });
      subscription.status = 'trialing';
      this.#subscriptionInvoice(subscription, 'subscription_update', {
        amount: 0,
        start,
        end: Number(params.trial_end),
      });
    } else if (items[0]?.price.recurring.interval !== interval) {
      throw new Error('Stripe would start the new period now');
    }
  }

  #cancelSubscription(subscription: Json): Json {
    if (subscription.status === 'canceled')
      throw new Refused(404, {
        type: 'invalid_request_error',
        code: 'resource_missing',
        message: 'No such subscription',
      });
    this.#change(subscription, { status: 'canceled', ended_at: this.#seconds() });
    for (const invoice of this.#of('invoice'))
      if (subscriptionOf(invoice) === subscription.id) invoice.auto_advance = false;
    this.#tell('customer.subscription.deleted', subscription);
    return subscription;
  }

  /** An invoice of the subscription's items for a period, or of nothing. */
  #subscriptionInvoice(subscription: Json, reason: string, of: { amount?: 0; start: number; end: number }): Json {
    const invoice = this.#invoice({
      customer: subscription.customer,
      currency: subscription.items.data[0].price.currency,
      metadata: {},
      auto_advance: true,
      taxed: subscription.automatic_tax.enabled,
      billing_reason: reason,
      parent: {
        type: 'subscription_details',
        subscription_details: { metadata: { ...subscription.metadata }, subscription: subscription.id },
      },
    });
    subscription.latest_invoice = invoice.id;
    const coupon = of.amount === undefined ? this.#discountAt(subscription, of.start) : null;
    const lines = subscription.items.data.map((item: Json) => ({
      amount: of.amount ?? item.price.unit_amount * item.quantity,
      parent: { type: 'subscription_item_details' },
      period: { start: of.start, end: of.end },
    }));
    this.#addLines(invoice, lines, coupon);
    this.#tell('invoice.created', invoice);
    if (of.amount === 0) this.#finalize(invoice, true);
    return invoice;
  }

  /** Puts a discount on the subscription in place of the ones it has. Its months count from `start`. */
  #putDiscount(subscription: Json, coupon: Json, start: number): void {
    const months = coupon.duration === 'repeating' ? Number(coupon.duration_in_months) : null;
    let end: number | null = months === null ? null : start;
    for (let month = 0; end !== null && month < (months ?? 0); month += 1) end = later(start, end, 'month');
    const discount = this.#add('di', 'discount', { start, end, source: { type: 'coupon', coupon: coupon.id } });
    subscription.discounts = [discount.id];
  }

  /** What comes off a payment made at `at`; a discount that is over leaves the subscription. */
  #discountAt(subscription: Json, at: number): Json | null {
    const [id] = subscription.discounts;
    if (id === undefined) return null;
    const { end, source } = this.#get(id, 'discount');
    const coupon = this.#get(source.coupon, 'coupon');
    const over = end !== null && at >= end;
    if (over || coupon.duration === 'once') subscription.discounts = [];
    return over ? null : coupon;
  }

  #newRefund(params: Json): Json {
    const intent = this.#get(params.payment_intent, 'payment_intent');
    const amount = Number(params.amount);
    const before = this.#of('refund').filter((refund) => refund.payment_intent === intent.id);
    if (before.reduce((sum, refund) => sum + refund.amount, 0) + amount > intent.amount) {
      throw bad('Refund amount is greater than unrefunded amount on charge');
    }
    const refund = this.#add('re', 'refund', {
      amount,
      currency: 'cad',
      metadata: params.metadata ?? {},
      payment_intent: intent.id,
      status: 'succeeded',
    });
    this.#tell('refund.created', refund);
    return refund;
  }

  #creditNote(params: Json): Json {
    const invoice = this.#get(params.invoice, 'invoice');
    let net = 0;
    const data = (params.lines as Json[]).map((asked) => {
      const line = invoice.lines.data.find((one: Json) => one.id === asked.invoice_line_item);
      const amount = Number(asked.amount);
      const before = this.#of('credit_note')
        .flatMap((note) => note.lines.data)
        .filter((one: Json) => one.invoice_line_item === line.id);
      if (amount + before.reduce((sum: number, one: Json) => sum + one.amount, 0) > line.amount)
        throw bad('More than the line has left');
      const off = line.discount_amounts.reduce((sum: number, one: Json) => sum + one.amount, 0);
      const discount_amount = Math.round((off * amount) / line.amount);
      net += amount - discount_amount;
      return { id: this.#newId('cnli'), invoice_line_item: line.id, amount, discount_amount };
    });
    const total = withTax(net, invoice.taxed);
    return {
      id: this.#newId('cn'),
      object: 'credit_note',
      invoice: invoice.id,
      status: 'issued',
      metadata: params.metadata ?? {},
      memo: params.memo,
      total,
      total_excluding_tax: net,
      lines: { data },
    };
  }

  #newCreditNote(params: Json): Json {
    const note = this.#creditNote(params);
    const back = (params.refunds as Json[]).reduce((sum, one) => sum + Number(one.amount_refunded), 0);
    if (back !== note.total) throw bad('The sum of refunds must equal the credit note amount');
    this.#objects.set(note.id, note);
    return note;
  }

  // The provider's side (BillingProviderDriver) ----------------------------------------------------------------

  cards(card: CardAnswer): void {
    this.#card = card;
  }

  pay(checkoutId: string): void {
    const session = this.#get(checkoutId, 'checkout.session');
    if (session.status !== 'open') throw new Error('the page is closed');
    if (this.#card !== 'paid') return;
    if (session.mode === 'setup') {
      this.#add('pm', 'payment_method', { type: 'card', customer: session.customer });
      this.#change(session, { status: 'complete', payment_status: 'no_payment_required', url: null });
      this.#tell('checkout.session.completed', session);
      return;
    }
    const { asked } = session;
    const recurring = session.mode === 'subscription';
    const keeps = recurring || asked.payment_intent_data?.setup_future_usage === 'off_session';
    const card = this.#add('pm', 'payment_method', { type: 'card', customer: keeps ? session.customer : null });
    const taxed = asked.automatic_tax?.enabled === 'true';
    const coupon = asked.discounts === undefined ? null : this.#get(asked.discounts[0].coupon, 'coupon');
    let invoice: Json;
    if (recurring) {
      const start = this.#seconds();
      const end = later(start, start, session.lines[0].price.recurring.interval);
      const subscription = this.#add('sub', 'subscription', {
        status: 'active',
        cancel_at_period_end: false,
        customer: session.customer,
        default_payment_method: card.id,
        ended_at: null,
        items: {
          object: 'list',
          data: session.lines.map((line: Json) => ({
            id: this.#newId('si'),
            ...line,
            current_period_start: start,
            current_period_end: end,
          })),
        },
        metadata: asked.subscription_data.metadata,
        pause_collection: null,
        discounts: [],
        automatic_tax: { enabled: taxed },
        anchor: start,
      });
      session.subscription = subscription.id;
      if (coupon !== null) this.#putDiscount(subscription, coupon, start);
      this.#tell('customer.subscription.created', subscription);
      invoice = this.#subscriptionInvoice(subscription, 'subscription_create', { start, end });
    } else {
      const now = this.#seconds();
      invoice = this.#invoice({
        customer: session.customer,
        currency: 'cad',
        metadata: asked.invoice_creation.invoice_data.metadata,
        taxed,
        billing_reason: 'manual',
      });
      const lines = session.lines.map(({ price, quantity }: Json) => ({
        amount: price.unit_amount * quantity,
        parent: { type: 'invoice_item_details' },
        period: { start: now, end: now },
      }));
      this.#addLines(invoice, lines, coupon);
    }
    this.#finalize(invoice, true);
    if (invoice.status !== 'paid') this.#try(invoice, 'paid');
    this.#change(session, {
      status: 'complete',
      payment_status: 'paid',
      url: null,
      invoice: invoice.id,
      amount_total: invoice.total,
    });
    this.#tell('checkout.session.completed', session);
  }

  expire(checkoutId: string): void {
    this.#expireSession(this.#get(checkoutId, 'checkout.session'));
  }

  payCharge(chargeId: string): void {
    const invoice = this.#get(chargeId, 'invoice');
    if (invoice.status !== 'open') throw new Error('nothing to pay');
    this.#try(invoice, 'paid');
  }

  sells(): ProviderCatalogEntry[] {
    return this.#of('price').map((price) => ({
      itemId: price.lookup_key,
      name: price.name,
      interval: price.recurring?.interval ?? null,
      amount: { amountMinor: price.unit_amount, currency: price.currency.toUpperCase() } as Money,
      onSale: price.active,
    }));
  }

  customer(customerId: string): { name: string; email: string } | null {
    const { name, email } = this.#get(customerId, 'customer');
    return { name, email };
  }

  takeWebhooks(options: { secret?: string; offsetMs?: number } = {}): Request[] {
    return this.#events.splice(0).map((event) => this.sign(event, options));
  }

  /** An event as Stripe delivers it. */
  sign(event: Json, options: { secret?: string; offsetMs?: number } = {}): Request {
    const body = JSON.stringify(event);
    const at = this.#seconds() + Math.floor((options.offsetMs ?? 0) / 1_000);
    const mac = createHmac('sha256', options.secret ?? this.#options.webhookSecret)
      .update(`${at}.${body}`)
      .digest('hex');
    return new Request('https://voice.example.com/hooks/billing/stripe', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': `t=${at},v1=${mac},v0=${'0'.repeat(64)}` },
      body,
    });
  }

  renew(subscriptionId: string): string | null {
    const subscription = this.#get(subscriptionId, 'subscription');
    const items: Json[] = subscription.items.data;
    const start = items[0]?.current_period_end;
    if (subscription.cancel_at_period_end) {
      this.#change(subscription, { status: 'canceled', ended_at: start });
      this.#tell('customer.subscription.deleted', subscription);
      return null;
    }
    if (subscription.status === 'trialing') this.#change(subscription, { status: 'active', anchor: start });
    const end = later(subscription.anchor, start, items[0]?.price.recurring.interval);
    for (const item of items) Object.assign(item, { current_period_start: start, current_period_end: end });
    this.#tell('customer.subscription.updated', subscription);
    const invoice = this.#subscriptionInvoice(subscription, 'subscription_cycle', { start, end });
    if (subscription.pause_collection?.behavior === 'void') {
      this.#finalize(invoice, false);
      this.#voidInvoice(invoice);
    }
    return invoice.id;
  }

  tryCharge(chargeId: string): void {
    const invoice = this.#get(chargeId, 'invoice');
    if (invoice.status === 'draft') this.#finalize(invoice, true);
    if (invoice.status === 'open') this.#try(invoice, this.#cardOf(invoice) === null ? 'card' : this.#card);
  }

  stopTrying(chargeId: string): void {
    const invoice = this.#get(chargeId, 'invoice');
    this.#change(invoice, { status: 'uncollectible', next_payment_attempt: null });
    this.#tell('invoice.marked_uncollectible', invoice);
    this.#cancelSubscription(this.#get(subscriptionOf(invoice) ?? '', 'subscription'));
  }

  dispute(paymentId: string): string {
    const { amount } = this.#get(paymentId, 'payment_intent');
    const dispute = this.#add('du', 'dispute', {
      amount,
      currency: 'cad',
      payment_intent: paymentId,
      status: 'needs_response',
    });
    this.#tell('charge.dispute.created', dispute);
    return dispute.id;
  }

  decide(disputeId: string, status: string): void {
    this.#tell('charge.dispute.closed', this.#change(this.#get(disputeId, 'dispute'), { status }));
  }

  failNext(kind: VendorFailureKind): void {
    this.#failures.push(kind);
  }

  /** Makes some later request fail, such as the second of the four that a charge takes. */
  failOn(fault: Fault): void {
    this.#faults.push({ ...fault, left: fault.times ?? 1 });
  }

  /** Stripe is well again. */
  recover(): void {
    this.#faults = [];
  }
}

const subscriptionOf = (invoice: Json): string | null => invoice.parent?.subscription_details?.subscription ?? null;
const withTax = (amount: number, taxed: boolean): number =>
  amount + (taxed ? Math.round((amount * FAKE_TAX_PERCENT) / 100) : 0);

/** The end of the period that starts at `start`, on the anchor's day of the month or the month's last. */
function later(anchor: number, start: number, interval: 'month' | 'year'): number {
  const from = new Date(anchor * 1_000);
  const at = new Date(start * 1_000);
  const months = (at.getUTCFullYear() - from.getUTCFullYear()) * 12 + at.getUTCMonth() - from.getUTCMonth();
  const month = from.getUTCMonth() + months + (interval === 'year' ? 12 : 1);
  const lastDay = new Date(Date.UTC(from.getUTCFullYear(), month + 1, 0)).getUTCDate();
  const end = new Date(from);
  end.setUTCFullYear(from.getUTCFullYear(), month, Math.min(from.getUTCDate(), lastDay));
  return end.getTime() / 1_000;
}

/** `a[b][0][c]=d` as nested objects and lists. */
export function decode(form: string): Json {
  const root: Json = {};
  for (const [name, value] of new URLSearchParams(form)) {
    const path = name.replaceAll(']', '').split('[');
    let at = root;
    for (const [index, key] of path.entries()) {
      const next = path[index + 1];
      if (next === undefined) at[key] = value;
      else {
        at[key] ??= /^\d+$/.test(next) ? [] : {};
        at = at[key];
      }
    }
  }
  return root;
}

const answer = (status: number, body: Json, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** Kept here, because nothing else holds a request nobody answers: once collected, it is never aborted. */
const unanswered: Request[] = [];

/** The failure as Stripe sends it. */
function failure(kind: VendorFailureKind, request: Request): Response | Promise<Response> {
  const refused = (status: number, type: string, code?: string) =>
    answer(status, { error: { type, code, message: 'made to fail' } });
  switch (kind) {
    case 'auth':
      return refused(401, 'invalid_request_error');
    case 'quota':
      return refused(400, 'invalid_request_error', 'account_closed');
    case 'rate_limited':
      return answer(
        429,
        { error: { type: 'invalid_request_error', code: 'rate_limit', message: 'Too many requests' } },
        { 'retry-after': '2' },
      );
    case 'timeout':
      unanswered.push(request);
      return new Promise((_, reject) => {
        request.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    case 'not_found':
      return refused(404, 'invalid_request_error', 'resource_missing');
    case 'invalid_request':
      return refused(400, 'invalid_request_error');
    case 'unavailable':
      return refused(503, 'api_error');
  }
}

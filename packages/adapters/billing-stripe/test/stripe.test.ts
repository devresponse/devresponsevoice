// The Stripe adapter against an HTTP-level fake of Stripe's API (test/fake-stripe.ts): the
// BillingProvider contract with and without Stripe Tax, and what the suite doesn't cover. Keys are
// made-up test values, built at run time.

import {
  type CheckoutRequest,
  INBOUND_WEBHOOKS,
  type SaleDiscount,
  Secret,
  type SoldItem,
  type VendorError,
} from '@devresponse/voice-contracts';
import { billingProviderContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { encodeParams } from '../src/client.ts';
import {
  createStripeBilling,
  STRIPE_EVENTS,
  STRIPE_VERSION,
  type StripeBillingSettings,
  stripeSettingsFromEnv,
} from '../src/index.ts';
import { decode, FakeStripe } from './fake-stripe.ts';

const KEY = ['sk', 'test', 'madeUpStripeKey'].join('_');
const WEBHOOK_SECRET = ['whsec', 'madeUpSigningSecret'].join('_');

function setup(overrides: Partial<StripeBillingSettings> = {}) {
  const vendor = new FakeStripe({ secretKey: KEY, webhookSecret: WEBHOOK_SECRET, ...given(overrides.now) });
  const subject = createStripeBilling({
    secretKey: new Secret(KEY),
    webhookSecret: new Secret(WEBHOOK_SECRET),
    tax: true,
    baseUrl: 'https://api.stripe.test',
    fetch: vendor.fetch,
    timeoutMs: 100,
    ...overrides,
  });
  return { vendor, subject };
}
const given = (now: (() => Date) | undefined) => (now === undefined ? {} : { now });

for (const tax of [true, false]) {
  billingProviderContract(`stripe (HTTP fake, Stripe Tax ${tax ? 'on' : 'off'})`, {
    create: () => {
      const { subject, vendor } = setup({ tax });
      return { subject, driver: vendor };
    },
  });
}

const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
const STARTER: SoldItem = { id: 'starter-month-cad@1', name: 'Starter', interval: 'month', amount: cad(3_700) };
const PRO: SoldItem = { id: 'pro-month-cad@1', name: 'Pro', interval: 'month', amount: cad(8_700) };
const PRO_YEAR: SoldItem = { id: 'pro-year-cad@1', name: 'Pro', interval: 'year', amount: cad(87_000) };
const NUMBER: SoldItem = { id: 'extra-number-month-cad@1', name: 'Number', interval: 'month', amount: cad(300) };
const PACK: SoldItem = { id: 'pack-1000-cad@1', name: '1,000 AI credits', interval: null, amount: cad(2_000) };

type World = ReturnType<typeof setup>;

const customer = ({ subject }: World) =>
  subject.saveCustomer({ customerId: null, orgId: 'org_1', name: 'Example Bakery', email: 'billing@example.com' });

async function order(world: World, orderId: string, of: Partial<CheckoutRequest> = {}): Promise<CheckoutRequest> {
  return {
    orderId,
    orgId: 'org_1',
    customerId: of.customerId ?? (await customer(world)),
    lines: [{ item: PACK, quantity: 1 }],
    discount: null,
    tax: null,
    keepCard: false,
    returnUrl: 'https://voice.example.com/billing?paid=1',
    cancelUrl: 'https://voice.example.com/billing',
    expiresAt: new Date(Date.now() + 3_600_000),
    ...of,
  };
}

async function buy(world: World, orderId: string, of: Partial<CheckoutRequest> = {}) {
  const request = await order(world, orderId, of);
  const { checkoutId } = await world.subject.checkout(request);
  world.vendor.pay(checkoutId);
  const checkout = await world.subject.read({ kind: 'checkout', id: checkoutId });
  if (checkout?.kind !== 'checkout') throw new Error('no checkout');
  return { request, checkout, chargeId: checkout.chargeId ?? '', subscriptionId: checkout.subscriptionId ?? '' };
}

const failureOf = async (call: Promise<unknown>): Promise<VendorError> =>
  (await call.then(
    () => new Error('it resolved'),
    (error: unknown) => error,
  )) as VendorError;

const sent = ({ vendor }: World, method: string, path: RegExp) =>
  vendor.requests.filter((request) => request.method === method && path.test(request.path));

describe('stripe: settings', () => {
  it('starts without its keys: nothing can be bought, and every call names the missing one', async () => {
    const subject = createStripeBilling(stripeSettingsFromEnv({}));
    expect(subject.mode).toBeNull();
    const failure = await failureOf(subject.check());
    expect(failure).toMatchObject({ kind: 'auth', adapter: 'stripe' });
    expect(failure.message).toContain('STRIPE_SECRET_KEY');
    const request = new Request('https://voice.example.com/hooks', { method: 'POST', body: '{}' });
    expect((await failureOf(subject.webhook(request))).message).toContain('STRIPE_WEBHOOK_SECRET');
  });

  it('reads them from the environment, and the key says whether the money is real', () => {
    const of = (key: string) => createStripeBilling(stripeSettingsFromEnv({ STRIPE_SECRET_KEY: key }));
    expect(of(KEY).mode).toBe('test');
    expect(of(['rk', 'live', 'restricted'].join('_')).mode).toBe('live');
    expect(stripeSettingsFromEnv({}).tax).toBe(false);
    const more = stripeSettingsFromEnv({ STRIPE_TAX: 'on', STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET });
    expect([more.tax, more.webhookSecret?.reveal()]).toEqual([true, WEBHOOK_SECRET]);
    expect(() => stripeSettingsFromEnv({ STRIPE_SECRET_KEY: 'pk_test_public' })).toThrow('STRIPE_SECRET_KEY');
  });
});

describe('stripe: requests', () => {
  it('names the API version, nests parameters as forms, and never repeats an order', async () => {
    const world = setup();
    const request = await order(world, 'order_1');
    await world.subject.checkout(request);
    expect(new Set(world.vendor.requests.map(({ version }) => version))).toEqual(new Set([STRIPE_VERSION]));
    const [page] = sent(world, 'POST', /checkout/);
    expect(page).toMatchObject({
      idempotencyKey: 'checkout:order_1',
      params: {
        mode: 'payment',
        line_items: [{ quantity: '1' }],
        automatic_tax: { enabled: 'true' },
        allowed_payment_method_types: ['card'],
        customer_update: { address: 'auto' },
        metadata: { voice_order: 'order_1', voice_org: 'org_1' },
        invoice_creation: { enabled: 'true', invoice_data: { metadata: { voice_order: 'order_1' } } },
      },
    });
    expect(page?.params.payment_intent_data).toBeUndefined();
    const params = { a: { b: [{ c: true }, { c: '' }] }, at: new Date(1_500), none: null, not: undefined };
    expect(encodeParams(params)).toBe('a%5Bb%5D%5B0%5D%5Bc%5D=true&a%5Bb%5D%5B1%5D%5Bc%5D=&at=1');
    expect(decode(encodeParams(params))).toEqual({ a: { b: [{ c: 'true' }, { c: '' }] }, at: '1' });
  });

  it('a failure names the codes and never the words or IDs of the request', async () => {
    const world = setup();
    const id = 'cus_00000000000099';
    const failure = await failureOf(
      world.subject.saveCustomer({ customerId: id, orgId: 'org_1', name: 'Example', email: 'billing@example.com' }),
    );
    expect(failure).toMatchObject({ kind: 'not_found', status: 404 });
    expect(failure.message).toBe('stripe: POST /v1/customers/cus_… answered 404 (resource_missing, id)');
  });

  it('says how long to wait when Stripe is busy, and calls an account that can’t charge quota', async () => {
    const { subject, vendor } = setup();
    vendor.failNext('rate_limited');
    expect(await failureOf(subject.check())).toMatchObject({ kind: 'rate_limited', retryAfterMs: 2_000 });
    vendor.failNext('quota');
    expect((await failureOf(subject.check())).kind).toBe('quota');
  });

  it('reads every page of a list', async () => {
    const world = setup();
    const items = Array.from({ length: 23 }, (_, index) => ({ ...PACK, id: `pack-${index}-cad@1` }));
    await world.subject.syncCatalog(items, { dryRun: false });
    expect(await world.subject.syncCatalog(items, { dryRun: false })).toEqual([]);
    const { customerId } = (await buy(world, 'order_0', { keepCard: true })).request;
    for (let index = 1; index <= 104; index += 1) {
      const amount = cad(1_000 + index);
      await world.subject.charge({
        orderId: `order_${index}`,
        orgId: 'org_1',
        customerId,
        description: 'x',
        amount,
        tax: null,
        startedBy: 'customer',
      });
    }
    expect(await world.subject.charges(new Date(0), new Date('2100-01-01T00:00:00Z'))).toHaveLength(105);
  });
});

describe('stripe: the catalog', () => {
  it('puts an item back on sale with the price it had', async () => {
    const world = setup();
    await world.subject.syncCatalog([STARTER, PACK], { dryRun: false });
    await world.subject.syncCatalog([STARTER], { dryRun: false });
    const back = await world.subject.syncCatalog([STARTER, PACK], { dryRun: false });
    expect(back.map(({ itemId, action }) => [itemId, action])).toEqual([[PACK.id, 'create']]);
    expect(world.vendor.sells()).toHaveLength(2);
    expect(world.vendor.sells().every(({ onSale }) => onSale)).toBe(true);
  });

  it('leaves the prices of anything else in the account alone', async () => {
    const world = setup();
    const body = encodeParams({ currency: 'cad', unit_amount: 500, lookup_key: 'mug', product_data: { name: 'Mug' } });
    const headers = { authorization: `Bearer ${KEY}` };
    await world.vendor.fetch(new Request('https://api.stripe.test/v1/prices', { method: 'POST', headers, body }));
    expect(await world.subject.syncCatalog([], { dryRun: false })).toEqual([]);
    expect(world.vendor.sells()).toMatchObject([{ itemId: 'mug', onSale: true }]);
  });

  it('forgets a price it took off sale: a subscriber who goes back to it has it again', async () => {
    const world = setup();
    const { subscriptionId } = await buy(world, 'order_1', { lines: [{ item: STARTER, quantity: 1 }] });
    await world.subject.syncCatalog([PRO], { dryRun: false });
    const terms = (item: SoldItem) => ({
      lines: [{ item, quantity: 1 }],
      cancel: false,
      paused: false,
      discount: null,
    });
    await world.subject.renewals.set(subscriptionId, terms(PRO));
    await world.subject.renewals.set(subscriptionId, terms(STARTER));
    expect(world.vendor.sells().find((one) => one.itemId === STARTER.id)?.onSale).toBe(true);
  });

  it('remembers a price it found, and looks again when the amount is another', async () => {
    const world = setup();
    await world.subject.checkout(await order(world, 'order_1'));
    const before = sent(world, 'GET', /prices/).length;
    await world.subject.checkout(await order(world, 'order_2'));
    expect(sent(world, 'GET', /prices/)).toHaveLength(before);
    const dearer = { ...PACK, amount: cad(2_500) };
    const request = await order(world, 'order_3', { lines: [{ item: dearer, quantity: 1 }] });
    expect((await failureOf(world.subject.checkout(request))).message).toContain('another amount');
  });
});

describe('stripe: the page', () => {
  it('asks for a card for a subscription even when nothing is due, and marks the subscription as ours', async () => {
    const world = setup({ tax: false });
    await buy(world, 'order_1', {
      lines: [{ item: STARTER, quantity: 1 }],
      discount: {
        id: 'promo_1',
        name: 'A name that is longer than the forty characters',
        off: { percent: 100 },
        payments: 1,
      },
    });
    expect(sent(world, 'POST', /checkout/)[0]?.params).toMatchObject({
      mode: 'subscription',
      payment_method_collection: 'always',
      automatic_tax: { enabled: 'false' },
      subscription_data: {
        metadata: { voice_order: 'order_1', voice_org: 'org_1' },
        billing_mode: { type: 'classic' },
      },
      discounts: [{ coupon: 'voice_promo_1_1' }],
    });
    expect(sent(world, 'POST', /coupons/)[0]?.params).toMatchObject({ id: 'voice_promo_1_1', duration: 'once' });
    expect(sent(world, 'POST', /coupons/)[0]?.params.name).toHaveLength(40);
  });

  it('makes one coupon for a discount, however often it is asked', async () => {
    const world = setup();
    const discount = { id: 'promo_1', name: 'FIVE', off: { amount: cad(500) }, payments: null };
    const request = await order(world, 'order_1', { discount });
    const first = await world.subject.checkout(request);
    // Another process, a day later: Stripe has forgotten the key, and still has the coupon.
    const vendor = world.vendor;
    const forgets = (sentRequest: Request) => {
      const headers = new Headers(sentRequest.headers);
      if (sentRequest.url.endsWith('/coupons')) headers.delete('idempotency-key');
      return vendor.fetch(new Request(sentRequest, { headers }));
    };
    const other = createStripeBilling({ secretKey: new Secret(KEY), tax: true, fetch: forgets });
    expect((await other.checkout(request)).checkoutId).toBe(first.checkoutId);
  });

  it('is open until Stripe has written the invoice of a payment', async () => {
    const world = setup();
    const { checkout } = await buy(world, 'order_1');
    const without = createStripeBilling({
      secretKey: new Secret(KEY),
      fetch: async (request) => {
        const session = (await (await world.vendor.fetch(request)).json()) as object;
        return Response.json({ ...session, invoice: null });
      },
    });
    expect(await without.read({ kind: 'checkout', id: checkout.id })).toMatchObject({ status: 'open', chargeId: null });
  });

  it('closing one that was paid at the same moment is no error', async () => {
    const world = setup();
    const { checkoutId } = await world.subject.checkout(await order(world, 'order_1'));
    const racing = createStripeBilling({
      secretKey: new Secret(KEY),
      fetch: (request) => {
        if (request.url.endsWith('/expire')) world.vendor.pay(checkoutId);
        return world.vendor.fetch(request);
      },
    });
    await racing.closeCheckout(checkoutId);
    expect(await world.subject.read({ kind: 'checkout', id: checkoutId })).toMatchObject({ status: 'paid' });
  });
});

describe('stripe: charges of ours', () => {
  const ask = (customerId: string, orderId = 'order_2') => ({
    orderId,
    orgId: 'org_1',
    customerId,
    description: 'Pro instead of Starter',
    amount: cad(5_000),
    tax: null,
    startedBy: 'customer' as const,
  });

  it('finds the invoice of an order when Stripe has forgotten the request, and never charges twice', async () => {
    const world = setup();
    const { request } = await buy(world, 'order_1', { keepCard: true });
    const first = await world.subject.charge(ask(request.customerId));
    const before = sent(world, 'POST', /./).length;
    expect(await world.subject.charge(ask(request.customerId))).toEqual(first);
    expect(sent(world, 'POST', /./)).toHaveLength(before);
  });

  it('goes on where a crash left it: an invoice without its line, or never charged', async () => {
    for (const stopAt of ['/v1/invoiceitems', '/finalize', '/pay']) {
      const world = setup();
      const { request } = await buy(world, 'order_1', { keepCard: true });
      const crashing = createStripeBilling({
        secretKey: new Secret(KEY),
        tax: true,
        fetch: async (sentRequest) => {
          if (sentRequest.url.endsWith(stopAt)) throw new Error('the process stopped');
          return world.vendor.fetch(sentRequest);
        },
      });
      expect((await failureOf(crashing.charge(ask(request.customerId)))).kind).toBe('unavailable');
      const charge = await world.subject.charge(ask(request.customerId));
      expect(charge).toMatchObject({ status: 'paid', amount: cad(5_000), tax: cad(650) });
      expect(await world.subject.charges(new Date(0), new Date('2100-01-01T00:00:00Z'))).toHaveLength(2);
    }
  });

  it('says that one it only began was never tried, and nobody but its order finishes it', async () => {
    for (const path of [/\/invoiceitems$/, /\/finalize$/, /\/pay$/]) {
      const world = setup();
      const { request } = await buy(world, 'order_1', { keepCard: true });
      world.vendor.failOn({ method: 'POST', path, status: 429 });
      expect((await failureOf(world.subject.charge(ask(request.customerId)))).kind).toBe('rate_limited');
      const all = await world.subject.charges(new Date(0), new Date('2100-01-01T00:00:00Z'));
      const begun = all.find((charge) => charge.orderId === 'order_2');
      const id = begun?.id ?? '';
      expect(begun).toMatchObject({ status: 'draft', paidAt: null, payUrl: null });
      // Stripe announces it like any invoice, and the empty one would be paid at once if it were finalized.
      expect(await world.subject.renewals.collect(id)).toMatchObject({ id, status: 'draft' });
      expect(await world.subject.charge(ask(request.customerId))).toMatchObject({ id, status: 'paid' });
    }
  });

  it('adds the amount once, also when Stripe failed after it did', async () => {
    const world = setup();
    const { request } = await buy(world, 'order_1', { keepCard: true });
    world.vendor.failOn({ method: 'POST', path: /\/invoiceitems$/, status: 500, acts: true });
    expect((await failureOf(world.subject.charge(ask(request.customerId)))).kind).toBe('unavailable');
    expect(await world.subject.charge(ask(request.customerId))).toMatchObject({ status: 'paid', amount: cad(5_000) });
  });

  it('gives up one it only began, also when Stripe can never finalize it', async () => {
    const world = setup();
    const { request } = await buy(world, 'order_1', { keepCard: true });
    const code = 'customer_tax_location_invalid';
    world.vendor.failOn({ method: 'POST', path: /\/finalize$/, status: 400, code, times: 100 });
    expect((await failureOf(world.subject.charge(ask(request.customerId)))).kind).toBe('invalid_request');
    const [begun] = await world.subject.charges(new Date(0), new Date('2100-01-01T00:00:00Z'));
    expect(await world.subject.giveUp(begun?.id ?? '')).toMatchObject({ id: begun?.id, status: 'void', payUrl: null });
    expect(await world.subject.read({ kind: 'charge', id: begun?.id ?? '' })).toBeNull();
  });

  it('takes the customer’s own card, or else the newest they paid with, which it keeps', async () => {
    const world = setup();
    const { request } = await buy(world, 'order_1', { keepCard: true });
    await world.subject.charge(ask(request.customerId));
    const [kept] = sent(world, 'POST', /customers\/cus/);
    expect(kept?.params.invoice_settings.default_payment_method).toMatch(/^pm_/);
    await world.subject.charge(ask(request.customerId, 'order_3'));
    expect(sent(world, 'POST', /customers\/cus/)).toHaveLength(1);
    const cards = sent(world, 'POST', /\/pay$/).map(({ params }) => params);
    expect(cards).toEqual(
      [kept, kept].map((one) => ({
        off_session: 'true',
        payment_method: one?.params.invoice_settings.default_payment_method,
      })),
    );
  });

  it('gives a draft up too', async () => {
    const world = setup();
    const { subscriptionId } = await buy(world, 'order_1', { lines: [{ item: STARTER, quantity: 1 }] });
    const renewal = world.vendor.renew(subscriptionId) ?? '';
    expect(await world.subject.giveUp(renewal)).toMatchObject({ id: renewal, status: 'void' });
  });
});

describe('stripe: subscriptions', () => {
  const terms = (
    lines: Array<[SoldItem, number]>,
    more: { cancel?: boolean; paused?: boolean; discount?: SaleDiscount } = {},
  ) => ({
    lines: lines.map(([item, quantity]) => ({ item, quantity })),
    cancel: false,
    paused: false,
    discount: null,
    ...more,
  });
  const subscribe = (world: World) => buy(world, 'order_1', { lines: [{ item: STARTER, quantity: 1 }] });

  it('moves the card to the customer once, where the portal changes it, and then writes nothing for the same terms', async () => {
    const world = setup();
    const { request, subscriptionId } = await subscribe(world);
    await world.subject.renewals.set(subscriptionId, terms([[STARTER, 1]]));
    expect(sent(world, 'POST', /customers\/cus/)[0]?.path).toBe(`/v1/customers/${request.customerId}`);
    expect(sent(world, 'POST', /subscriptions/).map(({ params }) => params)).toEqual([{ default_payment_method: '' }]);
    const before = sent(world, 'POST', /./).length;
    await world.subject.renewals.set(subscriptionId, terms([[STARTER, 1]]));
    expect(sent(world, 'POST', /./)).toHaveLength(before);
    // A renewal still finds it.
    const renewal = world.vendor.renew(subscriptionId) ?? '';
    expect((await world.subject.renewals.collect(renewal)).status).toBe('paid');
  });

  it('changes only the lines that differ, without a proration, and takes what is left over away', async () => {
    const world = setup();
    const { subscriptionId } = await subscribe(world);
    await world.subject.renewals.set(
      subscriptionId,
      terms([
        [PRO, 1],
        [NUMBER, 2],
      ]),
    );
    const last = () => sent(world, 'POST', /subscriptions/).at(-1)?.params;
    expect(last()).toMatchObject({ proration_behavior: 'none', items: [{ quantity: '1' }, { quantity: '2' }] });
    expect(last()?.items.map((item: { id?: string }) => item.id?.slice(0, 3))).toEqual(['si_', undefined]);
    expect(last()?.trial_end).toBeUndefined();
    await world.subject.renewals.set(
      subscriptionId,
      terms([
        [NUMBER, 3],
        [PRO, 1],
      ]),
    );
    expect(last()?.items).toHaveLength(1);
    const set = await world.subject.renewals.set(subscriptionId, terms([[PRO, 1]], { cancel: true }));
    expect(last()).toMatchObject({ items: [{ deleted: 'true' }], cancel_at_period_end: 'true' });
    expect(set).toMatchObject({ lines: [{ itemId: PRO.id, quantity: 1 }], cancels: true });
  });

  it('a yearly choice can be taken back before the renewal', async () => {
    const world = setup();
    const { subscriptionId } = await subscribe(world);
    const { period } = await world.subject.renewals.set(subscriptionId, terms([[PRO_YEAR, 1]]));
    const back = await world.subject.renewals.set(subscriptionId, terms([[STARTER, 1]]));
    expect(back).toMatchObject({ status: 'active', lines: [{ itemId: STARTER.id }] });
    expect(back.period.end).toEqual(period.end);
    const renewal = world.vendor.renew(subscriptionId) ?? '';
    expect(await world.subject.renewals.collect(renewal)).toMatchObject({ status: 'paid', amount: STARTER.amount });
  });

  it('puts a discount on again that Stripe would end too early, and leaves one alone that lasts', async () => {
    // A day every month has: a month's last day moves in a shorter month, and Stripe's months with it.
    const now = new Date('2026-06-15T12:00:00Z');
    const world = setup({ now: () => now });
    const discount = { id: 'promo_1', name: 'HALF', off: { percent: 50 } };
    const { subscriptionId } = await buy(world, 'order_1', {
      lines: [{ item: STARTER, quantity: 1 }],
      discount: { ...discount, payments: 3 },
      expiresAt: new Date(now.getTime() + 3_600_000),
    });
    const update = () => sent(world, 'POST', new RegExp(subscriptionId)).filter(({ params }) => 'discounts' in params);
    await world.subject.renewals.set(subscriptionId, terms([[STARTER, 1]], { discount: { ...discount, payments: 2 } }));
    expect(update()).toEqual([]);
    // A paused month took no payment, and Stripe's months went on.
    world.vendor.renew(subscriptionId);
    await world.subject.renewals.set(subscriptionId, terms([[STARTER, 1]], { discount: { ...discount, payments: 2 } }));
    expect(update().map(({ params }) => params.discounts)).toEqual([[{ coupon: 'voice_promo_1_2' }]]);
    await world.subject.renewals.set(subscriptionId, terms([[STARTER, 1]]));
    expect(update().at(-1)?.params.discounts).toBe('');
  });

  it('starts to charge the sales tax on one bought before it was switched on, and stops with it', async () => {
    const before = setup({ tax: false });
    const { subscriptionId } = await buy(before, 'order_1', { lines: [{ item: STARTER, quantity: 1 }] });
    const taxed = createStripeBilling({ secretKey: new Secret(KEY), tax: true, fetch: before.vendor.fetch });
    const same = { lines: [{ item: STARTER, quantity: 1 }], cancel: false, paused: false, discount: null };
    const renewed = async (by: typeof taxed) => {
      await by.renewals.set(subscriptionId, same);
      const charge = await by.read({ kind: 'charge', id: before.vendor.renew(subscriptionId) ?? '' });
      return charge?.kind === 'charge' ? charge.tax : null;
    };
    expect(await renewed(taxed)).toEqual(cad(481));
    expect(await renewed(before.subject)).toEqual(cad(0));
  });

  it('changes what is charged also when Stripe can’t tell the tax for the address', async () => {
    const before = setup({ tax: false });
    const { subscriptionId } = await buy(before, 'order_1', { lines: [{ item: STARTER, quantity: 1 }] });
    const taxed = createStripeBilling({ secretKey: new Secret(KEY), tax: true, fetch: before.vendor.fetch });
    // The card moves to the customer first, so that the terms are the next request.
    const terms = (item: SoldItem) => ({
      lines: [{ item, quantity: 1 }],
      cancel: false,
      paused: false,
      discount: null,
    });
    await before.subject.renewals.set(subscriptionId, terms(STARTER));
    const code = 'customer_tax_location_invalid';
    for (const _ of ['a change', 'the same again']) {
      before.vendor.failOn({ method: 'POST', path: /\/subscriptions\/sub_\d+$/, status: 400, code });
      const record = await taxed.renewals.set(subscriptionId, terms(PRO));
      expect(record.lines).toEqual([{ itemId: PRO.id, quantity: 1 }]);
    }
  });

  it('a renewal of nothing is paid without a card', async () => {
    const world = setup();
    const { subscriptionId } = await buy(world, 'order_1', {
      lines: [{ item: STARTER, quantity: 1 }],
      discount: { id: 'promo_1', name: 'FREE', off: { percent: 100 }, payments: 3 },
    });
    const renewal = world.vendor.renew(subscriptionId) ?? '';
    expect(await world.subject.renewals.collect(renewal)).toMatchObject({
      status: 'paid',
      amount: cad(0),
      paymentId: null,
    });
    expect(sent(world, 'POST', /\/pay$/)).toEqual([]);
  });

  it('never one-off items, which don’t renew', async () => {
    const world = setup();
    const { subscriptionId } = await subscribe(world);
    const failure = await failureOf(world.subject.renewals.set(subscriptionId, terms([[PACK, 1]])));
    expect(failure.kind).toBe('invalid_request');
  });
});

describe('stripe: refunds', () => {
  const back = (chargeId: string, refundId: string, amountMinor: number) => ({
    refundId,
    chargeId,
    amount: cad(amountMinor),
    tax: null,
    reason: 'Unused credits',
  });

  it('writes a credit note for the refund, also after a crash between the two', async () => {
    const world = setup();
    const { chargeId } = await buy(world, 'order_1');
    const crashing = createStripeBilling({
      secretKey: new Secret(KEY),
      fetch: async (request) => {
        if (request.method === 'POST' && request.url.endsWith('/credit_notes')) throw new Error('the process stopped');
        return world.vendor.fetch(request);
      },
    });
    expect((await failureOf(crashing.refund(back(chargeId, 'refund_1', 1_000)))).kind).toBe('unavailable');
    const refund = await world.subject.refund(back(chargeId, 'refund_1', 1_000));
    expect(refund.total).toEqual(cad(1_130));
    expect(sent(world, 'POST', /refunds/)).toHaveLength(1);
    expect(sent(world, 'POST', /credit_notes/)[0]?.params).toMatchObject({
      memo: 'Unused credits',
      lines: [{ type: 'invoice_line_item', amount: '1000' }],
      refunds: [{ refund: refund.id, amount_refunded: '1130' }],
    });
  });

  it('goes on over what earlier refunds left, and never past it', async () => {
    const world = setup();
    const lines = [
      { item: PACK, quantity: 1 },
      { item: { ...PACK, id: 'pack-500-cad@1', amount: cad(1_200) }, quantity: 1 },
    ];
    const { chargeId } = await buy(world, 'order_1', { lines });
    await world.subject.refund(back(chargeId, 'refund_1', 1_500));
    await world.subject.refund(back(chargeId, 'refund_2', 1_000));
    const notes = sent(world, 'POST', /credit_notes/).map(({ params }) =>
      params.lines.map((line: { amount: string }) => line.amount),
    );
    expect(notes).toEqual([['1500'], ['500', '500']]);
    expect((await failureOf(world.subject.refund(back(chargeId, 'refund_3', 701)))).kind).toBe('invalid_request');
    expect((await world.subject.refund(back(chargeId, 'refund_4', 700))).total).toEqual(cad(791));
  });

  it('gives back what was paid of a discounted charge, not what it would have cost', async () => {
    const world = setup({ tax: false });
    const discount = { id: 'promo_1', name: 'TEN', off: { percent: 10 }, payments: 1 };
    const { chargeId } = await buy(world, 'order_1', { discount });
    expect((await world.subject.refund(back(chargeId, 'refund_1', 900))).total).toEqual(cad(900));
    expect((await failureOf(world.subject.refund(back(chargeId, 'refund_2', 1_000)))).kind).toBe('invalid_request');
    expect((await world.subject.refund(back(chargeId, 'refund_3', 900))).total).toEqual(cad(900));
  });

  it('gives nothing back of a charge that took none', async () => {
    const world = setup();
    const { request } = await buy(world, 'order_1', { keepCard: true });
    world.vendor.cards('card');
    const { customerId } = request;
    const ask = { orderId: 'order_2', orgId: 'org_1', customerId, description: 'x', amount: cad(5_000), tax: null };
    const { id } = await world.subject.charge({ ...ask, startedBy: 'customer' });
    expect((await failureOf(world.subject.refund(back(id, 'refund_1', 100)))).kind).toBe('invalid_request');
  });
});

describe('stripe: a failure of its own', () => {
  const failsOnce = (path: RegExp, acts = false) => ({ method: 'POST', path, status: 500, acts });

  it('is repeated for a day under the same key, and still the page opens at the next try, once', async () => {
    for (const acts of [false, true]) {
      const world = setup();
      const request = await order(world, 'order_1');
      world.vendor.failOn(failsOnce(/\/checkout\/sessions$/, acts));
      const { checkoutId } = await world.subject.checkout(request);
      expect((await world.subject.checkout(request)).checkoutId).toBe(checkoutId);
      const open = await world.vendor.fetch(
        new Request(`https://api.stripe.test/v1/checkout/sessions?customer=${request.customerId}`, {
          headers: { authorization: `Bearer ${KEY}` },
        }),
      );
      expect(((await open.json()) as { data: unknown[] }).data).toHaveLength(1);
    }
  });

  it('stops nobody from buying an item, or from opening the customer page, after it', async () => {
    const world = setup();
    const request = await order(world, 'order_1');
    world.vendor.failOn(failsOnce(/\/prices$/));
    expect((await failureOf(world.subject.checkout(request))).kind).toBe('unavailable');
    await world.subject.checkout(request);
    const page = { customerId: request.customerId, returnUrl: 'https://voice.example.com/billing' };
    world.vendor.failOn(failsOnce(/\/configurations$/));
    expect((await failureOf(world.subject.customerPage(page))).kind).toBe('unavailable');
    await world.subject.customerPage(page);
  });

  it('that made the price all the same makes no second one', async () => {
    const world = setup();
    const request = await order(world, 'order_1');
    world.vendor.failOn(failsOnce(/\/prices$/, true));
    expect((await failureOf(world.subject.checkout(request))).kind).toBe('unavailable');
    await world.subject.checkout(request);
    expect(world.vendor.sells()).toHaveLength(1);
  });

  it('two servers that sell an item for the first time at once sell the same one', async () => {
    const world = setup();
    const request = await order(world, 'order_1');
    // The other one makes it between this one's look and its request.
    const late = createStripeBilling({
      secretKey: new Secret(KEY),
      fetch: async (sent) => {
        if (sent.method === 'POST' && sent.url.endsWith('/v1/prices')) await world.subject.checkout(request);
        return world.vendor.fetch(sent);
      },
    });
    await late.checkout({ ...request, orderId: 'order_2' });
    expect(world.vendor.sells()).toHaveLength(1);
  });
});

describe('stripe: the customer page', () => {
  it('changes the card and shows receipts, and is set up once', async () => {
    const world = setup();
    const customerId = await customer(world);
    await world.subject.customerPage({ customerId, returnUrl: 'https://voice.example.com/billing' });
    const other = createStripeBilling({ secretKey: new Secret(KEY), fetch: world.vendor.fetch });
    await other.customerPage({ customerId, returnUrl: 'https://voice.example.com/billing' });
    const [made, ...more] = sent(world, 'POST', /configurations/);
    expect(more).toEqual([]);
    expect(made?.params.features).toMatchObject({
      payment_method_update: { enabled: 'true' },
      invoice_history: { enabled: 'true' },
      subscription_cancel: { enabled: 'false' },
      subscription_update: { enabled: 'false' },
    });
  });
});

describe('stripe: webhooks', () => {
  const NOW = new Date('2026-12-30T12:00:00Z');
  const event = (type: string, id: string | undefined = 'in_1') => ({
    id: 'evt_1',
    object: 'event',
    type,
    created: 1_798_632_000,
    data: { object: { id, object: 'anything' } },
  });

  it('names the record of each event we ask for, and none for any other', async () => {
    const { subject, vendor } = setup({ now: () => NOW });
    for (const [type, kind] of Object.entries(STRIPE_EVENTS)) {
      expect(await subject.webhook(vendor.sign(event(type)))).toEqual([
        { id: 'evt_1', type, occurredAt: new Date(1_798_632_000_000), about: { kind, id: 'in_1' } },
      ]);
    }
    for (const type of ['customer.updated', 'constructor', 'invoice.upcoming']) {
      expect(await subject.webhook(vendor.sign(event(type)))).toEqual([]);
    }
    const { id: _id, ...nameless } = event('invoice.paid').data.object;
    expect(await subject.webhook(vendor.sign({ ...event('invoice.paid'), data: { object: nameless } }))).toEqual([]);
  });

  it('accepts either signature while the secret is being replaced', async () => {
    const { subject, vendor } = setup({ now: () => NOW });
    const mine = vendor.sign(event('invoice.paid'));
    const old = vendor.sign(event('invoice.paid'), { secret: 'the-old-secret' });
    const [at, first] = (old.headers.get('stripe-signature') ?? '').split(',');
    const second = (mine.headers.get('stripe-signature') ?? '').split(',')[1];
    const headers = { 'stripe-signature': `${at},${first},${second}` };
    const both = new Request(mine.url, { method: 'POST', headers, body: await mine.text() });
    expect(await subject.webhook(both)).toHaveLength(1);
  });

  it('refuses a header it can’t read, and one signed too long ago', async () => {
    const { subject, vendor } = setup({ now: () => NOW });
    const good = vendor.sign(event('invoice.paid'));
    const body = await good.text();
    const mac = (good.headers.get('stripe-signature') ?? '').split(',')[1];
    for (const header of ['', 't=1', `${mac}`, `t=,${mac}`, `t=now,${mac}`, 't=1798632000,v1=zz', 'v1=,t=']) {
      const request = new Request(good.url, { method: 'POST', headers: { 'stripe-signature': header }, body });
      expect((await failureOf(subject.webhook(request))).message).toContain('signature');
    }
    const offsetMs = -INBOUND_WEBHOOKS.REPLAY_WINDOW_MS - 1_000;
    const late = vendor.sign(event('invoice.paid'), { offsetMs });
    expect((await failureOf(subject.webhook(late))).message).toContain('too long ago');
  });
});

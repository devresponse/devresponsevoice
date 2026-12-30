// The Authorize.net adapter against an HTTP-level fake of its API (test/fake-authorizenet.ts): the
// BillingProvider contract, and what the suite doesn't cover. Keys are made-up test values.

import {
  type ChargeRecord,
  type ChargeRequest,
  type CheckoutRequest,
  type ProviderRecord,
  Secret,
  type SoldItem,
  type VendorError,
} from '@devresponse/voice-contracts';
import { billingProviderContract } from '@devresponse/voice-contracts/suites';
import { describe, expect, it } from '@devresponse/voice-testing';
import { authorizeNetSettingsFromEnv, createAuthorizeNetBilling } from '../src/index.ts';
import { describe as describeSale, invoiceNumber, saleOf } from '../src/references.ts';
import { LOGIN_ID, SIGNATURE_KEY, setup, TRANSACTION_KEY } from './setup.ts';

billingProviderContract('authorizenet (HTTP fake)', {
  // It renews nothing, tells of no dispute, and signs no time.
  skip: ['renewals', 'disputes', 'signed-time'],
  create: () => {
    const { subject, vendor } = setup();
    return { subject, driver: vendor };
  },
});

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
const STARTER: SoldItem = { id: 'starter-month-cad@1', name: 'Starter', interval: 'month', amount: cad(3_700) };
const PACK: SoldItem = { id: 'pack-1000-cad@1', name: '1,000 AI credits', interval: null, amount: cad(2_000) };

type World = ReturnType<typeof setup>;

const customerOf = ({ subject }: World, orgId = 'org_a') =>
  subject.saveCustomer({ customerId: null, orgId, name: 'Example Bakery', email: 'billing@example.com' });

async function pageOf(world: World, sale: Partial<CheckoutRequest> = {}) {
  const request: CheckoutRequest = {
    orderId: 'order_1',
    orgId: 'org_a',
    customerId: await customerOf(world),
    lines: [{ item: STARTER, quantity: 1 }],
    discount: null,
    tax: cad(481),
    keepCard: false,
    returnUrl: 'https://voice.example.com/billing?order=order_1',
    cancelUrl: 'https://voice.example.com/billing?canceled=1',
    expiresAt: new Date(world.now().getTime() + 23 * HOUR_MS),
    ...sale,
  };
  return { request, page: await world.subject.checkout(request) };
}

async function recordOf<K extends ProviderRecord['kind']>(world: World, kind: K, id: string | null) {
  const record = await world.subject.read({ kind, id: id ?? '' });
  if (record?.kind !== kind) throw new Error(`no ${kind} ${id}`);
  return record as Extract<ProviderRecord, { kind: K }>;
}

async function paidPage(world: World, sale: Partial<CheckoutRequest> = {}) {
  const { page, request } = await pageOf(world, sale);
  world.vendor.pay(page.checkoutId);
  const checkout = await recordOf(world, 'checkout', page.checkoutId);
  return { page, request, checkout, charge: await recordOf(world, 'charge', checkout.chargeId) };
}

const chargeAsk = (customerId: string, orderId = 'order_2') => ({
  orderId,
  orgId: 'org_a',
  customerId,
  description: 'Starter, each month',
  amount: cad(3_700),
  tax: cad(481),
  startedBy: 'renewal' as ChargeRequest['startedBy'],
});

const failure = (promise: Promise<unknown>): Promise<VendorError> =>
  promise.then(
    () => {
      throw new Error('it did not fail');
    },
    (error) => error as VendorError,
  );

describe('its settings', () => {
  it('sells nothing until its keys are set, and says which are missing', async () => {
    const subject = createAuthorizeNetBilling(authorizeNetSettingsFromEnv({}));
    expect(subject.mode).toBeNull();
    const error = await failure(subject.check());
    expect(error.kind).toBe('auth');
    expect(error.message).toContain('AUTHORIZENET_TRANSACTION_KEY');
  });

  it('is of the mode it is told, because the keys don’t say', () => {
    const keys = { AUTHORIZENET_API_LOGIN_ID: LOGIN_ID, AUTHORIZENET_TRANSACTION_KEY: TRANSACTION_KEY };
    expect(createAuthorizeNetBilling(authorizeNetSettingsFromEnv(keys)).mode).toBe('test');
    const live = authorizeNetSettingsFromEnv({ ...keys, AUTHORIZENET_MODE: 'live' });
    expect(createAuthorizeNetBilling(live).mode).toBe('live');
  });

  it('checks that the account takes our currency', async () => {
    const world = setup();
    world.vendor.currencies = ['USD'];
    expect((await failure(world.subject.check())).message).toContain('AUTHORIZENET_CURRENCY');
  });

  it('never puts a key in an error', async () => {
    const world = setup({ transactionKey: new Secret('another-key') });
    const error = await failure(world.subject.check());
    expect([error.kind, error.message]).toEqual(['auth', 'authorizenet: getMerchantDetailsRequest answered E00007']);
  });
});

describe('customers', () => {
  it('finds the customer an unanswered request made', async () => {
    const world = setup();
    expect(await customerOf(world)).toBe(await customerOf(world));
    expect(await customerOf(world, 'org_b')).not.toBe(await customerOf(world));
  });
});

describe('the payment page', () => {
  it('is a form for the page of the account’s mode, with the price, the tax and our names on it', async () => {
    const world = setup();
    const { page } = await pageOf(world);
    expect(page.url).toBe('https://test.authorize.net/payment/payment');
    expect(Object.keys(page.fields ?? {})).toEqual(['token']);
    const sent = world.vendor.requests.find(({ name }) => name === 'getHostedPaymentPageRequest')?.parts;
    expect(sent?.transactionRequest).toMatchObject({
      amount: '41.81',
      currencyCode: 'CAD',
      order: {
        invoiceNumber: invoiceNumber('order_1'),
        description: 'Starter (order_1 for org_a, card kept for renewals)',
      },
      tax: { amount: '4.81', name: 'Sales tax' },
    });
  });

  it('works for 15 minutes, and the same order gets a new one under the same ID until its time is over', async () => {
    const world = setup();
    const { page, request } = await pageOf(world);
    world.advance(HOUR_MS);
    expect(() => world.vendor.pay(page.checkoutId)).toThrow('expired');
    const again = await world.subject.checkout(request);
    expect(again.checkoutId).toBe(page.checkoutId);
    expect(again.fields?.token).not.toBe(page.fields?.token);
    world.vendor.pay(again.checkoutId);
    expect((await recordOf(world, 'checkout', page.checkoutId)).status).toBe('paid');
    world.advance(DAY_MS);
    expect((await failure(world.subject.checkout(request))).kind).toBe('invalid_request');
  });

  it('saves the card of a plan when the customer didn’t tick that, and not the card of a pack', async () => {
    const world = setup();
    world.vendor.ticksSave = false;
    const pack = await paidPage(world, { orderId: 'order_9', lines: [{ item: PACK, quantity: 1 }], tax: cad(0) });
    expect(world.vendor.cardsOf(pack.request.customerId)).toBe(0);
    const { request } = await paidPage(world);
    expect(world.vendor.cardsOf(request.customerId)).toBe(1);
    // Looking again doesn't save it again.
    await recordOf(world, 'checkout', (await world.subject.checkout(request)).checkoutId);
    expect(world.vendor.cardsOf(request.customerId)).toBe(1);
    expect((await world.subject.charge(chargeAsk(request.customerId))).status).toBe('paid');
  });

  it('takes only a card when nothing is due', async () => {
    const world = setup();
    const free = { id: 'promo', name: 'FREE', off: { percent: 100 }, payments: 1 };
    const { page, request } = await pageOf(world, { discount: free, tax: cad(0) });
    expect(page.url).toBe('https://test.authorize.net/customer/addPayment');
    expect((await recordOf(world, 'checkout', page.checkoutId)).status).toBe('open');
    world.vendor.pay(page.checkoutId);
    expect(await recordOf(world, 'checkout', page.checkoutId)).toMatchObject({ status: 'paid', chargeId: null });
    expect((await world.subject.charge(chargeAsk(request.customerId))).status).toBe('paid');
    // A card that was there before doesn't buy anything.
    const later = await pageOf(world, { orderId: 'order_3', discount: free, tax: cad(0) });
    expect((await recordOf(world, 'checkout', later.page.checkoutId)).status).toBe('open');
    world.advance(DAY_MS);
    expect((await recordOf(world, 'checkout', later.page.checkoutId)).status).toBe('expired');
  });

  it('waits for a payment the account’s filters hold, until a person decides', async () => {
    const world = setup();
    world.vendor.holds = true;
    const { page } = await pageOf(world);
    world.vendor.pay(page.checkoutId);
    const held = world.vendor.last();
    expect((await recordOf(world, 'checkout', page.checkoutId)).status).toBe('open');
    expect((await recordOf(world, 'charge', held)).status).toBe('waiting');
    world.advance(2 * DAY_MS);
    expect((await recordOf(world, 'checkout', page.checkoutId)).status).toBe('open');
    world.vendor.review(held, true);
    expect(await recordOf(world, 'checkout', page.checkoutId)).toMatchObject({ status: 'paid', chargeId: held });

    const other = await pageOf(world, { orderId: 'order_4' });
    world.vendor.pay(other.page.checkoutId);
    world.vendor.review(world.vendor.last(), false);
    expect((await recordOf(world, 'charge', world.vendor.last())).status).toBe('void');
    expect((await recordOf(world, 'checkout', other.page.checkoutId)).status).toBe('open');
  });

  it('finds a payment without a saved card after it has settled, before it calls the page expired', async () => {
    const world = setup();
    world.vendor.ticksSave = false;
    const { page } = await pageOf(world, { lines: [{ item: PACK, quantity: 1 }], tax: cad(0) });
    world.vendor.pay(page.checkoutId);
    world.vendor.settle();
    world.advance(2 * DAY_MS);
    expect((await recordOf(world, 'checkout', page.checkoutId)).status).toBe('paid');
  });

  it('refuses another currency, and a sale nobody worked the tax out for', async () => {
    const world = setup();
    const dollars = { ...PACK, amount: { amountMinor: 2_000, currency: 'USD' } };
    const usd = { amountMinor: 0, currency: 'USD' };
    const lines = [{ item: dollars, quantity: 1 }];
    expect((await failure(pageOf(world, { lines, tax: usd }))).message).toContain('takes CAD only');
    expect((await failure(pageOf(world, { tax: null }))).kind).toBe('invalid_request');
  });
});

describe('the card on file', () => {
  it('is the one that was entered last', async () => {
    const world = setup();
    const { request } = await paidPage(world);
    const newest = world.vendor.addCard(request.customerId);
    expect((await world.subject.charge(chargeAsk(request.customerId))).status).toBe('paid');
    const sent = world.vendor.requests.findLast(({ name }) => name === 'createTransactionRequest')?.parts;
    expect(sent?.transactionRequest.profile.paymentProfile.paymentProfileId).toBe(newest);
  });

  it('is charged once when two copies ask at the same time', async () => {
    const world = setup();
    const { request } = await paidPage(world);
    // Neither copy sees the other's charge in the lists yet.
    let hides = true;
    const blind = createAuthorizeNetBilling({
      loginId: LOGIN_ID,
      transactionKey: new Secret(TRANSACTION_KEY),
      mode: 'test',
      currency: 'CAD',
      now: world.now,
      fetch: async (sent) => {
        const name = Object.keys((await sent.clone().json()) as object)[0] ?? '';
        const response = await world.vendor.fetch(sent);
        if (!hides || !name.includes('List')) return response;
        return new Response(JSON.stringify({ messages: { resultCode: 'Ok', message: [] } }));
      },
    });
    const ask = chargeAsk(request.customerId);
    const first = await blind.charge(ask);
    expect((await failure(blind.charge(ask))).kind).toBe('unavailable');
    hides = false;
    expect((await blind.charge(ask)).id).toBe(first.id);
    const made = await world.subject.charges(
      new Date(world.now().getTime() - HOUR_MS),
      new Date(world.now().getTime() + 1_000),
    );
    expect(made.filter((charge) => charge.orderId === ask.orderId)).toHaveLength(1);
  });

  it('says who starts each charge, as card networks ask', async () => {
    const world = setup();
    const { request } = await paidPage(world);
    const marks = async (startedBy: ChargeRequest['startedBy']) => {
      await world.subject.charge({ ...chargeAsk(request.customerId, `order_${startedBy}`), startedBy });
      const sent = world.vendor.requests.findLast(({ name }) => name === 'createTransactionRequest')?.parts;
      const settings: Array<{ settingName: string; settingValue: string }> =
        sent?.transactionRequest.transactionSettings.setting ?? [];
      const recurring = settings.find((one) => one.settingName === 'recurringBilling')?.settingValue;
      return [sent?.transactionRequest.processingOptions, recurring];
    };
    expect(await marks('customer')).toEqual([{ isStoredCredentials: true }, 'false']);
    expect(await marks('agreement')).toEqual([{ isSubsequentAuth: true }, 'false']);
    expect(await marks('renewal')).toEqual([undefined, 'true']);
  });

  it('makes room for the card a plan was paid with when the customer has too many', async () => {
    const world = setup();
    world.vendor.ticksSave = false;
    const customerId = await customerOf(world);
    const old = Array.from({ length: 10 }, () => world.vendor.addCard(customerId));
    const { request } = await paidPage(world, { customerId });
    expect(request.customerId).toBe(customerId);
    expect(world.vendor.cardsOf(customerId)).toBe(10);
    expect((await world.subject.charge(chargeAsk(customerId))).status).toBe('paid');
    const sent = world.vendor.requests.findLast(({ name }) => name === 'createTransactionRequest')?.parts;
    expect(old).not.toContain(sent?.transactionRequest.profile.paymentProfile.paymentProfileId);
  });

  it('without one, the refused charge can be read and given up, though nothing was made', async () => {
    const world = setup();
    const charge = await world.subject.charge(chargeAsk(await customerOf(world)));
    expect(charge).toMatchObject({ status: 'failed', failure: 'card', orderId: 'order_2', paymentId: null });
    expect(await world.subject.read({ kind: 'charge', id: charge.id })).toEqual(charge);
    expect(await world.subject.giveUp(charge.id)).toEqual({ ...charge, status: 'void', failure: null });
  });

  it('takes a held charge back when it is given up', async () => {
    const world = setup();
    const { request } = await paidPage(world);
    world.vendor.holds = true;
    const held = await world.subject.charge(chargeAsk(request.customerId));
    expect(held.status).toBe('waiting');
    expect((await world.subject.giveUp(held.id)).status).toBe('void');
  });
});

describe('money that goes back', () => {
  it('takes a whole payment back before it settles, and waits for the bank with part of one', async () => {
    const world = setup();
    const { charge } = await paidPage(world);
    const ask = { refundId: 'refund_1', chargeId: charge.id, amount: cad(1_000), tax: cad(130), reason: 'Goodwill' };
    expect(await world.subject.refund(ask)).toBeNull();
    const whole = await world.subject.refund({ ...ask, amount: cad(3_700), tax: cad(481) });
    expect(whole).toMatchObject({ id: `void_${charge.id}`, status: 'paid', total: cad(4_181) });
    expect(world.vendor.requests.some(({ parts }) => parts.transactionRequest?.refTransId === charge.id)).toBe(true);
    // The payment stays one that was made: the refund says that it went back.
    expect((await recordOf(world, 'charge', charge.id)).status).toBe('paid');
    expect((await failure(world.subject.refund(ask))).kind).toBe('invalid_request');
  });

  it('a refund the filters hold is on its way too, and is not made again', async () => {
    const world = setup();
    const { charge } = await paidPage(world);
    world.vendor.settle();
    world.vendor.holds = true;
    const ask = { refundId: 'refund_1', chargeId: charge.id, amount: cad(3_700), tax: cad(481), reason: 'Goodwill' };
    const held = await world.subject.refund(ask);
    expect(held?.status).toBe('waiting');
    expect((await world.subject.refund(ask))?.id).toBe(held?.id);
  });

  it('a settled refund is on its way until the bank has it', async () => {
    const world = setup();
    const { charge } = await paidPage(world);
    world.vendor.settle();
    const ask = { refundId: 'refund_1', chargeId: charge.id, amount: cad(3_700), tax: cad(481), reason: 'Goodwill' };
    const refund = await world.subject.refund(ask);
    expect(refund).toMatchObject({ refundId: 'refund_1', status: 'waiting', total: cad(4_181) });
    world.vendor.settle();
    world.advance(1_000);
    expect((await recordOf(world, 'refund', refund?.id ?? '')).status).toBe('paid');
    // Asked again after the bank has it, it is found in its batch.
    expect((await world.subject.refund(ask))?.id).toBe(refund?.id);
    expect((await failure(world.subject.refund({ ...ask, refundId: 'refund_2' }))).message).toContain('reason 55');
  });
});

describe('messages', () => {
  it('a payment taken back names its refund', async () => {
    const world = setup();
    const { charge } = await paidPage(world);
    world.vendor.takeWebhooks();
    await world.subject.refund({
      refundId: 'refund_1',
      chargeId: charge.id,
      amount: charge.amount,
      tax: charge.tax,
      reason: 'Paid twice',
    });
    const [request] = world.vendor.takeWebhooks();
    const [message] = await world.subject.webhook(request as Request);
    expect(message).toMatchObject({
      type: 'net.authorize.payment.void.created',
      about: { kind: 'refund', id: `void_${charge.id}` },
    });
    // Its time names no zone, and is in UTC.
    expect(Math.abs((message?.occurredAt.getTime() ?? 0) - world.now().getTime())).toBeLessThan(60_000);
  });

  it('one about anything else is none, and without a key none is taken', async () => {
    const { subject, vendor } = setup();
    const { createHmac } = await import('node:crypto');
    const body = JSON.stringify({
      notificationId: 'n1',
      eventType: 'net.authorize.customer.created',
      eventDate: '2026-12-30T10:00:00Z',
      payload: { id: 394 },
    });
    const mac = createHmac('sha512', SIGNATURE_KEY).update(body).digest('hex');
    const request = () =>
      new Request('https://voice.example.com/hooks/billing/authorizenet', {
        method: 'POST',
        headers: { 'x-anet-signature': `sha512=${mac}` },
        body,
      });
    expect(await subject.webhook(request())).toEqual([]);
    const without = createAuthorizeNetBilling({
      loginId: LOGIN_ID,
      transactionKey: new Secret(TRANSACTION_KEY),
      mode: 'test',
      currency: 'CAD',
      fetch: vendor.fetch,
    });
    expect(String(await failure(without.webhook(request())))).toContain('AUTHORIZENET_SIGNATURE_KEY');
  });
});

describe('the nightly list', () => {
  it('has settled and unsettled charges of the time asked for, and no refunds', async () => {
    const world = setup();
    const { charge, request } = await paidPage(world);
    world.vendor.settle();
    await world.subject.refund({
      refundId: 'refund_1',
      chargeId: charge.id,
      amount: cad(100),
      tax: cad(13),
      reason: 'Goodwill',
    });
    world.advance(40 * DAY_MS);
    const later = await world.subject.charge(chargeAsk(request.customerId));
    world.advance(1_000);
    const ids = (found: ChargeRecord[]) => found.map(({ id }) => id).sort();
    const all = await world.subject.charges(new Date(0), new Date(world.now().getTime() + DAY_MS));
    expect(ids(all)).toEqual([charge.id, later.id].sort());
    const lastWeek = await world.subject.charges(new Date(world.now().getTime() - 7 * DAY_MS), world.now());
    expect(ids(lastWeek)).toEqual([later.id]);
  });
});

describe('what a sale says', () => {
  it('ends in our IDs, however long the text is, in plain characters', () => {
    const sale = { id: 'order_01JGABC', orgId: 'org-1', keepsCard: false };
    const text = describeSale(`Crédits <b> (x) ${'long '.repeat(100)}`, sale);
    expect(text.length).toBeLessThanOrEqual(255);
    expect(text.startsWith('Credits  b   x  long')).toBe(true);
    expect(saleOf(text)).toEqual(sale);
    expect(saleOf('Something sold by hand')).toBeNull();
    expect(saleOf(undefined)).toBeNull();
  });
});

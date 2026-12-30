// What a payment changes when things come in an awkward order: the provider's news before its answer, an
// answer that never comes, two requests at once, and money that goes back for a part of a plan.

import { type RefundRecord, VendorError } from '@devresponse/voice-contracts';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { EnrolmentService } from '../src/enrolments.ts';
import { paymentsStuckJob, topUpsJob } from '../src/jobs.ts';
import { useTaxRates } from '../src/payments/deps.ts';
import { lookAt } from '../src/payments/settle.ts';
import { clearLimits, ensureOrg } from './helpers.ts';
import {
  type CreateProvider,
  DAY_MS,
  fakeProvider,
  HOUR_MS,
  type Json,
  OPERATOR,
  ORG,
  OTHER,
  PACK,
  PRO,
  PRO_YEAR,
  Shop,
  STARTER,
  STARTER_YEAR,
} from './payments-helpers.ts';

const database = useTestDatabase();
let shop: Shop;

beforeAll(async () => {
  await database.ready();
  for (const org of [ORG, OTHER, OPERATOR]) await ensureOrg(database, org);
});

beforeEach(async () => {
  await clearLimits(database);
  openShop();
});

function openShop(create?: CreateProvider): void {
  shop = new Shop(database, create);
  shop.staff();
}

/** A provider that renews nothing, adds no tax and can't close a page. */
const plainProvider: CreateProvider = (now) => fakeProvider({ id: 'authorizenet', now });

const post = (path: string, body?: unknown, token = 'owner') => shop.call('POST', path, token, body);
const invoices = async (): Promise<Json[]> =>
  (await shop.call('GET', `/v1/ops/billing/invoices?org_id=${ORG}`, 'operator')).body.items as Json[];
const invoiceOf = async (kind: string): Promise<Json> =>
  (await invoices()).find((invoice) => invoice.kind === kind) as Json;
const refundInvoice = (invoice: Json, amountMinor?: number) =>
  post(
    `/v1/ops/billing/invoices/${invoice.id}/refund`,
    { reason: 'As agreed', ...(amountMinor === undefined ? {} : { amount_minor: amountMinor }) },
    'operator',
  );
const refunds = () =>
  shop.read(ORG, (db) => db.selectFrom('billing.refunds').selectAll().orderBy('created_at').orderBy('id').execute());
const orders = (kind: string) =>
  shop.read(ORG, (db) =>
    db.selectFrom('billing.orders').selectAll().where('kind', '=', kind).orderBy('created_at').execute(),
  );
const alerts = () => shop.logs.filter((line) => line.alert === 'billing');

/** Time passes, with the sweeps and the provider's messages of that time. */
async function pass(ms: number, step = 6 * HOUR_MS): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    shop.h.clock.advance(Math.min(step, left));
    await shop.sweep();
    await shop.deliver();
  }
}

async function lose(invoice: Json): Promise<void> {
  const dispute = await shop.driver.dispute(String(invoice.payment_id));
  await shop.deliver();
  await shop.driver.decide(dispute, 'lost');
  await shop.deliver();
}

describe('a plan that is ended here', () => {
  const end = (body: Json) =>
    post(`/v1/ops/billing/accounts/${ORG}/end-plan`, { reason: 'As agreed', ...body }, 'operator');

  /** The provider ends it, and `then` happens before the request that asked for it goes on. */
  function whenEnded(then: () => Promise<void>): void {
    const { renewals } = shop.provider;
    if (renewals === null) throw new Error('this provider renews nothing');
    const real = renewals.end.bind(renewals);
    renewals.end = async (id) => {
      renewals.end = real;
      await real(id);
      await then();
    };
  }
  const newsFirst = () =>
    whenEnded(async () => {
      await shop.deliver();
    });

  it('is paid back when the news of its end comes before the answer', async () => {
    await shop.bought(PRO_YEAR);
    newsFirst();
    expect((await end({ refund: true })).status).toBe(200);
    await pass(HOUR_MS);
    expect(await refunds()).toMatchObject([{ kind: 'unused_time', status: 'paid', requested_by: 'operator' }]);
    expect((await shop.subscription()).end_reason).toBe('operator');
    expect((await shop.seen()).slice(0, 2)).toEqual(['free', 'free']);
  });

  it('is paid back when the answer never comes', async () => {
    await shop.bought(PRO_YEAR);
    whenEnded(async () => {
      throw new VendorError({ kind: 'timeout', adapter: shop.provider.id, message: 'no answer' });
    });
    expect((await end({ refund: true })).status).toBe(503);
    // Its message is lost too: the job asks by itself.
    await shop.driver.takeWebhooks();
    await pass(HOUR_MS, 60_000);
    expect(await refunds()).toMatchObject([{ kind: 'unused_time', status: 'paid' }]);
    expect((await end({ refund: true })).status).toBe(409);
    expect(await refunds()).toHaveLength(1);
  });

  it('is paid back when the business left, whoever tells first', async () => {
    const enrolments = new EnrolmentService({ db: database.db as never, limits: shop.h.limits });
    await enrolments.enrol(ORG, { productOrgId: OPERATOR, business: 'allopages:9', claimFinalAt: null, version: 1 });
    await shop.bought(PRO);
    newsFirst();
    await enrolments.end(ORG, OPERATOR);
    await pass(HOUR_MS);
    expect(await refunds()).toHaveLength(1);
    expect((await shop.subscription()).end_reason).toBe('claim_lost');
  });

  it('goes at once after a lost dispute, whoever tells first', async () => {
    await shop.bought(PRO_YEAR);
    newsFirst();
    await lose(await invoiceOf('plan'));
    expect((await shop.subscription()).end_reason).toBe('disputed');
    expect((await shop.seen())[1]).toBe('free');
    expect(await refunds()).toEqual([]);
  });

  it('keeps no reason that was asked for long before its provider ends it', async () => {
    await shop.bought(PRO_YEAR);
    const { renewals } = shop.provider;
    if (renewals === null) throw new Error('this provider renews nothing');
    const real = renewals.end.bind(renewals);
    renewals.end = async () => {
      throw new VendorError({ kind: 'unavailable', adapter: shop.provider.id, message: 'down' });
    };
    expect((await end({ refund: true })).status).toBe(503);
    renewals.end = real;
    await pass(10 * DAY_MS, DAY_MS);
    await real((await shop.subscription()).provider_subscription_id ?? '');
    await shop.deliver();
    expect((await shop.subscription()).end_reason).toBe('provider');
    expect(await refunds()).toEqual([]);
  });
});

describe('two requests at once', () => {
  it('make one customer: the one whose card pays', async () => {
    const { provider } = shop;
    const real = provider.saveCustomer.bind(provider);
    // Both ask before either has an answer.
    let waiting = 0;
    let go = () => {};
    const both = new Promise<void>((resolve) => {
      go = resolve;
    });
    provider.saveCustomer = async (customer) => {
      waiting += 1;
      if (waiting === 2) go();
      await both;
      return real(customer);
    };
    await Promise.all([1, 2].map(() => post('/v1/billing/checkout', { item: STARTER })));
    provider.saveCustomer = real;
    expect(waiting).toBe(2);
    const page = (await post('/v1/billing/checkout', { item: STARTER })).body.order as Json;
    await shop.driver.pay(await shop.checkoutId(page.id));
    await shop.deliver();
    const [order] = await orders('plan');
    const charge = await provider.read({ kind: 'charge', id: order?.charge_id ?? '' });
    const saved = await shop.read(ORG, (db) =>
      db.selectFrom('billing.provider_customers').select('customer_id').executeTakeFirstOrThrow(),
    );
    expect(charge).toMatchObject({ customerId: saved.customer_id });
    expect((await post('/v1/billing/change-plan', { price: PRO })).body.order).toMatchObject({ status: 'paid' });
  });

  it('leave no page to pay on for an order that was replaced meanwhile', async () => {
    const { provider } = shop;
    const real = provider.checkout.bind(provider);
    let replaced = '';
    provider.checkout = async (request) => {
      provider.checkout = real;
      const page = await real(request);
      replaced = page.checkoutId;
      // The other tab chooses another plan before this page is written down.
      expect((await post('/v1/billing/checkout', { item: PRO })).status).toBe(200);
      return page;
    };
    await post('/v1/billing/checkout', { item: STARTER });
    const open = (await orders('plan')).filter((order) => order.status === 'open');
    expect(open).toHaveLength(1);
    expect(open[0]?.checkout_id).not.toBe(replaced);
    expect(await provider.read({ kind: 'checkout', id: replaced })).toMatchObject({ status: 'expired' });
  });
});

describe('an automatic top-up whose money goes back', () => {
  const leave = (credits: number) =>
    shop.read(ORG, async (db) => {
      await db.updateTable('billing.credit_lots').set({ remaining: 0 }).execute();
      const plan = await db
        .selectFrom('billing.credit_lots')
        .select('id')
        .where('kind', '=', 'plan')
        .orderBy('starts_at', 'desc')
        .limit(1)
        .executeTakeFirstOrThrow();
      await db
        .updateTable('billing.credit_lots')
        .set({ remaining: credits * 1_000 })
        .where('id', '=', plan.id)
        .execute();
    });
  const minutes = async (count: number) => {
    for (let minute = 0; minute < count; minute += 1) {
      shop.h.clock.advance(60_000);
      await shop.run(topUpsJob);
      await shop.deliver();
    }
  };
  const topUp = async () => (await shop.call('GET', '/v1/billing/account', 'owner')).body.auto_top_up;

  beforeEach(async () => {
    await shop.bought(STARTER);
    const on = { enabled: true, pack: PACK, below_credits: 200, month_max_minor: 6_000 };
    expect((await shop.call('PUT', '/v1/billing/auto-top-up', 'owner', on)).status).toBe(200);
    await leave(10);
    await minutes(1);
    expect(await orders('top_up')).toHaveLength(1);
  });

  it('is not bought again by itself after a refund', async () => {
    expect((await refundInvoice(await invoiceOf('top_up'))).status).toBe(201);
    await minutes(5);
    expect(await orders('top_up')).toHaveLength(1);
    expect(await topUp()).toMatchObject({ enabled: false, stopped: 'refund' });
    expect(await shop.mails()).toContain('Automatic top-up is off: a payment went back');
  });

  it('nor after a refund made at the provider, or a lost dispute', async () => {
    await lose(await invoiceOf('top_up'));
    await minutes(5);
    expect(await orders('top_up')).toHaveLength(1);
    expect(await topUp()).toMatchObject({ enabled: false, stopped: 'refund' });
  });
});

describe('a lost dispute about a part of the plan', () => {
  it('takes the higher tier and leaves the one that was paid', async () => {
    await shop.bought(STARTER_YEAR);
    shop.h.clock.advance(60_000);
    await post('/v1/billing/change-plan', { price: PRO_YEAR });
    expect(await shop.seen()).toEqual(['active', 'pro', 'plan 6000']);
    const upgrade = await invoiceOf('upgrade');
    await lose(upgrade);
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    // The bank's message comes again: nothing more goes.
    await lookAt(shop.deps, shop.provider as never, {
      kind: 'dispute',
      id: (await shop.read(ORG, (db) => db.selectFrom('billing.disputes').selectAll().executeTakeFirstOrThrow()))
        .provider_dispute_id,
    });
    await pass(40 * DAY_MS, DAY_MS);
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    expect((await shop.atProvider()).lines).toEqual([{ itemId: STARTER_YEAR, quantity: 1 }]);
  });

  it('takes the extra numbers', async () => {
    await shop.bought(STARTER);
    expect((await shop.call('PUT', '/v1/billing/extra-numbers', 'owner', { quantity: 2 })).status).toBe(200);
    await lose(await invoiceOf('extra_number'));
    expect((await shop.subscription()).extra_numbers).toBe(0);
    expect((await shop.seen()).slice(0, 2)).toEqual(['active', 'starter']);
  });
});

describe('an upgrade that was refused', () => {
  /** Two hours before the plan renews, the card is refused for a move to `price`. */
  async function refusedBeforeRenewal(price: string): Promise<string> {
    shop.h.clock.set(new Date((await shop.subscription()).period_end.getTime() - 2 * HOUR_MS));
    await shop.sweep();
    await shop.driver.cards('card');
    const refused = await post('/v1/billing/change-plan', { price });
    expect(refused.body.order).toMatchObject({ status: 'failed' });
    return String(refused.body.url).split('/').at(-1) ?? '';
  }

  it('can be paid until the period it is priced for ends, and not after', async () => {
    await shop.bought(STARTER_YEAR);
    const { period_end: end } = await shop.subscription();
    const charge = await refusedBeforeRenewal(PRO_YEAR);
    expect((await orders('upgrade'))[0]?.expires_at).toEqual(end);
    await shop.driver.cards('paid');
    await shop.renews();
    await pass(HOUR_MS);
    expect((await shop.seen())[1]).toBe('starter');
    expect((await orders('upgrade'))[0]).toMatchObject({ status: 'canceled' });
    expect(await shop.provider.read({ kind: 'charge', id: charge })).toMatchObject({ status: 'void' });
  });

  it('waits for an operator when it is paid as its period ends', async () => {
    await shop.bought(STARTER_YEAR);
    const charge = await refusedBeforeRenewal(PRO_YEAR);
    await shop.driver.payCharge(charge);
    await shop.driver.takeWebhooks();
    await shop.driver.cards('paid');
    // The year renews before the news of the payment comes.
    shop.h.clock.set(new Date((await shop.subscription()).period_end.getTime() + 1_000));
    await shop.driver.renew((await shop.subscription()).provider_subscription_id ?? '');
    await shop.deliver();
    await lookAt(shop.deps, shop.provider as never, { kind: 'charge', id: charge });
    expect((await shop.seen())[1]).toBe('starter');
    expect((await orders('upgrade'))[0]).toMatchObject({ status: 'review', reason: 'period_over' });
  });

  it('pays for no renewal that was refused too', async () => {
    await shop.bought(STARTER);
    const charge = await refusedBeforeRenewal(PRO);
    await shop.driver.payCharge(charge);
    await shop.driver.takeWebhooks();
    shop.h.clock.set(new Date((await shop.subscription()).period_end.getTime() + 1_000));
    await shop.driver.renew((await shop.subscription()).provider_subscription_id ?? '');
    await shop.deliver();
    await lookAt(shop.deps, shop.provider as never, { kind: 'charge', id: charge });
    expect((await shop.seen()).slice(0, 2)).toEqual(['past_due', 'starter']);
    expect((await orders('upgrade'))[0]?.status).toBe('review');
  });
});

describe('an order that was paid twice', () => {
  it('keeps the credits of the first payment when the second goes back, and is reported until then', async () => {
    openShop(plainProvider);
    await shop.bought(STARTER);
    await shop.bought(PACK);
    const before = await shop.seen();
    const { provider } = shop;
    const [order] = await orders('pack');
    const first = await provider.read({ kind: 'charge', id: order?.charge_id ?? '' });
    if (first?.kind !== 'charge') throw new Error('unreachable: the pack was paid');
    const read = provider.read.bind(provider);
    provider.read = async (ref) =>
      ref.id === 'second' ? { ...first, id: 'second', paymentId: 'second_payment' } : read(ref);
    const total = first.amount;
    provider.refund = async (request): Promise<RefundRecord> => ({
      kind: 'refund',
      id: 'refund_of_second',
      refundId: request.refundId,
      paymentId: 'second_payment',
      status: 'paid',
      total,
      createdAt: shop.h.clock.now(),
    });
    expect(await lookAt(shop.deps, provider as never, { kind: 'charge', id: 'second' })).toBe('review');
    const stuck = async () => {
      shop.logs.length = 0;
      await shop.run(paymentsStuckJob);
      return alerts();
    };
    expect(await stuck()).toMatchObject([{ paid_twice: 1 }]);

    const second = (await invoices()).find((invoice) => invoice.payment_id === 'second_payment') as Json;
    expect((await refundInvoice(second, total.amountMinor)).status).toBe(201);
    expect(await shop.seen()).toEqual(before);
    expect(await stuck()).toEqual([]);
  });
});

describe('two refunds of half', () => {
  it('pay back the whole tax and no cent more', async () => {
    openShop(plainProvider);
    useTaxRates(shop.services, new Map([['CA-ON', 13]]) as never);
    await post('/v1/billing/checkout', { item: PRO, region: 'CA-ON' });
    await shop.driver.pay((await orders('plan'))[0]?.checkout_id ?? '');
    await shop.deliver();
    await (shop.driver as { settle?(): void }).settle?.();
    const plan = await invoiceOf('plan');
    for (const _ of [1, 2]) expect((await refundInvoice(plan, 4_350)).status).toBe(201);
    // 13% of CA$87.00 is CA$11.31: an odd number of cents.
    const gone = await refunds();
    expect(gone.map((refund) => refund.status)).toEqual(['paid', 'paid']);
    expect(gone.map((refund) => Number(refund.total_minor)).sort()).toEqual([4_915, 4_916]);
  });
});

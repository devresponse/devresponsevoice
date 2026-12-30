// Selling through a provider that only charges cards (docs/design/billing-design.md, section 6): our own
// renewals and sales tax, pages that open with a form, and money that waits for the bank.

import { VendorError } from '@devresponse/voice-contracts';
import { inModule, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { paymentsStuckJob, plansDueJob } from '../src/jobs.ts';
import { useTaxRates } from '../src/payments/deps.ts';
import { nextPeriod, nextTry } from '../src/payments/renewals.ts';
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

function openShop(create: CreateProvider = (now) => fakeProvider({ id: 'authorizenet', now })): void {
  shop = new Shop(database, create);
  shop.staff();
}

const at = (iso: string): Date => new Date(iso);
const alerts = () => shop.logs.filter((line) => line.alert === 'billing').map((line) => line.reason ?? line.msg);
const account = async (): Promise<Json> => (await shop.call('GET', '/v1/billing/account', 'owner')).body;
const invoices = async (): Promise<Json[]> =>
  (await shop.call('GET', '/v1/billing/invoices', 'owner')).body.items as Json[];
const orders = (kind = 'renewal') =>
  shop.read(ORG, (db) =>
    db.selectFrom('billing.orders').selectAll().where('kind', '=', kind).orderBy('created_at').execute(),
  );
/** Time passes, with what the jobs do each hour or, over weeks, each quarter of a day. */
async function pass(ms: number): Promise<void> {
  const step = ms > 2 * DAY_MS ? 6 * HOUR_MS : HOUR_MS;
  for (let left = ms; left > 0; left -= step) {
    shop.h.clock.advance(Math.min(step, left));
    await shop.sweep();
    await shop.deliver();
  }
}
/** To just after the end of the paid period, and the jobs run once. */
async function due(): Promise<void> {
  const { period_end } = await shop.subscription();
  shop.h.clock.set(new Date(period_end.getTime() + 1_000));
  await shop.sweep();
}

describe('the period that is paid next', () => {
  const next = (end: string, anchor: string, period: 'month' | 'year', now = end) => {
    const { start, end: until } = nextPeriod({ period_end: at(end) }, at(anchor), period, at(now));
    return [start.toISOString().slice(0, 10), until.toISOString().slice(0, 10)];
  };

  it('counts from the first day, so a short month moves no later one', () => {
    expect(next('2027-02-28T10:00:00Z', '2026-12-31T10:00:00Z', 'month')).toEqual(['2027-02-28', '2027-03-31']);
    expect(next('2027-02-28T10:00:00Z', '2026-12-31T10:00:00Z', 'year')).toEqual(['2027-02-28', '2028-02-29']);
  });

  it('leaves out periods that have passed whole', () => {
    const anchor = '2026-12-09T15:00:00Z';
    expect(next('2027-01-09T15:00:00Z', anchor, 'month', '2027-02-09T14:59:00Z')).toEqual(['2027-01-09', '2027-02-09']);
    expect(next('2027-01-09T15:00:00Z', anchor, 'month', '2027-04-20T00:00:00Z')).toEqual(['2027-04-09', '2027-05-09']);
  });

  it('goes on from the paid one when the account counts its months another way', () => {
    expect(next('2027-01-20T15:00:00Z', '2026-12-09T15:00:00Z', 'month')).toEqual(['2027-01-20', '2027-02-20']);
  });
});

it('a refused card is tried on set days, and then no more', () => {
  const since = at('2027-01-09T15:00:00Z');
  const days = (after: number) => {
    const next = nextTry(since, new Date(since.getTime() + after * DAY_MS));
    return next === null ? null : (next.getTime() - since.getTime()) / DAY_MS;
  };
  expect([0, 1, 2.5, 3, 7, 20, 21].map(days)).toEqual([1, 3, 3, 5, 14, 21, null]);
});

describe('buying', () => {
  it('opens a page with a form, asks for a new one each time, and starts a plan of ours', async () => {
    const plans = (await shop.call('GET', '/v1/billing/plans', 'owner')).body;
    expect(plans).toMatchObject({ payments_open: true });
    const first = await shop.call('POST', '/v1/billing/checkout', 'owner', { item: STARTER });
    expect(first.status).toBe(200);
    const id = String((first.body.order as Json).id);
    const checkoutId = await shop.checkoutId(id);
    expect(first.body).toMatchObject({
      url: `https://pay.example.com/checkout/${checkoutId}`,
      fields: { token: `checkout/${checkoutId}` },
    });
    const again = await shop.call('POST', '/v1/billing/checkout', 'owner', { item: STARTER });
    expect([(again.body.order as Json).id, again.body.fields]).toEqual([id, first.body.fields]);

    await shop.driver.pay(checkoutId);
    // Before the news of it: the page isn't opened again, and nothing is sold twice.
    const third = await shop.call('POST', '/v1/billing/checkout', 'owner', { item: STARTER });
    expect([third.status, third.body.detail]).toEqual([
      409,
      'This organization has a plan already. Change it instead of buying another.',
    ]);
    await shop.deliver({ times: 2 });
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    expect(await shop.subscription()).toMatchObject({
      provider: 'authorizenet',
      provider_subscription_id: null,
      status: 'active',
      period_start: at('2026-12-09T15:00:00Z'),
      period_end: at('2027-01-09T15:00:00Z'),
      next_look_at: at('2027-01-09T15:00:00Z'),
    });
    const [invoice] = await shop.read(ORG, (db) => db.selectFrom('billing.invoices').selectAll().execute());
    expect(invoice).toMatchObject({ kind: 'plan', period_end: at('2027-01-09T15:00:00Z') });
    const { rows } = await shop.read(ORG, async (db) => ({
      rows: await db.selectFrom('billing.subscriptions').select(['terms_sent', 'terms_version']).execute(),
    }));
    expect(rows[0]?.terms_sent).toBe(rows[0]?.terms_version);
  });

  it('tells an operator when an order was paid twice', async () => {
    const order = await shop.bought(STARTER);
    const [row] = await orders('plan');
    const { provider } = shop;
    const charge = await provider.read({ kind: 'charge', id: row?.charge_id ?? '' });
    if (charge?.kind !== 'charge') throw new Error('unreachable');
    const read = provider.read.bind(provider);
    provider.read = async (ref) => {
      if (ref.id === 'second') return { ...charge, id: 'second', paymentId: 'pay_second' };
      const record = await read(ref);
      return record?.kind === 'checkout' ? { ...record, chargeId: 'second' } : record;
    };
    const look = () => lookAt(shop.deps, provider as never, { kind: 'checkout', id: row?.checkout_id ?? '' });
    expect(await look()).toBe('review');
    expect(await look()).toBe('done');
    expect(alerts()).toEqual(['paid_twice']);
    expect((await invoices()).map((one) => one.status)).toEqual(['paid', 'paid']);
    expect((await orders('plan'))[0]).toMatchObject({ id: order.id, status: 'paid', charge_id: charge.id });
  });
});

describe('renewing', () => {
  it('charges the card for the next month, once', async () => {
    await shop.bought(STARTER);
    await due();
    await shop.deliver({ times: 2 });
    await shop.sweep();
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    expect(await shop.subscription()).toMatchObject({
      status: 'active',
      period_start: at('2027-01-09T15:00:00Z'),
      period_end: at('2027-02-09T15:00:00Z'),
      next_look_at: at('2027-02-09T15:00:00Z'),
    });
    expect(await orders()).toMatchObject([
      { status: 'paid', item_id: STARTER, amount_minor: '3700', requested_by: null, next_look_at: null },
    ]);
    expect(await invoices()).toMatchObject([
      { kind: 'renewal', status: 'paid', description: 'Starter, each month' },
      { kind: 'plan', status: 'paid' },
    ]);
    const paid = shop.events(ORG).filter(([type]) => type === 'billing.invoice_paid');
    expect(paid).toHaveLength(2);
    const listed = (await shop.call('GET', `/v1/ops/billing/orders?org_id=${ORG}`, 'operator')).body.items as Json[];
    expect(listed.map((one) => one.kind)).toEqual(['renewal', 'plan']);
  });

  it('starts a lower tier or a yearly plan with the renewal', async () => {
    await shop.bought(PRO);
    await shop.call('POST', '/v1/billing/change-plan', 'owner', { price: STARTER });
    await due();
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    await shop.call('POST', '/v1/billing/change-plan', 'owner', { price: 'starter-year-cad@1' });
    await due();
    expect((await orders()).map((one) => [one.item_id, one.amount_minor])).toEqual([
      [STARTER, '3700'],
      ['starter-year-cad@1', '37000'],
    ]);
    expect((await shop.subscription()).period_end).toEqual(at('2028-02-09T15:00:00Z'));
  });

  it('charges an upgrade at once, and the new price from then on', async () => {
    await shop.bought(STARTER);
    const answer = await shop.call('POST', '/v1/billing/change-plan', 'owner', { price: PRO });
    expect(answer.body).toMatchObject({ order: { kind: 'upgrade', status: 'paid' }, url: null });
    await due();
    expect((await orders())[0]).toMatchObject({ item_id: PRO, amount_minor: '8700' });
    // A refused one has no page to pay it on.
    await shop.driver.cards('card');
    expect((await shop.call('POST', '/v1/billing/change-plan', 'owner', { price: STARTER })).status).toBe(200);
    await shop.driver.cards('paid');
  });

  it('ends with the paid period once it is canceled, and charges nothing', async () => {
    await shop.bought(STARTER);
    await shop.call('POST', '/v1/billing/cancel', 'owner');
    await due();
    expect(await orders()).toEqual([]);
    expect(await shop.subscription()).toMatchObject({ status: 'ended', end_reason: 'canceled' });
    expect(await shop.seen()).toEqual(['free', 'free', 'plan 300']);
  });

  it('finds the charge whose answer was lost, and never makes a second', async () => {
    await shop.bought(STARTER);
    const { provider } = shop;
    const charges = provider.charge.bind(provider);
    provider.charge = async (request) => {
      await charges(request);
      throw new VendorError({ kind: 'timeout', adapter: provider.id, message: 'no answer' });
    };
    await due();
    expect(await orders()).toMatchObject([{ status: 'open', charge_id: null }]);
    provider.charge = charges;
    shop.h.clock.advance(2 * 60_000);
    await shop.sweep();
    expect(await orders()).toMatchObject([{ status: 'paid' }]);
    await pass(3 * HOUR_MS);
    expect(await orders()).toHaveLength(1);
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
  });

  it('tries again within hours when the provider never heard of the charge', async () => {
    await shop.bought(STARTER);
    await shop.driver.failNext('unavailable');
    await due();
    expect((await orders()).map((one) => one.status)).toEqual(['open']);
    await pass(2 * HOUR_MS);
    expect((await orders()).map((one) => [one.status, one.reason])).toEqual([
      ['canceled', 'never_charged'],
      ['paid', null],
    ]);
    expect((await shop.subscription()).status).toBe('active');
  });

  it('counts the payments of a discount, and one of nothing charges no card', async () => {
    const code = await campaign({ percent_off: 100, payments: 2 });
    const answer = await shop.call('POST', '/v1/billing/checkout', 'owner', { item: STARTER, promo_code: code });
    expect(answer.status).toBe(200);
    await shop.driver.pay(await shop.checkoutId((answer.body.order as Json).id));
    await shop.deliver();
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    await due();
    await due();
    expect((await orders()).map((one) => [one.status, one.amount_minor])).toEqual([
      ['paid', '0'],
      ['paid', '3700'],
    ]);
    const made = await shop.provider.charges(new Date(0), new Date('2030-01-01T00:00:00Z'));
    expect(made).toHaveLength(1);
    expect((await invoices()).map((one) => (one.amount as Json).amount_minor)).toEqual([3_700, 0]);
  });
});

async function campaign(terms: Json): Promise<string> {
  const made = await shop.call('POST', '/v1/ops/billing/promo-campaigns', 'operator', {
    name: 'Launch',
    kind: 'discount',
    ...terms,
  });
  if (made.status !== 201) throw new Error(`the campaign answered ${made.status}: ${made.body.detail}`);
  const codes = await shop.call('POST', `/v1/ops/billing/promo-campaigns/${made.body.id}/codes`, 'operator', {
    code: 'LAUNCH',
    uses: 1,
  });
  if (codes.status !== 201) throw new Error(`the code answered ${codes.status}: ${codes.body.detail}`);
  return 'LAUNCH';
}

describe('a renewal the card refuses', () => {
  const late = async () => (await account()).subscription as Json;

  it('is late, is tried again, and comes back with its credits', async () => {
    await shop.bought(STARTER);
    await shop.driver.cards('card');
    await due();
    expect((await shop.seen()).slice(0, 2)).toEqual(['past_due', 'starter']);
    expect(await late()).toMatchObject({
      renews_at: null,
      late: { since: '2027-01-09T15:00:01.000Z', pay_url: null, next_try_at: '2027-01-10T15:00:01.000Z' },
    });
    expect(await shop.mails()).toContain("The payment for your Starter plan didn't go through");
    // A refused charge that nobody can pay any more is no invoice.
    expect((await invoices()).map((one) => one.kind)).toEqual(['plan']);
    await pass(1.5 * DAY_MS);
    expect((await orders()).map((one) => one.status)).toEqual(['canceled', 'failed']);
    await shop.driver.cards('paid');
    await pass(2 * DAY_MS);
    expect((await orders()).map((one) => one.status)).toEqual(['canceled', 'canceled', 'paid']);
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    // It pays for the month that was due.
    expect((await shop.subscription()).period_end).toEqual(at('2027-02-09T15:00:00Z'));
  });

  it('is tried soon after somebody opened the page for the card, and not at every visit', async () => {
    await shop.bought(STARTER);
    await shop.driver.cards('card');
    await due();
    const portal = async () => {
      const answer = await shop.call('POST', '/v1/billing/portal', 'owner');
      expect(answer.status).toBe(200);
      return answer.body;
    };
    expect(await portal()).toMatchObject({ fields: {} });
    expect((await late()).late).toMatchObject({ next_try_at: '2027-01-09T16:00:01.000Z' });
    await pass(2 * HOUR_MS);
    expect(await orders()).toHaveLength(2);
    shop.h.clock.advance(3 * HOUR_MS);
    await shop.driver.cards('paid');
    await portal();
    expect((await late()).late).toMatchObject({ next_try_at: '2027-01-09T20:10:01.000Z' });
    await pass(HOUR_MS);
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
  });

  it(
    'moves to Free after a week, still comes back by a later try, and ends after a month',
    async () => {
      await shop.bought(STARTER);
      await shop.driver.cards('card');
      await due();
      const tries = async () => (await orders()).length;
      await pass(8 * DAY_MS);
      expect((await shop.seen()).slice(0, 2)).toEqual(['free', 'free']);
      expect(await tries()).toBe(5);
      await pass(15 * DAY_MS);
      expect(await tries()).toBe(7);
      expect((await late()).late).toMatchObject({ next_try_at: null });
      await pass(8 * DAY_MS);
      expect(await shop.subscription()).toMatchObject({ status: 'ended', end_reason: 'unpaid', next_look_at: null });
      expect((await orders()).every((one) => one.status === 'canceled')).toBe(true);
      expect(alerts()).toEqual([]);
    },
    { timeout: 30_000 },
  );

  it('is given up when the owner cancels or buys another plan', async () => {
    await shop.bought(STARTER);
    await shop.driver.cards('card');
    await due();
    expect((await shop.call('POST', '/v1/billing/cancel', 'owner')).status).toBe(200);
    expect(await shop.subscription()).toMatchObject({ status: 'ended', end_reason: 'canceled' });
    expect((await orders()).map((one) => one.status)).toEqual(['canceled']);
    await shop.driver.cards('paid');
    await shop.bought(PRO);
    expect(await shop.seen()).toEqual(['active', 'pro', 'plan 6000']);
  });

  it('that turns out paid twice waits for an operator, who pays it back', async () => {
    await shop.bought(STARTER);
    const { provider } = shop;
    // The provider says that the card was refused, and changes its mind after the next try was paid.
    const charges = provider.charge.bind(provider);
    let first: string | null = null;
    provider.charge = async (request) => {
      const made = await charges(request);
      if (first !== null) return made;
      first = made.id;
      return { ...made, status: 'failed', failure: 'card', paidAt: null, payUrl: null };
    };
    const givesUp = provider.giveUp.bind(provider);
    const read = provider.read.bind(provider);
    let wrong = true;
    const asRefused = <T extends { id: string } | null>(record: T): T =>
      wrong && record?.id === first ? { ...record, status: 'failed', failure: 'card', paidAt: null } : record;
    provider.read = async (ref) => asRefused(await read(ref));
    provider.giveUp = async (id) =>
      id === first ? { ...(await givesUp(id)), status: 'void', paidAt: null } : givesUp(id);
    await due();
    shop.h.clock.advance(DAY_MS + 2_000);
    await shop.sweep();
    expect((await orders()).map((one) => one.status)).toEqual(['canceled', 'paid']);
    wrong = false;
    expect(await lookAt(shop.deps, provider as never, { kind: 'charge', id: first ?? '' })).toBe('review');
    const [order] = await orders();
    expect(order).toMatchObject({ status: 'review', reason: 'paid_twice' });
    expect(alerts()).toEqual(['paid_twice']);
    const answer = await shop.call('POST', `/v1/ops/billing/orders/${order?.id}/resolve`, 'operator', {
      decision: 'refund',
      reason: 'Paid twice',
    });
    expect([answer.status, answer.body.resolution]).toEqual([200, 'refunded']);
    expect((await shop.subscription()).status).toBe('active');
  });
});

describe('a suspended organization', () => {
  const kitStatus = (status: 'active' | 'suspended') =>
    withPlatform(database.db, (tx) =>
      inModule(tx, 'core', (db) =>
        db.updateTable('core.orgs').set({ kit_status: status }).where('id', '=', ORG).execute(),
      ),
    );

  it('pays nothing until it is back, and then from the month it comes back in', async () => {
    await shop.bought(STARTER);
    await kitStatus('suspended');
    for (let week = 0; week < 14; week += 1) {
      shop.h.clock.advance(7 * DAY_MS);
      await shop.sweep();
    }
    expect(await orders()).toEqual([]);
    await kitStatus('active');
    await shop.run(plansDueJob);
    await shop.sweep();
    expect((await orders()).map((one) => one.status)).toEqual(['paid']);
    expect(await shop.subscription()).toMatchObject({
      period_start: at('2027-03-09T15:00:00Z'),
      period_end: at('2027-04-09T15:00:00Z'),
    });
  });
});

describe('sales tax of our own', () => {
  const RATES = new Map([
    ['CA-ON', 13],
    ['CA-QC', 14.975],
    ['CA-AB', 5],
  ]);
  const buy = (body: Json) => shop.call('POST', '/v1/billing/checkout', 'owner', body);

  beforeEach(() => useTaxRates(shop.services, RATES));

  it('needs to know where the business is, and goes on every payment', async () => {
    expect(await account()).toMatchObject({ tax_region: null, tax_region_needed: true });
    const refused = await buy({ item: STARTER });
    expect([refused.status, refused.body.detail]).toEqual([
      422,
      'Say where the business is in `region`, such as CA-ON: its sales tax goes by that.',
    ]);
    expect((await buy({ item: STARTER, region: 'CA-XX' })).status).toBe(422);
    expect((await buy({ item: STARTER, region: 'Ontario' })).status).toBe(422);
    const answer = await buy({ item: STARTER, region: 'CA-QC' });
    expect(answer.status).toBe(200);
    expect(await account()).toMatchObject({ tax_region: 'CA-QC', tax_region_needed: false });
    await shop.driver.pay(await shop.checkoutId((answer.body.order as Json).id));
    await shop.deliver();
    await due();
    shop.h.clock.advance(1_000);
    await shop.call('POST', '/v1/billing/change-plan', 'owner', { price: PRO });
    expect((await invoices()).map((one) => [one.kind, (one.tax as Json).amount_minor])).toEqual([
      ['upgrade', 749],
      ['renewal', 554],
      ['plan', 554],
    ]);
  });

  it('goes back with a refund, which waits while the bank has no payment', async () => {
    const answer = await buy({ item: STARTER, region: 'CA-ON' });
    await shop.driver.pay(await shop.checkoutId((answer.body.order as Json).id));
    await shop.deliver();
    const [invoice] = await invoices();
    const refund = await shop.call('POST', `/v1/ops/billing/invoices/${invoice?.id}/refund`, 'operator', {
      amount_minor: 1_000,
      reason: 'As agreed',
    });
    expect(refund.body).toMatchObject({ status: 'waiting', total: { amount_minor: 1_130 } });
    await pass(4 * HOUR_MS);
    await shop.run(paymentsStuckJob);
    expect(alerts()).toEqual([]);
    await shop.driver.settle();
    await pass(4 * HOUR_MS);
    expect((await invoices())[0]).toMatchObject({ refunded: { amount_minor: 1_130 } });
  });

  it('is none where no rate is set, and is asked for again when the business moves', async () => {
    const first = await buy({ item: STARTER, region: 'US-NY' });
    const second = await buy({ item: STARTER, region: 'CA-AB' });
    expect((second.body.order as Json).id).toBe((first.body.order as Json).id);
    await shop.driver.pay(await shop.checkoutId((second.body.order as Json).id));
    await shop.deliver();
    const pack = await buy({ item: PACK });
    expect(pack.status).toBe(200);
    expect(await account()).toMatchObject({ tax_region: 'CA-AB' });
  });

  it('is left out, with a warning, for a plan bought before there were rates', async () => {
    useTaxRates(shop.services, new Map());
    await shop.bought(PRO_YEAR);
    useTaxRates(shop.services, RATES);
    await due();
    expect((await invoices()).map((one) => (one.tax as Json).amount_minor)).toEqual([0, 0]);
    expect(shop.logs.some((line) => String(line.msg ?? line.message).includes('has no sales tax'))).toBe(true);
  });
});

describe('extra phone numbers where we renew the plan', () => {
  it('are charged with each of our renewals, and leave it when fewer are wanted', async () => {
    const want = (quantity: number) => shop.call('PUT', '/v1/billing/extra-numbers', 'owner', { quantity });
    await shop.bought(STARTER);
    expect((await want(2)).body.order).toMatchObject({ status: 'paid', amount: { amount_minor: 600 } });
    await due();
    expect((await invoices())[0]).toMatchObject({ kind: 'renewal', status: 'paid', amount: { amount_minor: 4_300 } });
    await want(1);
    await due();
    expect((await invoices())[0]).toMatchObject({ kind: 'renewal', status: 'paid', amount: { amount_minor: 4_000 } });
    expect((await account()).subscription).toMatchObject({ extra_numbers: 1, next_extra_numbers: null });
    expect(((await account()).limits as Json).phone_numbers).toBe(2);
  });
});

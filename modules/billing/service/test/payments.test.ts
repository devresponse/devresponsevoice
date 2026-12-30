// Buying a tier or credits and what follows (docs/design/billing-design.md, sections 5, 6 and 8): the
// checkout, the provider's messages in every order, renewals, late payments, changes of tier and
// canceling, through the API and the jobs, with the contracts' fake provider behind them.

import { VendorError, type VoicePermission } from '@devresponse/voice-contracts';
import { FAKE_BILLING_SIGNATURE_HEADER } from '@devresponse/voice-contracts/fakes';
import { inModule, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { EnrolmentService } from '../src/enrolments.ts';
import { paymentsStuckJob } from '../src/jobs.ts';
import { accountSeed, clearLimits, ensureOrg, managedFor, seedAccount } from './helpers.ts';
import {
  type Answer,
  type CreateProvider,
  DAY_MS,
  fakeProvider,
  HOUR_MS,
  type Json,
  NOW,
  OUR_SITE,
  Shop,
  UI,
} from './payments-helpers.ts';

const database = useTestDatabase();
const ORG = 'org_pay_a';
const OTHER = 'org_pay_b';
const OPERATOR = 'org_devresponse';

const STARTER = 'starter-month-cad@1';
const PRO = 'pro-month-cad@1';
const STARTER_YEAR = 'starter-year-cad@1';
const PRO_YEAR = 'pro-year-cad@1';
const PACK = 'pack-1000-cad@1';

let shop: Shop;

beforeAll(async () => {
  await database.ready();
  for (const org of [ORG, OTHER, OPERATOR]) await ensureOrg(database, org);
});

beforeEach(async () => {
  await clearLimits(database);
  openShop();
  // The month of Free has run for five days.
  shop.h.clock.advance(-5 * DAY_MS);
  await account();
  shop.h.clock.set(NOW);
});

function openShop(create?: CreateProvider): void {
  shop = new Shop(database, create);
  shop.person('owner', ORG);
  shop.person('reader', ORG, ['voice.billing.read']);
  shop.person('other', OTHER);
  const operates: VoicePermission[] = ['voice.ops.read', 'voice.ops.manage', 'voice.billing.manage'];
  shop.person('operator', OPERATOR, operates);
  shop.h.people.setPeople(ORG, 'billing_managers', [
    { userId: 'somebody', email: 'first@example.com', name: null },
    { userId: 'owner', email: 'owner@example.com', name: 'Olive Owner' },
  ]);
  shop.h.people.setPeople(OTHER, 'billing_managers', [{ userId: 'other', email: 'other@example.com', name: null }]);
}

const at = (ms: number): string => new Date(Date.parse(NOW) + ms).toISOString();
const account = async (token = 'owner'): Promise<Json> => (await shop.call('GET', '/v1/billing/account', token)).body;
const buy = (item: string, more: Json = {}, token = 'owner'): Promise<Answer> =>
  shop.call('POST', '/v1/billing/checkout', token, { item, ...more });
const change = (price: string): Promise<Answer> => shop.call('POST', '/v1/billing/change-plan', 'owner', { price });
const cancel = (): Promise<Answer> => shop.call('POST', '/v1/billing/cancel', 'owner');
const orderOf = (answer: Answer): Json => answer.body.order as Json;
const order = async (id: unknown): Promise<Json> => (await shop.call('GET', `/v1/billing/orders/${id}`, 'owner')).body;
const invoices = async (): Promise<Json[]> =>
  (await shop.call('GET', '/v1/billing/invoices', 'owner')).body.items as Json[];
const detail = (answer: Answer) => [answer.status, answer.body.detail];
/** What a member sees of the plan: the state, the tier, and the credits left of each kind. */
const seen = async () => {
  const { state, plan, credits } = await account();
  const kinds = (credits as { by_kind: Array<{ kind: string; left: number }> }).by_kind;
  return [state, (plan as Json).key, ...kinds.map(({ kind, left }) => `${kind} ${left}`)];
};
const checkoutId = async (id: unknown): Promise<string> =>
  shop.read(ORG, async (db) => {
    const row = await db
      .selectFrom('billing.orders')
      .select('checkout_id')
      .where('id', '=', String(id))
      .executeTakeFirstOrThrow();
    return row.checkout_id ?? '';
  });
const subscription = () =>
  shop.read(ORG, (db) =>
    db.selectFrom('billing.subscriptions').selectAll().orderBy('created_at', 'desc').limit(1).executeTakeFirstOrThrow(),
  );
/** The subscription at the provider. */
const atProvider = async () => {
  const record = await shop.provider.read({
    kind: 'subscription',
    id: (await subscription()).provider_subscription_id ?? '',
  });
  if (record?.kind !== 'subscription') throw new Error('the provider has no such subscription');
  return record;
};

/** Buys the item and pays for it on the page, and the provider's messages arrive. */
async function bought(item: string): Promise<Json> {
  const answer = await buy(item);
  expect(answer.status).toBe(200);
  const { id } = orderOf(answer);
  await shop.driver.pay(await checkoutId(id));
  await shop.deliver();
  return orderOf(answer);
}

/** Leaves five of the month's credits: they last a day past its end, for a renewal to come. */
const spend = () =>
  shop.read(ORG, (db) =>
    db
      .updateTable('billing.credit_lots')
      .set({ remaining: 5_000 })
      .where('kind', '=', 'plan')
      .where('remaining', '>', '0')
      .execute(),
  );

/** The paid month ends and the provider renews. Answers the renewal's charge. */
async function renews(): Promise<string> {
  const row = await subscription();
  shop.h.clock.set(new Date(row.period_end.getTime() + 1_000));
  const charge = await shop.driver.renew(row.provider_subscription_id ?? '');
  await shop.sweep();
  await shop.deliver();
  return charge ?? '';
}

describe('buying a tier', () => {
  it('answers the page to pay on, and changes nothing until the provider says it is paid', async () => {
    const answer = await buy(PRO, { return_url: `${OUR_SITE}/dashboard?tab=plan` });
    expect(answer.status).toBe(200);
    expect(String(answer.body.url)).toMatch(/^https:\/\//);
    expect(orderOf(answer)).toMatchObject({
      kind: 'plan',
      item: PRO,
      status: 'open',
      amount: { amount_minor: 8_700, currency: 'CAD' },
      created_at: NOW,
      completed_at: null,
    });
    const customer = await shop.read(ORG, (db) =>
      db.selectFrom('billing.provider_customers').select('customer_id').executeTakeFirstOrThrow(),
    );
    expect(await shop.driver.customer(customer.customer_id)).toEqual({
      name: `Test ${ORG}`,
      email: 'owner@example.com',
    });
    const { id } = orderOf(answer);
    await shop.driver.pay(await checkoutId(id));
    // The person is back from the page before the message.
    expect((await order(id)).status).toBe('open');
    expect(await seen()).toEqual(['free', 'free', 'plan 300']);

    await shop.deliver();
    expect(await order(id)).toMatchObject({ status: 'paid', completed_at: NOW });
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);
    const now = await account();
    expect(now).toMatchObject({ month_start: NOW, month_end: '2027-01-09T15:00:00.000Z', month_credits: 6_000 });
    expect(now.subscription).toEqual({
      price: { id: PRO, period: 'month', amount: { amount_minor: 8_700, currency: 'CAD' } },
      plan: { key: 'pro', name: 'Pro', version: 1 },
      renews_at: '2027-01-09T15:00:00.000Z',
      ends_at: null,
      next_amount: { amount_minor: 8_700, currency: 'CAD' },
      next: null,
      late: null,
    });
    const [invoice, ...more] = await invoices();
    expect(more).toEqual([]);
    expect(invoice).toMatchObject({
      kind: 'plan',
      description: 'Pro, each month',
      amount: { amount_minor: 8_700, currency: 'CAD' },
      tax: { amount_minor: 1_131, currency: 'CAD' },
      refunded: { amount_minor: 0, currency: 'CAD' },
      status: 'paid',
      pay_url: null,
      issued_at: NOW,
      paid_at: NOW,
    });
    expect(shop.events(ORG)).toEqual([
      ['billing.plan_changed', { plan: 'pro', previous_plan: 'free', interval: 'month', state: 'active' }],
      [
        'billing.invoice_paid',
        {
          invoice_id: invoice?.id,
          amount: { amount_minor: 8_700, currency: 'CAD' },
          tax: { amount_minor: 1_131, currency: 'CAD' },
        },
      ],
    ]);
    const ops = await shop.call('GET', `/v1/ops/billing/accounts/${ORG}`, 'operator');
    expect(ops.body).toMatchObject({ state: 'active', plan_key: 'pro', price_key: 'pro-month-cad', price_version: 1 });
  });

  it('sends a person back only to a site of ours', async () => {
    const { page } = await shop.read(ORG, async (db) => {
      await buy(PRO);
      const row = await db.selectFrom('billing.orders').select('return_url').executeTakeFirst();
      return { page: row?.return_url };
    });
    expect(page === undefined || page === `${UI}/app/voice/billing`).toBe(true);
    for (const url of ['https://evil.example.net/', 'https://www.example.org.evil.net/', 'http://www.example.org/']) {
      expect((await buy(PRO, { return_url: url })).status).toBe(422);
    }
  });

  const variants: Array<[string, () => Promise<unknown>]> = [
    ['in order', () => shop.deliver()],
    ['the other way round', () => shop.deliver({ reverse: true })],
    ['three times each', () => shop.deliver({ times: 3 })],
    [
      'all at once',
      async () => {
        await Promise.all((await shop.driver.takeWebhooks()).map((request) => shop.hook(request)));
        await Promise.all([shop.run(), shop.run(), shop.run()]);
      },
    ],
    [
      'with their jobs lost',
      async () => {
        for (const request of await shop.driver.takeWebhooks()) await shop.hook(request);
        shop.loseJobs();
        await shop.sweep();
      },
    ],
    [
      'never',
      async () => {
        await shop.driver.takeWebhooks();
        shop.h.clock.advance(61_000);
        await shop.sweep();
      },
    ],
    [
      'while the provider is down',
      async () => {
        for (let times = 0; times < 4; times += 1) await shop.driver.failNext('unavailable');
        await shop.deliver();
        for (let times = 0; times < 4; times += 1) {
          shop.h.clock.advance(5 * 60_000);
          await shop.sweep();
        }
      },
    ],
  ];
  for (const [how, arrive] of variants) {
    it(`starts it once when the messages come ${how}`, async () => {
      const { id } = orderOf(await buy(STARTER));
      await shop.driver.pay(await checkoutId(id));
      await arrive();
      expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
      expect((await order(id)).status).toBe('paid');
      expect((await invoices()).map((invoice) => [invoice.kind, invoice.status])).toEqual([['plan', 'paid']]);
      expect(shop.events(ORG).map(([type]) => type)).toEqual(['billing.plan_changed', 'billing.invoice_paid']);
      const row = await subscription();
      expect([row.status, row.price_id, row.terms_sent]).toEqual(['active', STARTER, 1]);
      expect((await atProvider()).lines).toEqual([{ itemId: STARTER, quantity: 1 }]);
    });
  }

  it('keeps the credits of a trial beside the paid month, and ends the trial', async () => {
    await shop.call('POST', '/v1/billing/trial', 'owner');
    expect(await seen()).toEqual(['trial', 'pro', 'trial 500', 'plan 300']);
    await bought(STARTER);
    expect(await seen()).toEqual(['active', 'starter', 'trial 500', 'plan 2000']);
    expect((await account()).trial).toEqual({ status: 'used', available_from: null, ends_at: null });
  });

  it('has one page open at a time, and answers the same one again', async () => {
    const first = await buy(PRO);
    const again = await buy(PRO);
    expect([orderOf(again).id, again.body.url]).toEqual([orderOf(first).id, first.body.url]);
    const second = await buy(STARTER);
    expect(orderOf(second).id).not.toBe(orderOf(first).id);
    expect((await order(orderOf(first).id)).status).toBe('canceled');
    const closed = await checkoutId(orderOf(first).id);
    await expect(Promise.resolve().then(() => shop.driver.pay(closed))).rejects.toThrow('the page is closed');
    // Many at once are still one page.
    const answers = await Promise.all([buy(PRO), buy(PRO), buy(PRO)]);
    expect(new Set(answers.filter(({ status }) => status === 200).map((answer) => orderOf(answer).id)).size).toBe(1);
    const open = await shop.read(ORG, (db) =>
      db.selectFrom('billing.orders').select('id').where('status', '=', 'open').execute(),
    );
    expect(open.length).toBe(1);
  });

  it('carries out a page that was paid while another item was chosen', async () => {
    const first = await buy(STARTER);
    await shop.driver.pay(await checkoutId(orderOf(first).id));
    await shop.driver.takeWebhooks();
    expect(detail(await buy(PRO))).toEqual([
      409,
      'This organization has a plan already. Change it instead of buying another.',
    ]);
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
  });

  it('forgets a page nobody paid on', async () => {
    const { id } = orderOf(await buy(PRO));
    shop.h.clock.advance(DAY_MS);
    await shop.driver.expire(await checkoutId(id));
    await shop.driver.takeWebhooks();
    await shop.sweep();
    expect((await order(id)).status).toBe('expired');
    expect(await seen()).toEqual(['free', 'free', 'plan 300']);
    expect((await buy(PRO)).status).toBe(200);
  });

  it('refuses who may not buy, and what is not on sale', async () => {
    expect((await buy(PRO, {}, 'reader')).status).toBe(403);
    expect((await buy('pro-month-cad@7')).status).toBe(422);
    expect((await buy('extra-number-month-cad@1')).status).toBe(422);
    expect((await buy(PRO, { promo_code: 'NOPE' })).status).toBe(422);
    expect((await shop.call('GET', '/v1/billing/orders/order_of_nobody', 'owner')).status).toBe(404);
    const mine = orderOf(await buy(PRO));
    expect((await shop.call('GET', `/v1/billing/orders/${mine.id}`, 'other')).status).toBe(404);

    shop.h.people.setPeople(OTHER, 'billing_managers', []);
    expect((await buy(PRO, {}, 'other')).status).toBe(409);
    await seedAccount(database, OTHER, accountSeed({ state: 'managed', managed: managedFor(100) }));
    expect(detail(await buy(PRO, {}, 'other'))).toEqual([
      409,
      'This organization has terms agreed with DevResponse. Ask us to change them.',
    ]);
    await seedAccount(database, OTHER, accountSeed({ state: 'free', suspended: true }));
    expect((await buy(PRO, {}, 'other')).status).toBe(403);
  });

  it("waits until the business's claim is final", async () => {
    await new EnrolmentService({ db: database.db, limits: shop.h.limits }).enrol(ORG, {
      productOrgId: OTHER,
      business: 'biz_1',
      version: 1,
      claimFinalAt: new Date(at(7 * DAY_MS)),
    });
    expect(detail(await buy(PRO))).toEqual([409, "Buying opens when this business's claim is final."]);
    shop.h.clock.advance(7 * DAY_MS);
    expect((await buy(PRO)).status).toBe(200);
  });

  it('is closed while no provider is set up, and says so', async () => {
    expect((await shop.call('GET', '/v1/billing/plans', 'owner')).body.payments_open).toBe(true);
    openShop((now) => fakeProvider({ mode: null, now }));
    expect((await shop.call('GET', '/v1/billing/plans', 'owner')).body.payments_open).toBe(false);
    expect((await buy(PRO)).status).toBe(503);
    expect((await shop.call('POST', '/v1/billing/portal', 'owner')).status).toBe(503);
  });

  it('answers 503 when the provider fails, and goes on with the same order after', async () => {
    await shop.driver.failNext('unavailable');
    expect((await buy(PRO)).status).toBe(503);
    expect((await buy(PRO)).status).toBe(200);
    const orders = await shop.read(ORG, (db) => db.selectFrom('billing.orders').select('status').execute());
    expect(orders).toEqual([{ status: 'open' }]);
  });

  it('allows ten checkouts an hour', async () => {
    for (let count = 0; count < 5; count += 1) {
      expect((await buy(PRO)).status).toBe(200);
      expect((await buy(STARTER)).status).toBe(200);
    }
    expect((await buy(PRO)).status).toBe(429);
    // The page that is open stays open.
    expect((await buy(STARTER)).status).toBe(200);
    shop.h.clock.advance(HOUR_MS + 1);
    expect((await buy(PRO)).status).toBe(200);
  });
});

describe('packs of credits', () => {
  it('go with a paid tier, and never end', async () => {
    expect(detail(await buy(PACK))).toEqual([409, 'Packs of credits go with a paid plan. Choose a plan first.']);
    await bought(STARTER);
    const { id } = await bought(PACK);
    expect(await order(id)).toMatchObject({ kind: 'pack', status: 'paid' });
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000', 'pack 1000']);
    const lots = (await shop.call('GET', '/v1/billing/credits', 'owner')).body.lots as Json[];
    expect(lots.find((lot) => lot.kind === 'pack')).toMatchObject({ granted: 1_000, ends_at: null });
    expect((await invoices()).map((invoice) => invoice.description).sort()).toEqual([
      '1,000 AI credits',
      'Starter, each month',
    ]);
    await renews();
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000', 'pack 1000']);
  });

  it('cost a new buyer at most CA$100 in the first 30 days', async () => {
    await bought(PRO);
    await bought('pack-2500-cad@1');
    await bought('pack-2500-cad@1');
    expect((await buy('pack-500-cad@1')).status).toBe(403);
    shop.h.clock.advance(30 * DAY_MS);
    expect((await buy('pack-500-cad@1')).status).toBe(200);
  });
});

describe('a renewal', () => {
  it('brings the next month once it is paid, however often it is told', async () => {
    await bought(STARTER);
    await spend();
    await renews();
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
    const now = await account();
    expect(now).toMatchObject({ month_start: '2027-01-09T15:00:00.000Z', month_end: '2027-02-09T15:00:00.000Z' });
    expect((await invoices()).map((invoice) => [invoice.kind, invoice.description, invoice.status])).toEqual([
      ['renewal', 'Starter, each month', 'paid'],
      ['plan', 'Starter, each month', 'paid'],
    ]);
    await shop.sweep();
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
  });

  it('is found when no message came', async () => {
    await bought(STARTER);
    await spend();
    const row = await subscription();
    shop.h.clock.set(row.period_end);
    await shop.driver.renew(row.provider_subscription_id ?? '');
    await shop.driver.takeWebhooks();
    await shop.sweep();
    // The month has ended and isn't paid: no new credits yet, and the tier stays.
    expect(await seen()).toEqual(['active', 'starter', 'plan 5']);
    shop.h.clock.advance(2 * HOUR_MS);
    await shop.sweep();
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
  });

  it('pays for a year, whose credits come each month', async () => {
    await bought(STARTER_YEAR);
    expect((await account()).subscription).toMatchObject({ renews_at: '2027-12-09T15:00:00.000Z' });
    for (const month of ['2027-01-09', '2027-02-09', '2027-11-09']) {
      shop.h.clock.set(`${month}T15:00:01Z`);
      await shop.sweep();
      expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
      await spend();
    }
    shop.h.clock.set('2027-12-09T15:00:01Z');
    await shop.sweep();
    expect(await seen()).toEqual(['active', 'starter', 'plan 5']);
  });
});

describe('a payment that fails', () => {
  it('keeps the tier for a week with outbound paused, reminds, and brings it back when it is paid', async () => {
    await bought(PRO);
    await spend();
    await shop.driver.cards('card');
    const charge = await renews();
    expect(await seen()).toEqual(['past_due', 'pro', 'plan 5']);
    const late = await account();
    const graceEnds = '2027-01-16T15:00:01.000Z';
    expect(late).toMatchObject({ grace_ends_at: graceEnds });
    expect(late.subscription).toMatchObject({
      renews_at: null,
      late: { since: '2027-01-09T15:00:01.000Z', pay_url: (await invoices())[0]?.pay_url },
    });
    expect(shop.events(ORG).filter(([type]) => type === 'billing.past_due')).toEqual([
      ['billing.past_due', { grace_ends_at: graceEnds }],
    ]);
    expect(await shop.mails()).toEqual(["The payment for your Pro plan didn't go through"]);
    expect((await change(STARTER)).status).toBe(409);
    expect((await buy(PACK)).status).toBe(409);
    expect((await buy(PRO)).status).toBe(409);

    // Another refusal says nothing new.
    shop.h.clock.advance(3 * DAY_MS);
    await shop.driver.tryCharge(charge);
    await shop.deliver();
    await shop.sweep();
    await shop.sweep();
    shop.h.clock.advance(3 * DAY_MS);
    await shop.sweep();
    expect(await shop.mails()).toEqual([
      "The payment for your Pro plan didn't go through",
      'Your Pro plan is still not paid',
      'Your Pro plan is still not paid',
    ]);
    shop.h.clock.advance(DAY_MS);
    await shop.sweep();
    expect(await seen()).toEqual(['free', 'free', 'plan 300']);
    expect((await shop.mails()).at(-1)).toBe('Your organization is on the Free plan now');
    expect((await account()).subscription).toMatchObject({ plan: { key: 'pro' }, late: {} });

    shop.h.clock.advance(2 * DAY_MS);
    await shop.driver.payCharge(charge);
    await shop.deliver({ times: 2 });
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);
    expect((await account()).subscription).toMatchObject({ renews_at: '2027-02-09T15:00:00.000Z', late: null });
    expect((await account()).month_credits).toBe(6_000);
  });

  it('is not late when an older answer comes after the payment', async () => {
    await bought(PRO);
    await shop.driver.cards('card');
    const row = await subscription();
    shop.h.clock.set(new Date(row.period_end.getTime() + 1_000));
    const charge = (await shop.driver.renew(row.provider_subscription_id ?? '')) ?? '';
    await shop.driver.tryCharge(charge);
    const refused = await shop.provider.read({ kind: 'charge', id: charge });
    await shop.driver.payCharge(charge);
    await shop.deliver();
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);
    const { settleCharge } = await import('../src/payments/settle.ts');
    await settleCharge(shop.deps, shop.provider as never, refused as never);
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);
  });

  it('ends the subscription after 30 days, or when the provider stops', async () => {
    await bought(PRO);
    await shop.driver.cards('card');
    await renews();
    shop.h.clock.advance(7 * DAY_MS);
    await shop.sweep();
    expect(await seen()).toEqual(['free', 'free', 'plan 300']);
    shop.h.clock.advance(23 * DAY_MS);
    await shop.sweep();
    expect((await atProvider()).status).toBe('ended');
    expect(await subscription()).toMatchObject({ status: 'ended', end_reason: 'unpaid' });
    expect((await account()).subscription).toBeNull();
    expect((await invoices()).map((invoice) => invoice.status)).toEqual(['open', 'paid']);
    await shop.deliver();
    expect((await invoices()).map((invoice) => invoice.status)).toEqual(['void', 'paid']);

    await clearLimits(database);
    openShop();
    await bought(PRO);
    await shop.driver.cards('card');
    const charge = await renews();
    await shop.driver.stopTrying(charge);
    await shop.deliver();
    expect(await seen()).toEqual(['free', 'free', 'plan 300']);
    expect(await subscription()).toMatchObject({ status: 'ended', end_reason: 'provider' });
  });

  it('lets somebody who fell to Free buy again, and gives up the old debt', async () => {
    await bought(PRO);
    await shop.driver.cards('card');
    const charge = await renews();
    shop.h.clock.advance(7 * DAY_MS);
    await shop.sweep();
    await shop.driver.cards('paid');
    await bought(STARTER);
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
    await expect(Promise.resolve().then(() => shop.driver.payCharge(charge))).rejects.toThrow('nothing to pay');
    const rows = await shop.read(ORG, (db) =>
      db.selectFrom('billing.subscriptions').select(['status', 'end_reason']).orderBy('created_at').execute(),
    );
    expect(rows).toEqual([
      { status: 'ended', end_reason: 'replaced' },
      { status: 'active', end_reason: null },
    ]);
  });
});

describe('a higher tier', () => {
  const preview = (price: string) =>
    shop.call('GET', `/v1/billing/change-plan?price=${encodeURIComponent(price)}`, 'owner');

  it('starts at once for the full difference, and the renewal date stays', async () => {
    await bought(STARTER);
    shop.h.clock.advance(20 * DAY_MS);
    expect((await preview(PRO)).body).toEqual({
      price: { id: PRO, period: 'month', amount: { amount_minor: 8_700, currency: 'CAD' } },
      plan: { key: 'pro', name: 'Pro', version: 1 },
      when: 'now',
      starts_at: null,
      amount: { amount_minor: 5_000, currency: 'CAD' },
    });
    const answer = await change(PRO);
    expect(answer.status).toBe(200);
    expect(answer.body.url).toBeNull();
    expect(orderOf(answer)).toMatchObject({ kind: 'upgrade', status: 'paid', amount: { amount_minor: 5_000 } });
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);
    expect((await account()).subscription).toMatchObject({
      renews_at: '2027-01-09T15:00:00.000Z',
      next_amount: { amount_minor: 8_700 },
    });
    expect((await invoices())[0]).toMatchObject({ kind: 'upgrade', description: 'Pro instead of Starter' });
    expect((await atProvider()).lines).toEqual([{ itemId: PRO, quantity: 1 }]);
    await shop.deliver();
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);
    await renews();
    expect((await invoices())[0]).toMatchObject({ kind: 'renewal', amount: { amount_minor: 8_700 } });
  });

  it('costs the months left on a yearly plan, the current one included', async () => {
    await bought(STARTER_YEAR);
    // In the ninth month: four are left.
    shop.h.clock.set('2027-08-20T12:00:00Z');
    await shop.sweep();
    const answer = await change(PRO_YEAR);
    expect(orderOf(answer)).toMatchObject({ amount: { amount_minor: Math.round((50_000 * 4) / 12) }, status: 'paid' });
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);
    expect((await account()).subscription).toMatchObject({ renews_at: '2027-12-09T15:00:00.000Z' });
  });

  it('with the other period starts now by the month, and by the year from the renewal', async () => {
    await bought(STARTER);
    expect((await preview(PRO_YEAR)).body).toMatchObject({
      price: { id: PRO_YEAR },
      when: 'now',
      amount: { amount_minor: 5_000 },
    });
    const answer = await change(PRO_YEAR);
    expect((answer.body.account as Json).subscription).toMatchObject({
      price: { id: PRO },
      next: { price: { id: PRO_YEAR }, starts_at: '2027-01-09T15:00:00.000Z' },
      next_amount: { amount_minor: 87_000 },
    });
    await renews();
    expect((await account()).subscription).toMatchObject({ price: { id: PRO_YEAR }, next: null });
    expect((await account()).subscription).toMatchObject({ renews_at: '2028-01-09T15:00:00.000Z' });
  });

  it('waits for the card its bank refused, for a day', async () => {
    await bought(STARTER);
    await shop.driver.cards('confirm');
    const answer = await change(PRO);
    expect(answer.status).toBe(200);
    expect(orderOf(answer).status).toBe('failed');
    expect(String(answer.body.url)).toMatch(/^https:\/\//);
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
    const charge = String(answer.body.url).split('/').at(-1) ?? '';
    await shop.driver.payCharge(charge);
    await shop.deliver();
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);

    await clearLimits(database);
    openShop();
    await bought(STARTER);
    await shop.driver.cards('card');
    const refused = await change(PRO);
    shop.h.clock.advance(DAY_MS);
    await shop.sweep();
    expect((await order(orderOf(refused).id)).status).toBe('canceled');
    const gone = String(refused.body.url).split('/').at(-1) ?? '';
    await expect(Promise.resolve().then(() => shop.driver.payCharge(gone))).rejects.toThrow('nothing to pay');
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
  });

  it('is never charged later when the provider gave no answer', async () => {
    await bought(STARTER);
    await shop.driver.failNext('unavailable');
    expect((await change(PRO)).status).toBe(503);
    // At once again: it may still be charged, so a second one waits.
    expect((await change(PRO)).status).toBe(409);
    shop.h.clock.advance(20 * 60_000);
    await shop.sweep();
    const charges = await shop.provider.charges(new Date(0), new Date('2100-01-01T00:00:00Z'));
    expect(charges.length).toBe(1);
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
    expect((await change(PRO)).status).toBe(200);
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);
  });

  it('is carried out when it was charged but the answer was lost', async () => {
    await bought(STARTER);
    const real = shop.provider.charge.bind(shop.provider);
    shop.provider.charge = async (request) => {
      await real(request);
      throw new VendorError({ kind: 'timeout', adapter: 'fake', message: 'no answer in time' });
    };
    expect((await change(PRO)).status).toBe(503);
    await shop.driver.takeWebhooks();
    shop.h.clock.advance(61_000);
    await shop.sweep();
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);
  });
});

describe('a lower tier, and canceling', () => {
  it('starts with the renewal, and can be undone until then', async () => {
    await bought(PRO);
    const answer = await change(STARTER);
    expect(answer.body.order).toBeNull();
    expect((answer.body.account as Json).subscription).toMatchObject({
      price: { id: PRO },
      next: { price: { id: STARTER }, plan: { key: 'starter' }, starts_at: '2027-01-09T15:00:00.000Z' },
      next_amount: { amount_minor: 3_700 },
    });
    expect(await seen()).toEqual(['active', 'pro', 'plan 6000']);
    expect((await atProvider()).lines).toEqual([{ itemId: STARTER, quantity: 1 }]);
    await change(PRO);
    expect((await account()).subscription).toMatchObject({ next: null, next_amount: { amount_minor: 8_700 } });
    expect((await atProvider()).lines).toEqual([{ itemId: PRO, quantity: 1 }]);
    await change(STARTER);
    await renews();
    expect(await seen()).toEqual(['active', 'starter', 'plan 2000']);
    expect((await account()).subscription).toMatchObject({ price: { id: STARTER }, next: null });
  });

  it('runs until the paid period ends, and can be undone until then', async () => {
    await bought(PRO);
    const answer = await cancel();
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ state: 'canceled', paid_until: '2027-01-09T15:00:00.000Z' });
    expect(answer.body.subscription).toMatchObject({
      renews_at: null,
      ends_at: '2027-01-09T15:00:00.000Z',
      next_amount: null,
    });
    expect((await atProvider()).cancels).toBe(true);
    expect((await cancel()).status).toBe(200);
    expect((await buy(PACK)).status).toBe(200);
    await change(PRO);
    expect((await account()).state).toBe('active');
    expect((await atProvider()).cancels).toBe(false);

    await cancel();
    const row = await subscription();
    shop.h.clock.set(row.period_end);
    await shop.driver.renew(row.provider_subscription_id ?? '');
    await shop.sweep();
    await shop.deliver();
    expect(await seen()).toEqual(['free', 'free', 'plan 300']);
    expect(await subscription()).toMatchObject({ status: 'ended', end_reason: 'canceled' });
    expect((await cancel()).status).toBe(409);
    expect((await change(PRO)).status).toBe(409);
    expect((await buy(PRO)).status).toBe(200);
  });

  it('never renews one the provider could not be told about', async () => {
    await bought(PRO);
    await shop.driver.failNext('unavailable');
    expect((await cancel()).status).toBe(200);
    expect((await atProvider()).cancels).toBe(false);
    await shop.sweep();
    expect((await atProvider()).cancels).toBe(true);

    await change(PRO);
    await shop.driver.failNext('unavailable');
    await cancel();
    // The provider renews before it is told: the charge is given up and nothing is owed.
    const row = await subscription();
    shop.h.clock.set(row.period_end);
    const charge = (await shop.driver.renew(row.provider_subscription_id ?? '')) ?? '';
    await shop.deliver();
    await shop.sweep();
    expect((await shop.provider.read({ kind: 'charge', id: charge })) as unknown as Json).toMatchObject({
      status: 'void',
    });
    expect(await seen()).toEqual(['free', 'free', 'plan 300']);
    expect((await atProvider()).status).toBe('ended');
  });

  it('ends at once when its payment is late', async () => {
    await bought(PRO);
    await shop.driver.cards('card');
    await renews();
    expect((await cancel()).body).toMatchObject({ state: 'free', subscription: null });
    expect((await atProvider()).status).toBe('ended');
  });

  it("refuses an operator's managed terms until the subscription has ended", async () => {
    await bought(PRO);
    const read = await shop.call('GET', `/v1/ops/billing/accounts/${ORG}`, 'operator');
    expect(read.status).toBe(200);
    await shop.driver.cards('card');
    await renews();
    shop.h.clock.advance(7 * DAY_MS);
    await shop.sweep();
    // On Free, but a late payment could still bring the tier back.
    expect((await account()).state).toBe('free');
    const { etagOf } = await import('@devresponse/voice-api-kit');
    const now = await shop.call('GET', `/v1/ops/billing/accounts/${ORG}`, 'operator');
    const answer = await shop.put(`/v1/ops/billing/accounts/${ORG}/managed`, 'operator', etagOf(now.body), {
      allowances: { voice_minutes: 0, text_segments: 0, transfers: 0, phone_numbers: 1, ai_credits: 100 },
    });
    expect(answer.status).toBe(409);
  });
});

describe("the provider's page for cards", () => {
  it('opens for whoever bought something, 20 times an hour', async () => {
    expect((await shop.call('POST', '/v1/billing/portal', 'owner')).status).toBe(409);
    await bought(STARTER);
    const answer = await shop.call('POST', '/v1/billing/portal', 'owner');
    expect(answer.status).toBe(200);
    expect(String(answer.body.url)).toMatch(/^https:\/\//);
    for (let count = 1; count < 20; count += 1) await shop.call('POST', '/v1/billing/portal', 'owner');
    expect((await shop.call('POST', '/v1/billing/portal', 'owner')).status).toBe(429);
    shop.h.clock.advance(HOUR_MS + 1);
    expect((await shop.call('POST', '/v1/billing/portal', 'owner')).status).toBe(200);
  });
});

describe("the provider's messages", () => {
  const post = (provider: string, headers: Record<string, string> = {}) =>
    shop.hook(
      new Request(`http://voice.test/hooks/billing/${provider}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: '{"messages":[]}',
      }),
    );

  it('are refused without the signature, and from a provider that is not set up', async () => {
    expect((await post('stripe')).status).toBe(401);
    expect((await post('stripe', { [FAKE_BILLING_SIGNATURE_HEADER]: `t=1,v1=${'0'.repeat(64)}` })).status).toBe(401);
    expect((await post('authorizenet')).status).toBe(404);
    expect((await post('somebody')).status).toBe(404);
  });

  it('are stored once, without anything about the person', async () => {
    const { id } = orderOf(await buy(PRO));
    await shop.driver.pay(await checkoutId(id));
    await shop.deliver({ times: 2 });
    const rows = await shop.asPlatform((db) =>
      db.selectFrom('billing.provider_messages').selectAll().orderBy('about_kind').execute(),
    );
    expect(rows.map((row) => row.about_kind)).toContain('checkout');
    expect(new Set(rows.map((row) => row.status))).toEqual(new Set(['done']));
    expect(new Set(rows.map((row) => `${row.message_id} ${row.about_id}`)).size).toBe(rows.length);
    expect(JSON.stringify(rows)).not.toContain('example.com');
  });

  it("change nothing here about another server's sale with the same keys", async () => {
    const customerId = await shop.provider.saveCustomer({
      customerId: null,
      orgId: 'org_elsewhere',
      name: 'Elsewhere',
      email: 'x@example.com',
    });
    const page = await shop.provider.checkout({
      orderId: 'order_elsewhere',
      orgId: 'org_elsewhere',
      customerId,
      lines: [
        {
          item: { id: PRO, name: 'Pro', interval: 'month', amount: { amountMinor: 8_700, currency: 'CAD' } },
          quantity: 1,
        },
      ],
      discount: null,
      tax: null,
      keepCard: false,
      returnUrl: UI,
      cancelUrl: UI,
      expiresAt: new Date(at(HOUR_MS)),
    });
    await shop.driver.pay(page.checkoutId);
    await shop.deliver();
    const rows = await shop.asPlatform((db) =>
      db.selectFrom('billing.provider_messages').select('status').distinct().execute(),
    );
    expect(rows).toEqual([{ status: 'ignored' }]);
  });
});

describe('a payment that does not fit', () => {
  it('waits for an operator, and changes nothing', async () => {
    const { id } = orderOf(await buy(PRO));
    const page = await checkoutId(id);
    // Somebody changed the order's amount, as a bug of ours might.
    await shop.read(ORG, (db) => db.updateTable('billing.orders').set({ amount_minor: 1 }).execute());
    await shop.driver.pay(page);
    await shop.deliver();
    expect(await order(id)).toMatchObject({ status: 'review', completed_at: null });
    expect(await seen()).toEqual(['free', 'free', 'plan 300']);
    expect(shop.logs.filter((line) => line.alert === 'billing')).toMatchObject([
      { level: 'error', order_id: id, reason: 'another_amount' },
    ]);
    await shop.run(paymentsStuckJob);
    expect(shop.logs.at(-1)).toMatchObject({ alert: 'billing', review: 1, messages: 0, terms: 0 });
  });

  it('waits too when the organization was put on managed terms meanwhile', async () => {
    const { id } = orderOf(await buy(PRO));
    await withPlatform(database.db, (tx) =>
      inModule(tx, 'billing', (db) =>
        db
          .updateTable('billing.accounts')
          .set({ state: 'managed', managed_allowances: '{"voice_minutes":0,"text_segments":0,"transfers":0}' })
          .where('org_id', '=', ORG)
          .execute(),
      ),
    );
    await shop.driver.pay(await checkoutId(id));
    await shop.deliver();
    expect((await order(id)).status).toBe('review');
    expect((await account()).state).toBe('managed');
  });
});

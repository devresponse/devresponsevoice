// Moving subscribers from one payment provider to another (docs/design/billing-design.md, section 6,
// "Switching provider").

import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { paymentsStuckJob } from '../src/jobs.ts';
import { useTaxRates } from '../src/payments/deps.ts';
import { plansDue } from '../src/payments/subscriptions.ts';
import { clearLimits, ensureOrg } from './helpers.ts';
import {
  type Answer,
  DAY_MS,
  fakeProvider,
  HOUR_MS,
  type Json,
  OPERATOR,
  ORG,
  OTHER,
  PACK,
  PRO,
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
  openShop('stripe');
});

/** A shop that sells through `from`, with the keys of the other provider set too. */
function openShop(from: 'stripe' | 'authorizenet'): void {
  const to = from === 'stripe' ? 'authorizenet' : 'stripe';
  shop = new Shop(
    database,
    (now) => fakeProvider({ id: from, now }),
    (now) => fakeProvider({ id: to, now }),
  );
  shop.staff();
}

const at = (iso: string): Date => new Date(iso);
const alerts = () => shop.logs.filter((line) => line.alert === 'billing').map((line) => line.reason ?? line.msg);
const post = (path: string, body?: unknown, token = 'owner'): Promise<Answer> => shop.call('POST', path, token, body);
const plan = async (): Promise<Json> =>
  (await shop.call('GET', '/v1/billing/account', 'owner')).body.subscription as Json;
const moves = () =>
  shop.read(ORG, (db) =>
    db.selectFrom('billing.orders').selectAll().where('kind', '=', 'move').orderBy('created_at').execute(),
  );
/** What is left of plans that moved: their provider, and whether it still has to be told. */
const left = async (): Promise<unknown[]> => {
  const rows = await shop.read(ORG, (db) =>
    db.selectFrom('billing.subscriptions').selectAll().where('end_reason', '=', 'moved').execute(),
  );
  return rows.map((row) => [row.provider, row.provider_subscription_id !== null, row.next_look_at !== null]);
};
const paidAt = async (): Promise<unknown[]> =>
  shop.read(ORG, async (db) => {
    const rows = await db
      .selectFrom('billing.invoices')
      .select(['provider', 'kind', 'status', 'amount_minor'])
      .orderBy('issued_at')
      .orderBy('created_at')
      .execute();
    return rows.map((row) => `${row.provider} ${row.kind} ${row.status} ${row.amount_minor}`);
  });

/** The operator switches new purchases to the other provider and says that we leave the first. */
async function leave(): Promise<void> {
  const from = shop.provider.id;
  shop.sellAt(shop.other?.provider);
  const answer = await post('/v1/ops/billing/provider/leave', { provider: from, reason: 'It closes.' }, 'operator');
  if (answer.status !== 200) throw new Error(`leaving answered ${answer.status}: ${answer.body.detail}`);
}

/** Opens the page for the card and enters it there. */
async function entersCard(): Promise<void> {
  const page = await post('/v1/billing/portal');
  if (page.status !== 200) throw new Error(`the portal answered ${page.status}: ${page.body.detail}`);
  const order = (await moves()).at(-1);
  await shop.other?.driver.pay(order?.checkout_id ?? '');
  await soon();
}

/** The news comes, or else is asked for: Authorize.net tells nobody that a card was entered. */
async function soon(): Promise<void> {
  await shop.deliver({ times: 2 });
  for (let look = 0; look < 2; look += 1) {
    shop.h.clock.advance(61_000);
    await shop.sweep();
    await shop.deliver();
  }
}

/** Time passes, with what the jobs do each hour or, over weeks, each quarter of a day. */
async function pass(ms: number): Promise<void> {
  const step = ms > 2 * DAY_MS ? 6 * HOUR_MS : HOUR_MS;
  for (let rest = ms; rest > 0; rest -= step) {
    shop.h.clock.advance(Math.min(step, rest));
    await shop.sweep();
    await shop.deliver();
  }
}

/** To just after the end of the paid period, and the jobs run once. */
async function due(): Promise<void> {
  const { period_end } = await shop.subscription();
  shop.h.clock.set(new Date(period_end.getTime() + 1_000));
  await shop.sweep();
  await shop.deliver();
}

describe('leaving a provider', () => {
  it('needs another one to sell first, and is shown with how many plans are there', async () => {
    await shop.bought(STARTER);
    const early = await post('/v1/ops/billing/provider/leave', { provider: 'stripe', reason: 'x' }, 'operator');
    expect([early.status, early.body.detail]).toEqual([
      409,
      'New purchases still go to this provider. Switch them to another one first.',
    ]);
    await leave();
    // Saying it again changes nothing.
    const again = await post('/v1/ops/billing/provider/leave', { provider: 'stripe', reason: 'Again.' }, 'operator');
    const [stripe, anet] = again.body.providers as Json[];
    expect(again.body.active).toBe('authorizenet');
    expect(stripe).toMatchObject({ id: 'stripe', plans: 1, leaving: { by: 'operator', reason: 'It closes.' } });
    expect(anet).toMatchObject({ id: 'authorizenet', plans: 0, leaving: null });

    expect((await plan()).new_card_by).toBe('2027-01-09T15:00:00.000Z');
    const stay = await post('/v1/ops/billing/provider/stay', { provider: 'stripe' }, 'operator');
    expect((stay.body.providers as Json[])[0]).toMatchObject({ plans: 1, leaving: null });
    expect((await plan()).new_card_by).toBeNull();
    // And we can leave it later after all.
    await leaveAgain();
  });

  async function leaveAgain(): Promise<void> {
    const answer = await post('/v1/ops/billing/provider/leave', { provider: 'stripe', reason: 'Now.' }, 'operator');
    expect((answer.body.providers as Json[])[0]).toMatchObject({ leaving: { reason: 'Now.' } });
  }

  it('is for operators who manage billing', async () => {
    shop.person('watcher', OPERATOR, ['voice.ops.read']);
    for (const token of ['owner', 'watcher']) {
      const answer = await post('/v1/ops/billing/provider/leave', { provider: 'stripe', reason: 'x' }, token);
      expect(answer.status).toBe(403);
    }
  });

  it('asks nobody before an operator says so, though new purchases go elsewhere', async () => {
    await shop.bought(STARTER);
    shop.sellAt(shop.other?.provider);
    await pass(28 * DAY_MS);
    expect((await plan()).new_card_by).toBeNull();
    expect(await shop.mails()).toEqual([]);
    const page = await post('/v1/billing/portal');
    expect([page.status, await moves()]).toEqual([200, []]);
    // The plan stays where it is, also when it changes.
    expect((await post('/v1/billing/change-plan', { price: PRO })).status).toBe(200);
    await shop.renews();
    expect(await paidAt()).toEqual(['stripe plan paid 3700', 'stripe upgrade paid 5000', 'stripe renewal paid 8700']);
  });
});

describe('asking for the card', () => {
  it(
    'goes out a week and two days before the renewal, once each',
    async () => {
      await shop.bought(STARTER);
      await leave();
      await pass(23 * DAY_MS);
      expect(await shop.mails()).toEqual([]);
      await pass(DAY_MS + HOUR_MS);
      expect(await shop.mails()).toEqual(['Please enter your card again before 2027-01-09']);
      // Who was asked isn't looked at again until the next time.
      const { db } = database;
      expect(await plansDue(db, shop.h.clock.now())).toEqual([]);
      await pass(6 * DAY_MS);
      expect(await shop.mails()).toHaveLength(2);
      const { text } = shop.h.mailer.sent[1] ?? { text: '' };
      expect(text).toContain('Your Starter plan renews on 2027-01-09.');
      expect(text).toContain('Nothing is charged before that day.');
      // The provider we leave still works, so it renews, and next month starts over.
      await shop.renews();
      expect(await paidAt()).toEqual(['stripe plan paid 3700', 'stripe renewal paid 3700']);
      await pass(25 * DAY_MS);
      expect(await shop.mails()).toHaveLength(3);
    },
    { timeout: 60_000 },
  );

  it(
    'skips a canceled plan, which only runs out',
    async () => {
      await shop.bought(STARTER);
      await leave();
      await post('/v1/billing/cancel');
      expect((await plan()).new_card_by).toBeNull();
      await pass(29 * DAY_MS);
      expect(await shop.mails()).toEqual([]);
      expect([(await post('/v1/billing/portal')).status, await moves()]).toEqual([200, []]);
    },
    { timeout: 60_000 },
  );
});

describe('from a provider that renews to one that only charges', () => {
  it('takes the card for nothing and charges it from the next renewal on', async () => {
    await shop.bought(STARTER);
    const before = await shop.subscription();
    await leave();
    const first = await post('/v1/billing/portal');
    expect(first.body).toMatchObject({ fields: { token: 'checkout/checkout_fake_2' } });
    const [order] = await moves();
    expect(order).toMatchObject({
      status: 'open',
      amount_minor: '0',
      item_id: STARTER,
      subscription_id: before.id,
      provider: 'authorizenet',
      requested_by: 'owner',
    });
    // The same page again, not another one.
    expect((await post('/v1/billing/portal')).body.fields).toEqual(first.body.fields);
    expect(await moves()).toHaveLength(1);

    await shop.other?.driver.pay(order?.checkout_id ?? '');
    await soon();
    const seen = (await shop.call('GET', `/v1/billing/orders/${order?.id}`, 'owner')).body;
    expect(seen).toMatchObject({ kind: 'move', item: STARTER, status: 'paid', amount: { amount_minor: 0 } });
    const after = await shop.subscription();
    expect(after).toMatchObject({
      id: before.id,
      provider: 'authorizenet',
      provider_subscription_id: null,
      status: 'active',
      period_end: before.period_end,
      next_look_at: before.period_end,
    });
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    expect((await plan()).new_card_by).toBeNull();
    // The old provider has ended it, and its news of that changed nothing.
    expect(await left()).toEqual([['stripe', true, false]]);
    const old = await shop.provider.read({ kind: 'subscription', id: before.provider_subscription_id ?? '' });
    expect(old).toMatchObject({ status: 'ended' });
    expect(await shop.mails()).toEqual([]);

    await due();
    expect(await paidAt()).toEqual(['stripe plan paid 3700', 'authorizenet renewal paid 3700']);
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    expect((await shop.subscription()).period_end).toEqual(at('2027-02-09T15:00:00Z'));
    expect(alerts()).toEqual([]);
  });

  it('charges upgrades, packs and what waits for the renewal at the new one', async () => {
    await shop.bought(PRO);
    await post('/v1/billing/change-plan', { price: STARTER });
    await leave();
    await entersCard();
    expect((await plan()).next).toMatchObject({ plan: { key: 'starter' } });
    await due();
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    shop.h.clock.advance(HOUR_MS);
    expect((await post('/v1/billing/change-plan', { price: PRO })).body.order).toMatchObject({ status: 'paid' });
    const pack = (await post('/v1/billing/checkout', { item: PACK })).body.order as Json;
    await shop.other?.driver.pay(await shop.checkoutId(pack.id));
    await shop.deliver();
    expect(await paidAt()).toEqual([
      'stripe plan paid 8700',
      'authorizenet renewal paid 3700',
      'authorizenet upgrade paid 5000',
      'authorizenet pack paid 2000',
    ]);
  });

  it('pays back what the old one was paid there', async () => {
    await shop.bought(STARTER);
    await leave();
    await entersCard();
    const [invoice] = (await shop.call('GET', '/v1/billing/invoices', 'owner')).body.items as Json[];
    const path = `/v1/ops/billing/invoices/${invoice?.id}/refund`;
    const refund = await post(path, { reason: 'Asked for it.', amount_minor: 1_000 }, 'operator');
    expect([refund.status, refund.body.detail]).toEqual([201, undefined]);
    await shop.deliver();
    const rows = await shop.read(ORG, (db) => db.selectFrom('billing.refunds').selectAll().execute());
    expect(rows.map((row) => [row.provider, row.status])).toEqual([['stripe', 'paid']]);
  });

  it('asks where the business is when we add the sales tax at the new one', async () => {
    useTaxRates(shop.services, new Map([['CA-ON', 13]]));
    await shop.bought(STARTER);
    await leave();
    expect(await shop.call('GET', '/v1/billing/account', 'owner')).toMatchObject({
      body: { tax_region_needed: true },
    });
    const without = await post('/v1/billing/portal');
    expect([without.status, String(without.body.detail).slice(0, 38)]).toEqual([
      422,
      'Say where the business is in `region`,',
    ]);
    expect((await post('/v1/billing/portal', { region: 'CA-XX' })).status).toBe(422);
    expect((await post('/v1/billing/portal', { region: 'CA-ON' })).status).toBe(200);
    // Said once, it is known.
    await entersCard();
    await due();
    const invoices = (await shop.call('GET', '/v1/billing/invoices', 'owner')).body.items as Json[];
    expect(invoices[0]).toMatchObject({ kind: 'renewal', tax: { amount_minor: 481 } });
  });

  it('follows a renewal the old one made a moment before, and charges the month once', async () => {
    await shop.bought(STARTER);
    await leave();
    await post('/v1/billing/portal');
    const [order] = await moves();
    const row = await shop.subscription();
    shop.h.clock.set(new Date(row.period_end.getTime() - 5 * 60_000));
    const page = await post('/v1/billing/portal');
    expect(page.status).toBe(200);
    const newest = (await moves()).at(-1);
    expect(newest?.id === order?.id).toBe(false);
    shop.h.clock.set(new Date(row.period_end.getTime() + 1_000));
    // Its news hasn't come yet when the card is entered.
    await shop.driver.renew(row.provider_subscription_id ?? '');
    await shop.driver.takeWebhooks();
    await shop.other?.driver.pay(newest?.checkout_id ?? '');
    await soon();
    expect(await paidAt()).toEqual(['stripe plan paid 3700', 'stripe renewal paid 3700']);
    expect(await shop.subscription()).toMatchObject({
      provider: 'authorizenet',
      period_end: at('2027-02-09T15:00:00Z'),
      next_look_at: at('2027-02-09T15:00:00Z'),
    });
    await due();
    expect(await paidAt()).toHaveLength(3);
    expect(alerts()).toEqual([]);
  });

  it('charges a late plan at once, and drops what the old one was owed', async () => {
    await shop.bought(STARTER);
    await leave();
    shop.driver.cards('card');
    await shop.renews();
    expect(await shop.seen()).toEqual(['past_due', 'starter', 'plan 2000']);
    expect(await plan()).toMatchObject({ new_card_by: '2027-01-09T15:00:00.000Z' });
    await entersCard();
    expect(await paidAt()).toEqual([
      'stripe plan paid 3700',
      'stripe renewal void 3700',
      'authorizenet renewal paid 3700',
    ]);
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    expect((await shop.subscription()).period_end).toEqual(at('2027-02-09T15:00:00Z'));
    expect(alerts()).toEqual([]);
  });

  it('changes nothing for a card entered after the plan ended', async () => {
    await shop.bought(STARTER);
    await leave();
    await post('/v1/billing/portal');
    const [order] = await moves();
    await post(`/v1/ops/billing/accounts/${ORG}/end-plan`, { reason: 'Asked for it.', refund: false }, 'operator');
    await shop.other?.driver.pay(order?.checkout_id ?? '');
    await soon();
    expect((await moves()).map((row) => [row.status, row.reason])).toEqual([['canceled', 'subscription_ended']]);
    expect(alerts()).toEqual([]);
  });

  it('carries a promo code over with the payments it has left', async () => {
    const half = { name: 'Half', kind: 'discount', percent_off: 50, payments: 3 };
    const { id } = (await post('/v1/ops/billing/promo-campaigns', half, 'operator')).body;
    await post(`/v1/ops/billing/promo-campaigns/${id}/codes`, { code: 'HALF24' }, 'operator');
    const order = (await post('/v1/billing/checkout', { item: STARTER, promo_code: 'HALF24' })).body.order as Json;
    await shop.driver.pay(await shop.checkoutId(order.id));
    await shop.deliver();
    await leave();
    await entersCard();
    for (let month = 0; month < 3; month += 1) await due();
    expect(await paidAt()).toEqual([
      'stripe plan paid 1850',
      'authorizenet renewal paid 1850',
      'authorizenet renewal paid 1850',
      'authorizenet renewal paid 3700',
    ]);
  });

  it('stops at once when we stay after all, though the page is still open', async () => {
    await shop.bought(STARTER);
    await leave();
    await post('/v1/billing/portal');
    await post('/v1/ops/billing/provider/stay', { provider: 'stripe' }, 'operator');
    await post('/v1/billing/portal');
    expect(await moves()).toHaveLength(1);
    // Who enters the card on it moves all the same: both providers have what they need.
    await shop.other?.driver.pay((await moves())[0]?.checkout_id ?? '');
    await soon();
    expect((await shop.subscription()).provider).toBe('authorizenet');
  });

  it('says so to an operator when the old one charged after the plan had moved', async () => {
    await shop.bought(STARTER);
    const id = (await shop.subscription()).provider_subscription_id ?? '';
    await leave();
    // It doesn't answer when the plan moves, and has renewed it by itself before it hears of that.
    for (let call = 0; call < 3; call += 1) shop.driver.failNext('unavailable');
    await entersCard();
    shop.h.clock.set(new Date((await shop.subscription()).period_end.getTime() + 1_000));
    const charge = await shop.driver.renew(id);
    await shop.driver.tryCharge(charge ?? '');
    await shop.deliver();
    expect(alerts()).toEqual(['paid_after_end']);
    const { body } = await shop.call('GET', '/v1/ops/billing/invoices', 'operator');
    expect((body.items as Json[])[0]).toMatchObject({ status: 'paid', amount: { amount_minor: 3_700 } });
  });
});

describe('from a provider that only charges to one that renews', () => {
  beforeEach(() => openShop('authorizenet'));

  it('goes on with our own renewals there too', async () => {
    await shop.bought(STARTER);
    await leave();
    const page = await post('/v1/billing/portal');
    expect(page.body.fields).toBeNull();
    await entersCard();
    expect(await shop.subscription()).toMatchObject({ provider: 'stripe', provider_subscription_id: null });
    expect(await left()).toEqual([]);
    await due();
    expect(await paidAt()).toEqual(['authorizenet plan paid 3700', 'stripe renewal paid 3700']);
    shop.other?.driver.cards('card');
    await due();
    // There the owner can also pay it by hand.
    expect((await plan()).late).toMatchObject({
      pay_url: 'https://pay.example.com/charge/ch_fake_6',
      next_try_at: '2027-02-10T15:00:01.000Z',
    });
    expect(alerts()).toEqual([]);
  });

  it('gives up the try the old one refused, and tries the new card', async () => {
    await shop.bought(STARTER);
    await leave();
    shop.driver.cards('card');
    await due();
    expect(await shop.seen()).toEqual(['past_due', 'starter', 'plan 2000']);
    shop.h.clock.advance(HOUR_MS);
    await entersCard();
    const tries = await shop.read(ORG, (db) =>
      db.selectFrom('billing.orders').selectAll().where('kind', '=', 'renewal').orderBy('created_at').execute(),
    );
    expect(tries.map((row) => [row.provider, row.status])).toEqual([
      ['authorizenet', 'canceled'],
      ['stripe', 'paid'],
    ]);
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
  });

  it('gives up a refused try also when the old one never answers again', async () => {
    await shop.bought(STARTER);
    await leave();
    shop.driver.cards('card');
    await due();
    for (let call = 0; call < 50; call += 1) shop.driver.failNext('unavailable');
    await entersCard();
    expect((await paidAt()).at(-1)).toBe('stripe renewal paid 3700');
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
  });
});

describe('when the provider we leave has stopped', () => {
  /** It answers nothing any more. */
  const stops = (): void => {
    for (let call = 0; call < 2_000; call += 1) shop.driver.failNext('unavailable');
  };

  it(
    'keeps the tier for the grace period, and brings it back with the card',
    async () => {
      await shop.bought(STARTER);
      await leave();
      stops();
      shop.h.clock.set(new Date((await shop.subscription()).period_end.getTime() + HOUR_MS));
      await shop.sweep();
      expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
      await pass(DAY_MS);
      expect((await shop.seen())[0]).toBe('past_due');
      expect(await shop.mails()).toEqual(["The payment for your Starter plan didn't go through"]);
      await pass(8 * DAY_MS);
      expect((await shop.seen()).slice(0, 2)).toEqual(['free', 'free']);

      await entersCard();
      await shop.sweep();
      await shop.deliver();
      expect((await shop.seen()).slice(0, 2)).toEqual(['active', 'starter']);
      expect(await paidAt()).toEqual(['stripe plan paid 3700', 'authorizenet renewal paid 3700']);
      // Its end there is still owed, and told to an operator after a day.
      expect(await left()).toEqual([['stripe', true, true]]);
      await pass(DAY_MS + 2 * HOUR_MS);
      await shop.run(paymentsStuckJob);
      expect(shop.logs.at(-1)).toMatchObject({ alert: 'billing', ends: 1 });
    },
    { timeout: 60_000 },
  );

  it('ends the plan there once it answers', async () => {
    await shop.bought(STARTER);
    const id = (await shop.subscription()).provider_subscription_id ?? '';
    await leave();
    for (let call = 0; call < 3; call += 1) shop.driver.failNext('unavailable');
    await entersCard();
    expect(await left()).toEqual([['stripe', true, true]]);
    await pass(2 * HOUR_MS);
    expect(await left()).toEqual([['stripe', true, false]]);
    expect(await shop.provider.read({ kind: 'subscription', id })).toMatchObject({ status: 'ended' });
  });

  it(
    'gives up telling it after a month, and asks an operator to end the plan there',
    async () => {
      await shop.bought(STARTER);
      await leave();
      stops();
      await entersCard();
      await pass(29 * DAY_MS);
      expect(await left()).toEqual([['stripe', true, true]]);
      await pass(3 * DAY_MS);
      expect(await left()).toEqual([['stripe', true, false]]);
      expect(alerts()).toEqual(['a plan that left its provider was never ended there: end it by hand']);
    },
    { timeout: 60_000 },
  );

  it('lets the owner buy a plan anew, or cancel, without it', async () => {
    await shop.bought(STARTER);
    await leave();
    stops();
    shop.h.clock.set(new Date((await shop.subscription()).period_end.getTime() + DAY_MS + HOUR_MS));
    await shop.sweep();
    expect((await shop.seen())[0]).toBe('past_due');
    expect((await post('/v1/billing/cancel')).status).toBe(200);
    expect((await shop.seen()).slice(0, 2)).toEqual(['free', 'free']);
    const order = (await post('/v1/billing/checkout', { item: PRO })).body.order as Json;
    await shop.other?.driver.pay(await shop.checkoutId(order.id));
    await shop.deliver();
    expect((await shop.seen()).slice(0, 2)).toEqual(['active', 'pro']);
  });
});

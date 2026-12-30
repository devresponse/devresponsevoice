// Automatic top-up (docs/design/billing-design.md, sections 4 and 8): charging the plan's card for a pack
// when few credits are left, up to the owner's amount a month, through the API and the jobs, with the
// contracts' fake provider behind them.

import { BILLING_TOP_UPS, VendorError } from '@devresponse/voice-contracts';
import { inModule, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { topUpsJob } from '../src/jobs.ts';
import { topUp, topUpsDue } from '../src/payments/top-ups.ts';
import { clearLimits, ensureOrg } from './helpers.ts';
import {
  type Answer,
  type CreateProvider,
  DAY_MS,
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

const LARGE_PACK = 'pack-2500-cad@1';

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

const cents = (amount: number) => ({ amount_minor: amount, currency: 'CAD' });
const detail = (answer: Answer) => [answer.status, answer.body.detail];
const put = (body: Json, token = 'owner'): Promise<Answer> => shop.call('PUT', '/v1/billing/auto-top-up', token, body);
const on = (more: Json = {}): Promise<Answer> =>
  put({ enabled: true, pack: PACK, below_credits: 200, month_max_minor: 6_000, ...more });
const account = async (): Promise<Json> => (await shop.call('GET', '/v1/billing/account', 'owner')).body;
const topUpNow = async (): Promise<Json> => (await account()).auto_top_up as Json;
const seen = () => shop.seen();
/** This many credits are left, all of them the plan's. */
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
const orders = () =>
  shop.read(ORG, async (db) => {
    const rows = await db
      .selectFrom('billing.orders')
      .select(['status', 'requested_by'])
      .where('kind', '=', 'top_up')
      .orderBy('created_at')
      .execute();
    return rows.map((row) => row.status);
  });
/** The minute's job, a minute later, and the provider's messages. */
const minute = async (ms = 60_000): Promise<void> => {
  shop.h.clock.advance(ms);
  await shop.run(topUpsJob);
  await shop.deliver();
};

const kitStatus = (status: 'active' | 'suspended') =>
  withPlatform(database.db, (tx) =>
    inModule(tx, 'core', (db) =>
      db.updateTable('core.orgs').set({ kit_status: status }).where('id', '=', ORG).execute(),
    ),
  );

describe('automatic top-up', () => {
  it('buys the pack when fewer credits are left than the owner said, once', async () => {
    await shop.bought(STARTER);
    expect((await account()).auto_top_up).toBe(null);
    const answer = await on();
    expect(answer.status).toBe(200);
    expect(answer.body.auto_top_up).toEqual({
      enabled: true,
      pack: PACK,
      pack_credits: 1_000,
      pack_amount: cents(2_000),
      below_credits: 200,
      month_max: cents(6_000),
      month_spent: cents(0),
      stopped: null,
    });
    await minute();
    expect(await orders()).toEqual([]);

    await leave(200);
    await minute();
    expect(await orders()).toEqual([]);
    await leave(199);
    await minute();
    expect(await seen()).toEqual(['active', 'starter', 'plan 199', 'pack 1000']);
    expect(await orders()).toEqual(['paid']);
    expect((await topUpNow()).month_spent).toEqual(cents(2_000));
    const [invoice] = (await shop.call('GET', '/v1/billing/invoices', 'owner')).body.items as Json[];
    expect(invoice).toMatchObject({ kind: 'top_up', status: 'paid', amount: cents(2_000) });
    await minute();
    await shop.sweep();
    expect(await orders()).toEqual(['paid']);
  });

  it('charges one at a time, however many jobs run', async () => {
    await shop.bought(STARTER);
    await on();
    await leave(0);
    const outcomes = await Promise.all([1, 2, 3].map(() => topUp(shop.deps, ORG)));
    expect(outcomes.filter((outcome) => outcome === 'charged')).toEqual(['charged']);
    expect(await seen()).toEqual(['active', 'starter', 'pack 1000']);
    expect(await orders()).toEqual(['paid']);
  });

  it("stops at the month's most, says so once, and goes on in the next month", async () => {
    await shop.bought(STARTER);
    await on({ month_max_minor: 5_000 });
    for (let time = 0; time < 4; time += 1) {
      await leave(10);
      await minute();
    }
    expect(await orders()).toEqual(['paid', 'paid']);
    expect(await topUpNow()).toMatchObject({ enabled: true, month_spent: cents(4_000) });
    expect(await shop.mails()).toEqual(["This month's automatic top-ups are used up"]);
    expect(shop.h.mailer.sent[0]?.text).toContain('$50.00 a month');

    // More allowed by the owner counts at once.
    await on({ month_max_minor: 6_000 });
    await minute();
    expect(await orders()).toEqual(['paid', 'paid', 'paid']);

    await shop.renews();
    expect((await topUpNow()).month_spent).toEqual(cents(0));
    await leave(10);
    await minute();
    expect(await orders()).toEqual(['paid', 'paid', 'paid', 'paid']);
  });

  it('keeps to what a new buyer may spend on packs', async () => {
    await shop.bought(STARTER);
    await on({ pack: LARGE_PACK, month_max_minor: 50_000 });
    for (let time = 0; time < 4; time += 1) {
      await leave(10);
      await minute();
    }
    // CA$45 twice, and a third would pass CA$100.
    expect(await orders()).toEqual(['paid', 'paid']);
    expect(await shop.mails()).toEqual(["This month's automatic top-ups are used up"]);
    expect(shop.h.mailer.sent[0]?.text).toContain('In the first 30 days');
  });

  it('gives up a refused charge, tries again hours later, and is off after the third', async () => {
    await shop.bought(STARTER);
    await on();
    await leave(10);
    await shop.driver.cards('card');
    await minute();
    expect(await orders()).toEqual(['canceled']);
    expect(await topUpNow()).toMatchObject({ enabled: true, month_spent: cents(0) });
    const [refused] = (await shop.call('GET', '/v1/billing/invoices', 'owner')).body.items as Json[];
    expect(refused).toMatchObject({ kind: 'top_up', status: 'void', pay_url: null });
    await minute();
    expect(await orders()).toEqual(['canceled']);

    await minute(BILLING_TOP_UPS.RETRY_MS);
    expect(await orders()).toEqual(['canceled', 'canceled']);
    expect(await shop.mails()).toEqual([]);
    await minute(BILLING_TOP_UPS.RETRY_MS);
    expect(await topUpNow()).toMatchObject({ enabled: false, stopped: 'card' });
    expect(await shop.mails()).toEqual(['Automatic top-up is off: your card was refused']);
    await minute(BILLING_TOP_UPS.RETRY_MS);
    expect((await orders()).length).toBe(3);
    expect(await seen()).toEqual(['active', 'starter', 'plan 10']);

    // On again, with a card that works.
    await shop.driver.cards('paid');
    expect((await on()).body.auto_top_up).toMatchObject({ enabled: true, stopped: null });
    await minute();
    expect(await seen()).toEqual(['active', 'starter', 'plan 10', 'pack 1000']);
  });

  it('counts only refusals in a row', async () => {
    await shop.bought(STARTER);
    await on();
    await leave(10);
    await shop.driver.cards('card');
    await minute();
    await minute(BILLING_TOP_UPS.RETRY_MS);
    await shop.driver.cards('paid');
    await minute(BILLING_TOP_UPS.RETRY_MS);
    expect(await orders()).toEqual(['canceled', 'canceled', 'paid']);
    await leave(10);
    await shop.driver.cards('card');
    await minute();
    expect(await topUpNow()).toMatchObject({ enabled: true, stopped: null });
  });

  it('never charges twice when the answer of the provider is lost', async () => {
    await shop.bought(STARTER);
    await on();
    await leave(10);
    // The charge went through and nobody told us.
    const charge = shop.provider.charge.bind(shop.provider);
    shop.provider.charge = async (request) => {
      await charge(request);
      throw new VendorError({ adapter: shop.provider.id, kind: 'unavailable', message: 'the connection was closed' });
    };
    shop.h.clock.advance(60_000);
    expect(await topUp(shop.deps, ORG)).toBe('waits');
    await shop.driver.takeWebhooks();
    expect(await topUp(shop.deps, ORG)).toBe('waits');
    expect(await topUpsDue(database.db, shop.h.clock.now())).toEqual([]);
    shop.provider.charge = charge;
    shop.h.clock.advance(60_000);
    await shop.sweep();
    expect(await orders()).toEqual(['paid']);
    expect(await seen()).toEqual(['active', 'starter', 'plan 10', 'pack 1000']);

    // Another time the provider never heard of it: 15 minutes later it is tried again.
    await leave(10);
    shop.provider.charge = async () => {
      throw new VendorError({ adapter: shop.provider.id, kind: 'unavailable', message: 'no answer' });
    };
    await minute();
    shop.provider.charge = charge;
    await minute();
    expect(await orders()).toEqual(['paid', 'open']);
    shop.h.clock.advance(16 * 60_000);
    await shop.sweep();
    await minute();
    expect(await orders()).toEqual(['paid', 'canceled', 'paid']);
  });

  it('rests while the plan is canceled, late or disputed, or the organization suspended', async () => {
    await shop.bought(STARTER);
    await on();
    await leave(10);
    await shop.call('POST', '/v1/billing/cancel', 'owner');
    await minute();
    expect(await topUp(shop.deps, ORG)).toBe('rests');
    await shop.call('POST', '/v1/billing/change-plan', 'owner', { price: STARTER });
    await kitStatus('suspended');
    expect(await topUp(shop.deps, ORG)).toBe('rests');
    await kitStatus('active');

    const [invoice] = (await shop.call('GET', '/v1/billing/invoices', 'owner')).body.items as Json[];
    const payment = await shop.read(ORG, (db) =>
      db
        .selectFrom('billing.invoices')
        .select('payment_id')
        .where('id', '=', String(invoice?.id))
        .executeTakeFirstOrThrow(),
    );
    const dispute = await shop.driver.dispute(String(payment.payment_id));
    await shop.deliver();
    await leave(10);
    await minute();
    expect(await topUp(shop.deps, ORG)).toBe('rests');
    expect(await orders()).toEqual([]);
    await shop.driver.decide(dispute, 'won');
    await shop.deliver();
    await minute();
    expect(await orders()).toEqual(['paid']);
  });

  it('ends with the plan it was switched on with', async () => {
    await shop.bought(STARTER);
    await on();
    const row = await shop.subscription();
    await shop.call('POST', '/v1/billing/cancel', 'owner');
    shop.h.clock.set(new Date(row.period_end.getTime() + DAY_MS));
    await shop.driver.renew(row.provider_subscription_id ?? '');
    await shop.deliver();
    await shop.sweep();
    expect(await seen()).toEqual(['free', 'free', 'plan 300']);
    expect(await topUpNow()).toMatchObject({ enabled: false, stopped: 'plan' });

    await shop.bought(PRO);
    await leave(10);
    await minute();
    expect(await topUpNow()).toMatchObject({ enabled: false, stopped: 'plan' });
    expect(await orders()).toEqual([]);
    expect((await on()).body.auto_top_up).toMatchObject({ enabled: true, stopped: null });
    await minute();
    expect(await orders()).toEqual(['paid']);
  });

  it('is off when the owner says so, and asks for what it needs', async () => {
    const plan = 'Automatic top-up charges the card of a paid plan. Choose a plan first.';
    expect(detail(await on())).toEqual([409, plan]);
    expect((await put({ enabled: false })).body.auto_top_up).toBe(null);
    await shop.bought(STARTER);
    expect(detail(await put({ enabled: true, pack: PACK }))).toEqual([
      422,
      'Pass pack, below_credits and month_max_minor to switch automatic top-up on.',
    ]);
    expect(detail(await on({ pack: PRO }))).toEqual([
      422,
      "This pack isn't on sale: pass the id of a pack of /v1/billing/plans.",
    ]);
    expect(detail(await on({ below_credits: 1_001 }))).toEqual([
      422,
      'below_credits can be 1000 at most: what the pack holds.',
    ]);
    expect(detail(await on({ month_max_minor: 1_999 }))).toEqual([422, 'month_max_minor must be enough for one pack.']);
    expect((await on({ below_credits: 9 })).status).toBe(422);
    expect((await on({ month_max_minor: 100_001 })).status).toBe(422);
    expect((await put({ enabled: false }, 'reader')).status).toBe(403);

    await on();
    expect((await put({ enabled: false })).body.auto_top_up).toMatchObject({ enabled: false, stopped: null });
    await leave(10);
    await minute(HOUR_MS);
    expect(await orders()).toEqual([]);
  });

  it('stops when its pack is not sold any more', async () => {
    await shop.bought(STARTER);
    await on();
    await leave(10);
    const packs = shop.h.limits.catalog.packs as Array<{ id: string; onSale: boolean }>;
    const pack = packs.find((one) => one.id === PACK);
    if (pack === undefined) throw new Error('the catalog has no such pack');
    pack.onSale = false;
    try {
      expect(await topUp(shop.deps, ORG)).toBe('stopped');
    } finally {
      pack.onSale = true;
    }
    expect(await topUpNow()).toMatchObject({ enabled: false, stopped: 'pack' });
    expect(await shop.mails()).toEqual(["Automatic top-up is off: your pack isn't sold any more"]);
    expect(await orders()).toEqual([]);
  });
});

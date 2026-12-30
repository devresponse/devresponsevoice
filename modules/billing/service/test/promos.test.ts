// Promo codes (docs/design/billing-design.md, section 4): money off a plan from the checkout to the last
// payment it is for, bonus credits, a longer trial and a tier at no charge, through the API and the jobs,
// with the contracts' fake provider behind them; and the operator's side of them.

import { BILLING_PROMOS } from '@devresponse/voice-contracts';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { EnrolmentService } from '../src/enrolments.ts';
import { promoAttemptsJob } from '../src/jobs.ts';
import { clearLimits, ensureOrg, suspendOrg } from './helpers.ts';
import {
  type Answer,
  type CreateProvider,
  DAY_MS,
  HOUR_MS,
  type Json,
  NOW,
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

const CAMPAIGNS = '/v1/ops/billing/promo-campaigns';
const UNUSABLE = [422, "This code can't be used."];
const OTHER_ITEM = [422, "This code doesn't go with what you chose."];
const USED = [409, 'This organization has used this code already.'];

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

const at = (ms: number): string => new Date(Date.parse(NOW) + ms).toISOString();
const cents = (amount: number) => ({ amount_minor: amount, currency: 'CAD' });
const detail = (answer: Answer) => [answer.status, answer.body.detail];
const items = (answer: Answer): Json[] => answer.body.items as Json[];
const ops = (method: string, path = '', body?: Json): Promise<Answer> =>
  shop.call(method, `${CAMPAIGNS}${path}`, 'operator', body);
const campaign = async (body: Json): Promise<Json> => {
  const answer = await ops('POST', '', { name: 'Launch', kind: 'discount', ...body });
  if (answer.status !== 201) throw new Error(`the campaign answered ${answer.status}: ${answer.body.detail}`);
  return answer.body;
};
/** A campaign with this one code. Answers its id. */
const code = async (name: string, body: Json, more: Json = {}): Promise<string> => {
  const { id } = await campaign(body);
  const answer = await ops('POST', `/${id}/codes`, { code: name, ...more });
  if (answer.status !== 201) throw new Error(`the code answered ${answer.status}: ${answer.body.detail}`);
  return String(id);
};
const usesOf = async (id: string): Promise<unknown> => items(await ops('GET')).find((one) => one.id === id)?.uses;
const check = (promo: string, item?: string, token = 'owner'): Promise<Answer> =>
  shop.call('POST', '/v1/billing/promo-codes/check', token, { code: promo, ...(item === undefined ? {} : { item }) });
const redeem = (promo: string, token = 'owner'): Promise<Answer> =>
  shop.call('POST', '/v1/billing/promo-codes/redeem', token, { code: promo });
const buy = (item: string, promo: string, token = 'owner'): Promise<Answer> =>
  shop.call('POST', '/v1/billing/checkout', token, { item, promo_code: promo });
const change = (price: string): Promise<Answer> => shop.call('POST', '/v1/billing/change-plan', 'owner', { price });
const account = async (token = 'owner'): Promise<Json> => (await shop.call('GET', '/v1/billing/account', token)).body;
const subscription = async (): Promise<Json> => (await account()).subscription as Json;
/** Buys with the code and pays, and the provider's messages arrive. */
const bought = async (item: string, promo: string): Promise<Json> => {
  const answer = await buy(item, promo);
  if (answer.status !== 200) throw new Error(`the checkout answered ${answer.status}: ${answer.body.detail}`);
  const order = answer.body.order as Json;
  await shop.driver.pay(await shop.checkoutId(order.id));
  await shop.deliver();
  return order;
};
/** What each plan invoice came to before tax, oldest first. */
const paid = async (): Promise<unknown[]> =>
  items(await shop.call('GET', '/v1/billing/invoices', 'owner'))
    .map((one) => (one.amount as Json).amount_minor)
    .reverse();

describe('a discount', () => {
  it('comes off the first payment and the ones it is for, and is over then', async () => {
    const id = await code('LAUNCH50', { percent_off: 50, payments: 3 });
    const offer = await check('launch-50', STARTER);
    expect(offer.body).toMatchObject({
      kind: 'discount',
      name: 'Launch',
      percent_off: 50,
      amount_off: null,
      payments: 3,
      ends_at: null,
      first_payment: cents(1_850),
    });
    expect(await usesOf(id)).toEqual({ used: 0, held: 0 });

    const order = await bought(STARTER, 'Launch 50');
    expect(order.amount).toEqual(cents(1_850));
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    expect(await usesOf(id)).toEqual({ used: 1, held: 0 });
    expect(await subscription()).toMatchObject({
      next_amount: cents(1_850),
      discount: { name: 'Launch', percent_off: 50, amount_off: null, payments_left: 2 },
    });

    await shop.renews();
    expect((await subscription()).discount).toMatchObject({ payments_left: 1 });
    await shop.renews();
    expect(await subscription()).toMatchObject({ next_amount: cents(3_700), discount: null });
    await shop.renews();
    await shop.renews();
    expect(await paid()).toEqual([1_850, 1_850, 1_850, 3_700, 3_700]);
    expect(shop.logs.filter((line) => String(line.msg ?? line.message).includes('another amount'))).toEqual([]);
  });

  it('for every payment stays on', async () => {
    await code('PARTNER', { amount_off: cents(700), plans: ['pro'] });
    expect((await check('PARTNER', PRO_YEAR)).body.first_payment).toEqual(cents(86_300));
    await bought(PRO, 'PARTNER');
    for (let month = 0; month < 3; month += 1) await shop.renews();
    expect(await paid()).toEqual([8_000, 8_000, 8_000, 8_000]);
    expect(await subscription()).toMatchObject({
      next_amount: cents(8_000),
      discount: { percent_off: null, amount_off: cents(700), payments_left: null },
    });
  });

  it('goes only with the plans and periods it is for', async () => {
    await code('PROONLY', { percent_off: 20, plans: ['pro'], periods: ['year'] });
    await code('THREEMONTHS', { percent_off: 20, payments: 3 });
    expect(detail(await buy(STARTER_YEAR, 'PROONLY'))).toEqual(OTHER_ITEM);
    expect(detail(await buy(PRO, 'PROONLY'))).toEqual(OTHER_ITEM);
    expect(detail(await check('PROONLY', PACK))).toEqual(OTHER_ITEM);
    expect(detail(await buy(PACK, 'THREEMONTHS'))).toEqual(OTHER_ITEM);
    // Counted in monthly payments, so not for a year.
    expect(detail(await buy(STARTER_YEAR, 'THREEMONTHS'))).toEqual(OTHER_ITEM);
    expect(detail(await redeem('PROONLY'))).toEqual([
      422,
      'This code takes money off a plan. Enter it when you choose one.',
    ]);
    const order = await bought(PRO_YEAR, 'PROONLY');
    expect(order.amount).toEqual(cents(69_600));
  });

  it('ends when a tier starts that it is not for, and waits while that can be undone', async () => {
    await code('STARTERS', { percent_off: 50, plans: ['starter'] });
    await bought(STARTER, 'STARTERS');
    // The other period, from the next payment on: the discount goes with it too.
    await change(STARTER_YEAR);
    expect((await subscription()).next_amount).toEqual(cents(18_500));
    await change(STARTER);
    expect((await subscription()).next_amount).toEqual(cents(1_850));

    // An upgrade pays the full difference in price.
    shop.h.clock.advance(HOUR_MS);
    const answer = await change(PRO);
    expect((answer.body.order as Json).amount).toEqual(cents(5_000));
    await shop.deliver();
    expect(await subscription()).toMatchObject({ next_amount: cents(8_700), discount: null });
    await shop.renews();
    expect(await paid()).toEqual([1_850, 5_000, 8_700]);
  });

  it('comes back when a move to a lower tier is undone, and is over once that has started', async () => {
    await code('PROHALF', { percent_off: 50, plans: ['pro'] });
    await bought(PRO, 'PROHALF');
    await change(STARTER);
    expect(await subscription()).toMatchObject({ next_amount: cents(3_700), discount: { percent_off: 50 } });
    await change(PRO);
    expect(await subscription()).toMatchObject({ next_amount: cents(4_350), discount: { percent_off: 50 } });
    await change(STARTER);
    await shop.renews();
    expect(await subscription()).toMatchObject({ next_amount: cents(3_700), discount: null });
    expect(await paid()).toEqual([4_350, 3_700]);
  });

  it('can take a whole month off', async () => {
    await code('FIRSTFREE', { percent_off: 100, payments: 1 });
    expect((await check('FIRSTFREE', STARTER)).body.first_payment).toEqual(cents(0));
    await bought(STARTER, 'FIRSTFREE');
    expect(await shop.seen()).toEqual(['active', 'starter', 'plan 2000']);
    await shop.renews();
    expect((await paid()).filter((amount) => amount !== 0)).toEqual([3_700]);
  });
});

describe('the uses of a code', () => {
  it("sells the last one once, and holds it while the buyer's page is open", async () => {
    const id = await code('LASTONE', { percent_off: 50, max_uses: 1 });
    const answers = await Promise.all([buy(STARTER, 'LASTONE'), buy(STARTER, 'LASTONE', 'other')]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 422]);
    expect(await usesOf(id)).toEqual({ used: 0, held: 1 });
    const [winner, loser] = answers[0]?.status === 200 ? ['owner', 'other'] : ['other', 'owner'];
    expect(detail(await buy(STARTER, 'LASTONE', loser))).toEqual(UNUSABLE);

    // The same again answers the same page, and another tier takes the hold over.
    const first = answers.find((answer) => answer.status === 200)?.body.url;
    expect((await buy(STARTER, 'LASTONE', winner)).body.url).toBe(first);
    expect((await buy(PRO, 'LASTONE', winner)).status).toBe(200);
    expect(await usesOf(id)).toEqual({ used: 0, held: 1 });

    // Buying something else instead lets go of it.
    await shop.call('POST', '/v1/billing/checkout', winner ?? '', { item: STARTER });
    expect(await usesOf(id)).toEqual({ used: 0, held: 0 });
    expect((await buy(STARTER, 'LASTONE', loser)).status).toBe(200);
  });

  it('comes back when the page runs out', async () => {
    const id = await code('LASTONE', { percent_off: 50, max_uses: 1 });
    await buy(STARTER, 'LASTONE');
    shop.h.clock.advance(DAY_MS);
    expect(await usesOf(id)).toEqual({ used: 0, held: 0 });
    expect((await buy(STARTER, 'LASTONE', 'other')).status).toBe(200);
  });

  it('comes back at once when the purchase is refused, or goes back to the page it was held for', async () => {
    const id = await code('LASTONE', { percent_off: 50, max_uses: 1 });
    await suspendOrg(database, ORG);
    expect((await buy(STARTER, 'LASTONE')).status).toBe(403);
    expect(await usesOf(id)).toEqual({ used: 0, held: 0 });
    await suspendOrg(database, ORG, false);

    const order = (await buy(STARTER, 'LASTONE')).body.order as Json;
    await suspendOrg(database, ORG);
    expect((await buy(PRO, 'LASTONE')).status).toBe(403);
    // The first page can still be paid, so its use stays taken for as long.
    shop.h.clock.advance(HOUR_MS / 2);
    expect(await usesOf(id)).toEqual({ used: 0, held: 1 });
    expect(items(await ops('GET', `/${id}/redemptions`))).toMatchObject([{ status: 'held', order_id: order.id }]);
    expect(detail(await buy(STARTER, 'LASTONE', 'other'))).toEqual(UNUSABLE);
  });

  it('is counted for each organization, each code and each campaign', async () => {
    const id = await code('SHARED', { kind: 'credits', credits: 100, days: 30, max_uses: 2 }, { max_uses: 1 });
    shop.h.clock.advance(1_000);
    await ops('POST', `/${id}/codes`, { code: 'FORTHEM', org_id: OTHER });
    expect(detail(await redeem('FORTHEM'))).toEqual(UNUSABLE);
    expect((await redeem('SHARED')).status).toBe(200);
    expect(detail(await redeem('SHARED'))).toEqual(USED);
    expect(detail(await redeem('SHARED', 'other'))).toEqual(UNUSABLE);
    shop.h.clock.advance(1_000);
    expect((await redeem('FORTHEM', 'other')).status).toBe(200);
    expect(detail(await redeem('FORTHEM', 'other'))).toEqual(USED);

    const uses = items(await ops('GET', `/${id}/redemptions`));
    expect(uses.map(({ org_id, code: used, status }) => [org_id, used, status])).toEqual([
      [OTHER, 'FORTHEM', 'used'],
      [ORG, 'SHARED', 'used'],
    ]);
    const codes = items(await ops('GET', `/${id}/codes`));
    expect(codes.map(({ code: name, uses: count }) => [name, count])).toEqual([
      ['FORTHEM', { used: 1, held: 0 }],
      ['SHARED', { used: 1, held: 0 }],
    ]);
  });

  it('answers the same for a code that is wrong, not yet or no longer running, stopped or switched off', async () => {
    await code('NOTYET', { percent_off: 50, starts_at: at(DAY_MS) });
    await code('SHORT1', { percent_off: 50, ends_at: at(HOUR_MS) });
    const stopped = await code('STOPPED', { percent_off: 50 });
    const off = await code('OFF123', { percent_off: 50 });
    await ops('PATCH', `/${stopped}`, { stopped: true });
    const [one] = items(await ops('GET', `/${off}/codes`));
    expect((await ops('DELETE', `/${off}/codes/${one?.id}`)).status).toBe(204);
    expect((await check('SHORT1')).body.ends_at).toBe(at(HOUR_MS));
    shop.h.clock.advance(HOUR_MS);
    for (const wrong of ['NOTYET', 'SHORT1', 'STOPPED', 'OFF123', 'NOSUCHCODE', '?', 'SHORT\u00001']) {
      expect([wrong, ...detail(await check(wrong))]).toEqual([wrong, ...UNUSABLE]);
    }
    await ops('PATCH', `/${stopped}`, { stopped: false });
    expect((await check('STOPPED')).status).toBe(200);
  });

  it('is only for new subscribers when the campaign says so', async () => {
    await code('WELCOME', { percent_off: 50, new_subscribers_only: true });
    await shop.bought(STARTER);
    expect(detail(await check('WELCOME'))).toEqual([409, 'This code is for organizations that never had a paid plan.']);
    expect((await check('WELCOME', undefined, 'other')).status).toBe(200);
  });

  it('can be tried ten times an hour for an organization, and twenty by one person', async () => {
    await code('LAUNCH50', { percent_off: 50 });
    const tries = await Promise.all(Array.from({ length: 12 }, () => check('GUESS123')));
    expect(tries.filter((answer) => answer.status === 422).length).toBe(BILLING_PROMOS.ATTEMPTS_PER_HOUR);
    expect(tries.filter((answer) => answer.status === 429).length).toBe(2);
    expect((await buy(STARTER, 'LAUNCH50')).status).toBe(429);
    expect((await redeem('LAUNCH50')).status).toBe(429);
    // The purchase itself goes on without a code.
    expect((await shop.call('POST', '/v1/billing/checkout', 'owner', { item: STARTER })).status).toBe(200);

    // The same person, in two more organizations of theirs.
    shop.person('owner', OTHER);
    for (let one = 0; one < 10; one += 1) expect((await check('GUESS123')).status).toBe(422);
    shop.person('owner', OPERATOR);
    expect((await check('GUESS123')).status).toBe(429);

    shop.h.clock.advance(HOUR_MS + 1);
    expect((await check('LAUNCH50')).status).toBe(200);
    const kept = () =>
      shop.asPlatform((db) => db.selectFrom('billing.promo_attempts').select('id').execute()).then((all) => all.length);
    expect(await kept()).toBe(21);
    // Credits a process that died was holding go with them.
    const hold = { org_id: ORG, hold_key: 'call:gone', milli: 1_000 };
    await shop.read(ORG, (db) =>
      db
        .insertInto('billing.credit_holds')
        .values([
          { ...hold, expires_at: shop.h.clock.now() },
          { ...hold, hold_key: 'call:on', expires_at: new Date(shop.h.clock.now().getTime() + 2 * DAY_MS) },
        ])
        .execute(),
    );
    shop.h.clock.advance(DAY_MS + 1);
    await shop.run(promoAttemptsJob);
    expect(await kept()).toBe(0);
    expect(await shop.read(ORG, (db) => db.selectFrom('billing.credit_holds').select('hold_key').execute())).toEqual([
      { hold_key: 'call:on' },
    ]);
  });
});

describe('a code that stands by itself', () => {
  it('gives bonus credits that end after its days', async () => {
    await code('BONUS500', { kind: 'credits', credits: 500, days: 60 });
    expect((await check('BONUS500')).body).toMatchObject({ kind: 'credits', credits: 500, days: 60 });
    expect(detail(await buy(STARTER, 'BONUS500'))).toEqual([
      422,
      'This code takes nothing off a purchase. Use it by itself.',
    ]);
    const answer = await redeem('BONUS500');
    expect(answer.status).toBe(200);
    expect(answer.body.given).toMatchObject({ kind: 'credits', credits: 500, days: 60 });
    expect(await shop.seen()).toEqual(['free', 'free', 'plan 300', 'promo 500']);
    shop.h.clock.advance(60 * DAY_MS + 1);
    await shop.sweep();
    expect(await shop.seen()).toEqual(['free', 'free', 'plan 300']);
  });

  it("makes the business's own trial longer", async () => {
    await code('LONGTRIAL', { kind: 'trial', days: 30 }, {});
    const answer = await redeem('LONGTRIAL');
    expect(answer.body.account).toMatchObject({ state: 'trial', trial_ends_at: at(30 * DAY_MS) });
    expect(await shop.seen()).toEqual(['trial', 'pro', 'trial 500', 'plan 300']);

    // It had its trial, so another code gives nothing and keeps its use.
    const again = await code('LONGTRIAL2', { kind: 'trial', days: 30 });
    expect((await redeem('LONGTRIAL2')).status).toBe(409);
    expect(await usesOf(again)).toEqual({ used: 0, held: 0 });
  });

  it('gives a tier at no charge, says when it ends, and ends by itself', async () => {
    const id = await code('PROGIFT', { kind: 'plan', plan: 'pro', months: 2 });
    const answer = await redeem('PROGIFT');
    expect(answer.status).toBe(200);
    const until = '2027-02-09T15:00:00.000Z';
    expect(answer.body.account).toMatchObject({
      state: 'canceled',
      free_until: until,
      paid_until: until,
      subscription: null,
    });
    expect(await shop.seen()).toEqual(['canceled', 'pro', 'plan 6000']);
    expect(await usesOf(id)).toEqual({ used: 1, held: 0 });

    // The second month's credits come as in a paid one.
    shop.h.clock.set('2027-01-09T15:00:01.000Z');
    await shop.sweep();
    expect(await shop.seen()).toEqual(['canceled', 'pro', 'plan 6000']);
    expect(await shop.mails()).toEqual([]);

    shop.h.clock.set('2027-02-06T16:00:00.000Z');
    await shop.sweep();
    await shop.sweep();
    expect(await shop.mails()).toEqual(['Your free Pro plan ends in three days']);
    shop.h.clock.set('2027-02-08T16:00:00.000Z');
    await shop.sweep();
    expect(await shop.mails()).toEqual(['Your free Pro plan ends in three days', 'Last day of your free Pro plan']);
    shop.h.clock.set('2027-02-09T15:00:01.000Z');
    await shop.sweep();
    expect(await shop.seen()).toEqual(['free', 'free', 'plan 300']);
    expect((await account()).free_until).toBe(null);
  });

  it('lets somebody with a tier at no charge subscribe, and gives a paying one nothing', async () => {
    await code('PROGIFT', { kind: 'plan', plan: 'pro', months: 2, uses_per_org: 2 });
    await redeem('PROGIFT');
    // One at a time.
    const refusal = 'This organization has a plan already, so this code has nothing to give now.';
    expect(detail(await redeem('PROGIFT'))).toEqual([409, refusal]);
    shop.h.clock.advance(10 * DAY_MS);
    await shop.bought(PRO);
    expect(await account()).toMatchObject({ state: 'active', free_until: null });
    expect(await shop.seen()).toEqual(['active', 'pro', 'plan 6000']);
    expect(detail(await redeem('PROGIFT'))).toEqual([409, refusal]);
  });

  it('waits with its use until the claim on a business page is final', async () => {
    const id = await code('BONUS500', { kind: 'credits', credits: 500, days: 60 });
    await new EnrolmentService({ db: database.db, limits: shop.h.limits }).enrol(ORG, {
      productOrgId: 'org_directory',
      business: 'biz_new',
      version: 1,
      claimFinalAt: new Date(Date.parse(NOW) + 3 * DAY_MS),
    });
    expect(detail(await redeem('BONUS500'))).toEqual([409, "Codes can be used when this business's claim is final."]);
    expect(await usesOf(id)).toEqual({ used: 0, held: 0 });
    shop.h.clock.advance(3 * DAY_MS + 1);
    expect((await redeem('BONUS500')).status).toBe(200);
  });
});

describe("the operator's side", () => {
  it('refuses a campaign that makes no sense', async () => {
    const wrong: Array<[Json, string]> = [
      [{ kind: 'discount' }, 'A discount has either percent_off or amount_off.'],
      [
        { kind: 'discount', percent_off: 10, amount_off: cents(100) },
        'A discount has either percent_off or amount_off.',
      ],
      [
        { kind: 'discount', percent_off: 100 },
        'All of the price can only be off for a number of payments. For a free plan, use the kind plan.',
      ],
      [{ kind: 'discount', amount_off: cents(3_650) }, `This discount leaves too little of ${STARTER} to pay.`],
      [
        { kind: 'discount', percent_off: 10, payments: 3, periods: ['year'] },
        'This discount goes with no price on sale. One for a number of payments goes with monthly prices only.',
      ],
      [{ kind: 'discount', percent_off: 10, plans: ['free'] }, 'free is no plan that is on sale.'],
      [{ kind: 'discount', percent_off: 10, days: 3 }, 'A code of the kind discount has no days.'],
      [{ kind: 'credits', credits: 100 }, 'A code of the kind credits needs days.'],
      [{ kind: 'trial', days: 14 }, 'A trial has 14 days without a code: give it more, and 60 at most.'],
      [{ kind: 'trial', days: 61 }, 'A trial has 14 days without a code: give it more, and 60 at most.'],
      [{ kind: 'plan', plan: 'enterprise', months: 3 }, 'enterprise is no plan that is on sale.'],
      [{ kind: 'plan', plan: 'pro', months: 3, percent_off: 5 }, 'A code of the kind plan has no percent_off.'],
      [
        { kind: 'credits', credits: 100, days: 30, ends_at: at(-DAY_MS) },
        'ends_at must be after starts_at, and not over yet.',
      ],
      // Past what one operator gives alone, in small steps.
      [
        { kind: 'credits', credits: 1_000, days: 30, uses_per_org: 6 },
        'A campaign gives one organization at most 5000 credits, all its uses together.',
      ],
    ];
    for (const [body, message] of wrong) {
      expect(detail(await ops('POST', '', { name: 'Wrong', ...body }))).toEqual([422, message]);
    }
    expect((await ops('POST', '', { name: 'Big', kind: 'credits', credits: 5_001, days: 30 })).status).toBe(422);
    expect(items(await ops('GET'))).toEqual([]);
  });

  it('makes codes nobody can guess, lists them in pages, and never makes one twice', async () => {
    const { id } = await campaign({ percent_off: 25, max_uses: 10 });
    expect((await ops('GET')).body.items).toMatchObject([
      { id, kind: 'discount', percent_off: 25, max_uses: 10, uses_per_org: 1, codes: 0, uses: { used: 0, held: 0 } },
    ]);
    const made = items(await ops('POST', `/${id}/codes`, { count: 5, max_uses: 1 })).map((one) => String(one.code));
    expect(new Set(made).size).toBe(5);
    for (const one of made) expect(one).toMatch(/^[A-HJKMNP-Z2-9]{12}$/);
    const first = await ops('GET', `/${id}/codes?limit=3`);
    const second = await ops('GET', `/${id}/codes?limit=3&cursor=${first.body.next_cursor}`);
    expect(second.body.next_cursor).toBe(null);
    expect([...items(first), ...items(second)].map((one) => one.code).sort()).toEqual([...made].sort());

    expect(items(await ops('POST', `/${id}/codes`, { code: ' spring-26 ' }))).toMatchObject([{ code: 'SPRING26' }]);
    expect(detail(await ops('POST', `/${id}/codes`, { code: 'SPRING26' }))).toEqual([
      409,
      'This code exists already. Choose another.',
    ]);
    expect((await ops('POST', `/${id}/codes`, { code: 'NO!' })).status).toBe(422);
    expect((await ops('POST', `/${id}/codes`, { code: 'SPRING27', count: 2 })).status).toBe(422);
    expect((await ops('POST', `/${id}/codes`, { org_id: 'org_nobody' })).status).toBe(404);
    expect((await ops('POST', '/campaign_nobody/codes', {})).status).toBe(404);
    expect((await ops('GET', '/campaign_nobody/codes')).status).toBe(404);
    expect((await ops('DELETE', `/${id}/codes/code_nobody`)).status).toBe(404);
  });

  it('changes how long a campaign runs, and nothing for who has its discount', async () => {
    const id = await code('LAUNCH50', { percent_off: 50, max_uses: 5 });
    await bought(STARTER, 'LAUNCH50');
    const after = await ops('PATCH', `/${id}`, { ends_at: at(DAY_MS), max_uses: null, stopped: true });
    expect(after.body).toMatchObject({ ends_at: at(DAY_MS), max_uses: null, stopped_at: NOW, codes: 1 });
    expect((await ops('PATCH', `/${id}`, { ends_at: at(-DAY_MS) })).status).toBe(422);
    expect((await ops('PATCH', `/${id}`, { ends_at: null })).body).toMatchObject({ ends_at: null, stopped_at: NOW });
    expect((await ops('PATCH', '/campaign_nobody', { stopped: true })).status).toBe(404);
    await shop.renews();
    expect(await paid()).toEqual([1_850, 1_850]);
  });

  it('is not for customers, nor for an operator who may only read', async () => {
    shop.person('watcher', OPERATOR, ['voice.ops.read']);
    expect((await shop.call('GET', CAMPAIGNS, 'watcher')).status).toBe(200);
    const body = { name: 'Mine', kind: 'discount', percent_off: 99 };
    expect((await shop.call('POST', CAMPAIGNS, 'watcher', body)).status).toBe(403);
    expect((await shop.call('POST', CAMPAIGNS, 'owner', body)).status).toBe(403);
    expect((await shop.call('GET', CAMPAIGNS, 'owner')).status).toBe(403);
    expect((await check('LAUNCH50', undefined, 'reader')).status).toBe(403);
    expect((await redeem('LAUNCH50', 'reader')).status).toBe(403);
  });
});

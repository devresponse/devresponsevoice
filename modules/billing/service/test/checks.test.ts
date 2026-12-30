// The nightly check (docs/design/billing-design.md, section 9): each of its five comparisons finds a
// mismatch planted in the tables or at the provider, an operator is paged, and automatic top-ups wait.

import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { type RawBuilder, sql } from 'kysely';
import { nightlyCheckJob, sendPlansJob, topUpsJob } from '../src/jobs.ts';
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
  await sql`truncate calls.calls, sms.messages, chat.messages cascade`.execute(database.owner);
  openShop();
});

function openShop(create?: CreateProvider): void {
  shop = new Shop(database, create);
  shop.staff();
}

/** Writes rows of other modules, without the ones they refer to. */
const plant = (work: (query: (text: RawBuilder<unknown>) => Promise<unknown>) => Promise<unknown>) =>
  database.owner.transaction().execute(async (db) => {
    await sql`set local session_replication_role = replica`.execute(db);
    await work((text) => text.execute(db));
  });

/** The night after what just happened: two hours on, so all of it has settled. */
const night = async (ms = 2 * HOUR_MS): Promise<Json> => {
  shop.h.clock.advance(ms);
  await shop.run(nightlyCheckJob);
  return view();
};
const view = async (): Promise<Json> => (await shop.call('GET', '/v1/ops/billing/checks', 'operator')).body;
/** What is open, as `check kind subject`. */
const open = async (): Promise<string[]> => named(await view());
const named = (checks: Json): string[] =>
  (checks.findings as Json[]).map(({ check, kind, subject }) => `${check} ${kind} ${subject}`).sort();
const first = async (): Promise<Json> => ((await view()).findings as Json[])[0] ?? {};
const accept = async (note = 'Explained.') =>
  shop.call('POST', `/v1/ops/billing/findings/${(await first()).id}/accept`, 'operator', { note });
const pages = () => shop.logs.filter((line) => line.alert === 'billing');

const reply = (id: string) =>
  withOrg(database.db, ORG, (tx) =>
    shop.h.limits.countUse(tx, {
      kind: 'ai_chat_reply',
      source: { module: 'chat', id },
      quantity: 1,
      vendor: 'fake',
      paidBy: 'deployment',
    }),
  );
const call = (callId: string, billedSeconds: number) =>
  withOrg(database.db, ORG, (tx) =>
    shop.h.limits.countCall(tx, {
      callId,
      direction: 'inbound',
      vendor: 'fake',
      paidBy: 'deployment',
      answered: true,
      rejected: false,
      billedSeconds,
      transfersConnected: 0,
    }),
  );

/** The fullest lot of ORG says it holds another number of credits than its entries: one less. */
const spoilBalance = (by = -1_000) =>
  shop.read(ORG, (db) =>
    db
      .updateTable('billing.credit_lots')
      .set({ remaining: sql<string>`remaining + ${by}` })
      .where('id', '=', sql<string>`(select id from billing.credit_lots order by remaining desc, id limit 1)`)
      .execute(),
  );

describe('the nightly check', () => {
  it('finds nothing after an ordinary day, and pages nobody', async () => {
    await shop.bought(STARTER);
    await shop.bought(PACK);
    await reply('reply_1');
    const checks = await night();
    expect(checks).toMatchObject({
      top_ups_paused: false,
      open: 0,
      findings: [],
      last: {
        requested_by: null,
        checks: ['balances', 'usage', 'payments', 'catalog', 'plan_roles'].map((name) => ({
          name,
          found: 0,
          unfinished: null,
        })),
      },
    });
    expect(pages()).toEqual([]);
  });

  it('finds a balance that is not the sum of its entries, and pages an operator until it is right', async () => {
    await shop.call('GET', '/v1/billing/account', 'owner');
    await spoilBalance();
    const checks = await night();
    expect(checks).toMatchObject({ open: 1, top_ups_paused: true });
    const finding = await first();
    expect(finding).toMatchObject({
      check: 'balances',
      kind: 'lot_differs',
      org_id: ORG,
      detail: { says_milli: 299_000, rows_milli: 300_000 },
    });
    expect(pages()).toMatchObject([{ level: 'error', open: { balances: 1 }, top_ups_paused: true }]);
    await night(DAY_MS);
    expect((await first()).id).toBe(finding.id);
    expect(pages()).toHaveLength(2);

    await spoilBalance(1_000);
    expect(await night(DAY_MS)).toMatchObject({ open: 0, top_ups_paused: false });
    expect(pages()).toHaveLength(2);
  });

  it('finds a use charged otherwise than its entries, and a month that is not its uses together', async () => {
    await reply('reply_1');
    await shop.read(ORG, async (db) => {
      await db.updateTable('billing.periods').set({ used_milli: 5 }).execute();
    });
    await sql`update billing.credit_entries set amount = amount - 7 where reason = 'use'`.execute(database.owner);
    const kinds = ((await night()).findings as Json[]).map(({ kind }) => kind);
    expect(kinds.sort()).toEqual(['lot_differs', 'month_differs', 'use_differs']);
  });

  it('finds a call, a text and a reply that nobody was charged for', async () => {
    const at = shop.h.clock.now();
    await plant(async (query) => {
      const ended = (id: string, when: Date | null) => sql`
        insert into calls.calls (id, org_id, agent_id, direction, to_number, engine, status, started_at, ended_at)
        values (${id}, ${ORG}, 'agent', 'inbound', '+15145550111', 'fake', 'ended', ${at}, ${when})`;
      await query(ended('call_counted', at));
      await query(ended('call_missed', at));
      await query(ended('call_live', null));
      const text = (id: string, status: string) => sql`
        insert into sms.messages (id, org_id, thread_id, direction, body, status, carrier, purpose, occurred_at)
        values (${id}, ${ORG}, 'thread', 'outbound', 'Hello', ${status}, 'fake', 'reply', ${at})`;
      await query(text('sms_missed', 'delivered'));
      await query(text('sms_failed', 'failed'));
      const answer = (id: string, seq: number, by: string) => sql`
        insert into chat.messages (id, org_id, conversation_id, seq, sender, text, answered_by, created_at)
        values (${id}, ${ORG}, 'conversation', ${seq}, 'agent', 'Hello', ${by}, ${at})`;
      await query(answer('reply_counted', 1, 'ai'));
      await query(answer('reply_missed', 2, 'ai'));
      await query(answer('reply_none', 3, 'none'));
    });
    await call('call_counted', 60);
    await reply('reply_counted');
    expect(named(await night())).toEqual([
      'usage call_not_counted call_missed',
      'usage reply_not_counted reply_missed',
      'usage text_not_counted sms_missed',
    ]);
    // These charge no card, so top-ups go on.
    expect(await view()).toMatchObject({ top_ups_paused: false });
    // A week later nobody looks at that day again, and it stays open.
    expect((await night(7 * DAY_MS)).open).toBe(3);
  });

  it('finds a use that cost nothing and does not say why', async () => {
    await reply('reply_1');
    await sql`update billing.usage set credits_milli = 0`.execute(database.owner);
    const kinds = ((await night()).findings as Json[]).map(({ kind }) => kind);
    expect(kinds).toContain('free_without_reason');
  });

  it('finds a payment we never heard of, until its news arrives', async () => {
    const answer = await shop.call('POST', '/v1/billing/checkout', 'owner', { item: STARTER });
    await shop.driver.pay(await shop.checkoutId((answer.body.order as Json).id));
    // Paid minutes ago, its news is only on its way.
    expect((await night(60_000)).open).toBe(0);
    expect(await night()).toMatchObject({ open: 1, top_ups_paused: true });
    expect(await first()).toMatchObject({
      check: 'payments',
      kind: 'payment_not_here',
      org_id: ORG,
      detail: { order_id: (answer.body.order as Json).id, amount_minor: 3_700, currency: 'CAD', mode: 'test' },
    });
    await shop.deliver();
    expect(await night()).toMatchObject({ open: 0, top_ups_paused: false });
  });

  it('finds a payment that has another amount here, one the provider lacks, and an order nobody paid', async () => {
    await shop.bought(STARTER);
    const pack = await shop.bought(PACK);
    const second = await shop.bought(PACK);
    await shop.read(ORG, async (db) => {
      const paid = await db.selectFrom('billing.invoices').selectAll().execute();
      const of = (kind: string, orderId?: unknown) =>
        paid.find((one) => one.kind === kind && (orderId === undefined || one.order_id === orderId))?.id ?? '';
      const change = db.updateTable('billing.invoices');
      await change.set({ amount_minor: 1 }).where('id', '=', of('plan')).execute();
      await change.set({ charge_id: 'charge_nobody' }).where('id', '=', of('pack', pack.id)).execute();
    });
    await sql`delete from billing.invoices where order_id = ${second.id}`.execute(database.owner);
    const found = named(await night()).map((one) => one.split(' ')[1]);
    expect(found).toEqual([
      // The provider has the charge of each pack: one we call another, one we have no invoice of.
      'order_without_payment',
      'payment_differs',
      'payment_not_here',
      'payment_not_here',
      'payment_not_there',
    ]);
  });

  it("leaves out what the account at the provider sells for others, and other servers' test orders", async () => {
    for (const mode of ['test', 'live'] as const) {
      openShop((now) => fakeProvider({ now, mode }));
      const answer = await shop.call('POST', '/v1/billing/checkout', 'owner', { item: STARTER });
      await shop.driver.pay(await shop.checkoutId((answer.body.order as Json).id));
      await clearLimits(database);
      // Real money for an order that is gone, as after a restore, is a mismatch; a test order isn't.
      expect(named(await night()).map((one) => one.split(' ')[1])).toEqual(mode === 'live' ? ['payment_not_here'] : []);
    }
  });

  it('finds a price sold otherwise at the provider, and says when a provider did not answer', async () => {
    await shop.bought(STARTER);
    const { provider } = shop;
    const answered = provider.syncCatalog.bind(provider);
    provider.syncCatalog = async (items, options) => [
      ...(await answered(items, options)),
      { itemId: STARTER, action: 'differs', detail: 'amount 4000' },
    ];
    expect(named(await night())).toEqual([`catalog price_differs stripe:${STARTER}`]);

    shop.driver.failNext?.('unavailable');
    const failed = await night().catch((error: Error) => error.message);
    expect(failed).toBe(
      "the nightly check of billing could not look at everything: payments: stripe doesn't answer (unavailable)",
    );
    // What it found before is still open, and what the other checks found is written down.
    expect(await open()).toEqual([`catalog price_differs stripe:${STARTER}`]);
    expect(((await view()).last as { checks: Json[] }).checks[2]).toEqual({
      name: 'payments',
      found: 0,
      unfinished: "stripe doesn't answer (unavailable)",
    });
  });

  it('finds a tier AUTH has not taken', async () => {
    await shop.call('GET', '/v1/billing/account', 'owner');
    shop.h.planRoles.setKnown(ORG, false);
    await shop.run(sendPlansJob);
    // One refusal is no mismatch yet.
    expect((await night()).open).toBe(0);
    for (let hour = 0; hour < 12; hour += 1) {
      shop.h.clock.advance(HOUR_MS);
      await shop.run(sendPlansJob);
    }
    expect(named(await night())).toEqual([`plan_roles plan_role_late ${ORG}`]);
    expect((await first()).detail).toMatchObject({ plan: 'free', error: 'unknown_organization' });
    shop.h.planRoles.setKnown(ORG, true);
    await shop.run(sendPlansJob);
    expect((await night()).open).toBe(0);
  });
});

describe('what an operator does about a finding', () => {
  it('accepts it with a note, and it opens again when the amounts change', async () => {
    await shop.call('GET', '/v1/billing/account', 'owner');
    await spoilBalance();
    await night();
    const { id } = await first();
    expect((await accept()).body).toMatchObject({
      id,
      accepted_by: 'operator',
      accepted_note: 'Explained.',
    });
    expect(await view()).toMatchObject({ open: 0, top_ups_paused: false });
    expect(await night(DAY_MS)).toMatchObject({ open: 0 });
    expect(pages()).toHaveLength(1);

    await spoilBalance(-500);
    expect(await night(DAY_MS)).toMatchObject({ open: 1, top_ups_paused: true });
    expect(await first()).toMatchObject({
      id,
      accepted_note: null,
      detail: { says_milli: 298_500, rows_milli: 300_000 },
    });

    const path = `/v1/ops/billing/findings/${id}/accept`;
    await spoilBalance(1_500);
    await night(DAY_MS);
    expect((await shop.call('POST', path, 'operator', { note: 'Late.' })).status).toBe(409);
    const nobody = await shop.call('POST', '/v1/ops/billing/findings/bfind_x/accept', 'operator', { note: 'Who?' });
    expect(nobody.status).toBe(404);
    expect((await shop.call('POST', path, 'owner', { note: 'Me.' })).status).toBe(403);
  });

  it('runs the check now', async () => {
    const answer = await shop.call('POST', '/v1/ops/billing/checks', 'operator');
    expect([answer.status, answer.body.last]).toEqual([202, null]);
    await shop.run();
    expect((await view()).last).toMatchObject({ requested_by: 'operator' });
    expect((await shop.call('GET', '/v1/ops/billing/checks', 'owner')).status).toBe(403);
  });
});

describe('automatic top-ups', () => {
  it('wait while a balance or a payment does not agree, and go on after', async () => {
    await shop.bought(STARTER);
    const on = { enabled: true, pack: PACK, below_credits: 1_000, month_max_minor: 6_000 };
    expect((await shop.call('PUT', '/v1/billing/auto-top-up', 'owner', on)).status).toBe(200);
    await call('call_long', 7_200);
    await spoilBalance(-1);
    await night();
    const topUps = async () => {
      shop.h.clock.advance(60_000);
      await shop.run(topUpsJob);
      await shop.deliver();
      const rows = await shop.read(ORG, (db) =>
        db.selectFrom('billing.orders').select('id').where('kind', '=', 'top_up').execute(),
      );
      return rows.length;
    };
    expect(await topUps()).toBe(0);
    expect(shop.logs.at(-1)).toMatchObject({ level: 'warn', count: 1 });
    await accept();
    expect(await topUps()).toBe(1);
  });
});

// Tenant isolation (AGENTS.md; design 12): one organization's counting, reservations, readings and
// alerts never touch another's, and its rows can't be read or written as another organization.

import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { catalog } from '../src/catalog/catalog.ts';
import { EnrolmentService } from '../src/enrolments.ts';
import { giveCredits } from '../src/gifts.ts';
import { sendPlan } from '../src/plan-roles.ts';
import { ProductHoldService } from '../src/product-holds.ts';
import { addCodes, createCampaign } from '../src/promos/campaigns.ts';
import { countAttempt, holdCode } from '../src/promos/codes.ts';
import { accountSeed, clearLimits, type Harness, harness, seedAccount } from './helpers.ts';

const database = useTestDatabase();
const ORG_A = 'org_isolation_a';
const ORG_B = 'org_isolation_b';

const TABLES = [
  'billing.accounts',
  'billing.periods',
  'billing.live_calls',
  'billing.counted_calls',
  'billing.usage',
  'billing.credit_lots',
  'billing.credit_entries',
  'billing.credit_holds',
  'billing.credit_gifts',
  'billing.alerts',
  'billing.plan_pushes',
  'billing.enrolments',
  'billing.product_holds',
  'billing.trials',
  'billing.notices',
  'billing.provider_customers',
  'billing.subscriptions',
  'billing.orders',
  'billing.invoices',
  'billing.refunds',
  'billing.disputes',
  'billing.promo_redemptions',
  'billing.promo_attempts',
  'billing.auto_top_ups',
] as const;

let h: Harness;

beforeEach(async () => {
  await database.ready();
  await clearLimits(database);
  h = harness();
  for (const org of [ORG_A, ORG_B]) {
    await seedAccount(database, org, accountSeed({ remainingMilli: 200_000 }));
  }
});

describe('BillingLimitsService: tenant isolation (AGENTS.md; 12)', () => {
  it("moves only its own organization's counters, calls and alerts, and can't see another's rows", async () => {
    const a = (work: Parameters<typeof database.driver.inTransaction>[1]) => database.driver.inTransaction(ORG_A, work);
    await new EnrolmentService({ db: database.db, limits: h.limits }).enrol(ORG_A, {
      productOrgId: 'org_directory',
      business: 'biz_iso',
      version: 1,
      claimFinalAt: null,
    });
    await new ProductHoldService({ db: database.db, limits: h.limits }).hold(ORG_A, {
      productOrgId: 'org_directory',
      milli: 1_000,
      purpose: 'Page text',
      seconds: 900,
    });
    await a((tx) =>
      h.limits.reserveOutbound(tx, {
        callId: 'call_iso_1',
        taskId: 'task_iso_1',
        purpose: 'callback',
        paidBy: 'deployment',
      }),
    );
    await a((tx) =>
      h.limits.clock(tx, { callId: 'call_iso_2', direction: 'inbound', paidBy: 'deployment', connectedSeconds: 30 }),
    );
    await a((tx) =>
      h.limits.countCall(tx, {
        callId: 'call_iso_3',
        direction: 'inbound',
        paidBy: 'deployment',
        vendor: 'fake',
        answered: true,
        rejected: false,
        billedSeconds: 1_200,
        transfersConnected: 1,
      }),
    );
    await a((tx) =>
      h.limits.countUse(tx, {
        kind: 'text_sent',
        source: { module: 'sms', id: 'msg_iso_1' },
        quantity: 5,
        paidBy: 'deployment',
        vendor: 'fake',
      }),
    );

    // A's gift comes last, so its credits are spent above.
    await a((tx) => giveCredits(h.limits, tx, { credits: 10, reason: 'Sorry', endsAt: null, by: 'usr_operator' }));

    await sendPlan({ db: database.db, planRoles: h.planRoles, catalog, now: h.clock.now }, ORG_A);
    await withOrg(database.db, ORG_A, (tx) =>
      inModule(tx, 'billing', (trx) =>
        trx
          .insertInto('billing.notices')
          .values({ id: 'bnotice_iso', org_id: ORG_A, kind: 'trial_ending', notice_key: 'iso', data: '{}' })
          .execute(),
      ),
    );

    await withOrg(database.db, ORG_A, (tx) =>
      inModule(tx, 'billing', async (trx) => {
        const at = { provider: 'stripe', mode: 'test' };
        const now = h.clock.now();
        const later = new Date(now.getTime() + 86_400_000);
        await trx
          .insertInto('billing.provider_customers')
          .values({ org_id: ORG_A, ...at, customer_id: 'cus_iso' })
          .execute();
        const price_id = 'pro-month-cad@1';
        const trial = { plan_key: 'pro', plan_version: 1, credits_milli: '0', started_by: 'usr_a' };
        await trx
          .insertInto('billing.trials')
          .values({ id: 'trial_iso', org_id: ORG_A, ...trial, started_at: now, ends_at: later, ended_at: now })
          .execute();
        await trx
          .insertInto('billing.subscriptions')
          .values({
            id: 'bsub_iso',
            org_id: ORG_A,
            ...at,
            status: 'active',
            price_id,
            period_start: now,
            period_end: later,
          })
          .execute();
        const topUp = { pack_id: 'pack-1000-cad@1', below_milli: '1', month_max_minor: '2000', currency: 'CAD' };
        await trx
          .insertInto('billing.auto_top_ups')
          .values({
            org_id: ORG_A,
            enabled: false,
            subscription_id: 'bsub_iso',
            ...topUp,
            changed_by: 'usr_a',
            changed_at: now,
          })
          .execute();
        const money = { currency: 'CAD', amount_minor: '8700' };
        await trx
          .insertInto('billing.orders')
          .values({ id: 'order_iso', org_id: ORG_A, ...at, kind: 'plan', item_id: price_id, ...money, status: 'open' })
          .execute();
        const invoice = { charge_id: 'ch_iso', kind: 'plan', description: 'Pro', status: 'open', issued_at: now };
        await trx
          .insertInto('billing.invoices')
          .values({ id: 'inv_iso', org_id: ORG_A, ...at, ...money, tax_minor: '0', ...invoice })
          .execute();
        const about = { org_id: ORG_A, invoice_id: 'inv_iso', ...at };
        const refund = { kind: 'amount', status: 'waiting', reason: 'As agreed', next_look_at: now };
        await trx
          .insertInto('billing.refunds')
          .values({ id: 'refund_iso', ...about, ...money, ...refund })
          .execute();
        const dispute = { provider_dispute_id: 'dp_iso', currency: 'CAD', total_minor: '8700', opened_at: now };
        await trx
          .insertInto('billing.disputes')
          .values({ id: 'dispute_iso', ...about, ...dispute, status: 'open' })
          .execute();
      }),
    );

    const promos = { db: database.db, now: h.clock.now(), catalog };
    const campaign = await createCampaign(promos, {
      name: 'Launch',
      kind: 'discount',
      percentOff: 50,
      newOnly: false,
      usesPerOrg: 1,
      by: 'usr_operator',
    });
    await addCodes(promos, campaign.id, { code: 'ISOLATION', count: 1, by: 'usr_operator' });
    await countAttempt(database.db, ORG_A, 'usr_a', promos.now);
    await holdCode(database.db, ORG_A, { code: 'ISOLATION', by: 'usr_a', now: promos.now, refuse: () => {} });

    // A used all its credits and raised its alerts; B is untouched.
    const counters = await database.driver.inTransaction(ORG_B, (tx) => h.limits.counters(tx));
    expect(counters).toMatchObject({
      usedMilli: 0,
      textSegments: 0,
      transfers: 0,
      heldMilli: 0,
      heldOutboundSeconds: 0,
    });
    expect(h.events.forOrg(ORG_A).length).toBeGreaterThan(0);
    expect(h.events.forOrg(ORG_B)).toEqual([]);
    expect(
      await database.driver.inTransaction(ORG_B, (tx) => h.limits.checkInbound(tx, { paidBy: 'deployment' })),
    ).toEqual({
      allowed: true,
      secondsLeft: 1_200,
    });

    // As B, none of A's rows are visible, in any of the module's tables.
    for (const table of TABLES) {
      const own = await database.driver.inTransaction(ORG_A, (tx) =>
        inModule(tx, 'billing', (trx) => trx.selectFrom(table).select('org_id').execute()),
      );
      expect({ table, any: own.length > 0 }).toEqual({ table, any: true });
      const seen = await database.driver.inTransaction(ORG_B, (tx) =>
        inModule(tx, 'billing', (trx) => trx.selectFrom(table).select('org_id').where('org_id', '=', ORG_A).execute()),
      );
      expect({ table, rows: seen.length }).toEqual({ table, rows: 0 });
    }

    // Nor can B write a row as A, or change A's.
    let refused = false;
    try {
      await database.driver.inTransaction(ORG_B, (tx) =>
        inModule(tx, 'billing', (trx) =>
          trx
            .insertInto('billing.live_calls')
            .values({ org_id: ORG_A, call_id: 'call_iso_forged', direction: 'inbound', paid_by: 'deployment' })
            .execute(),
        ),
      );
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
    const changed = await database.driver.inTransaction(ORG_B, (tx) =>
      inModule(tx, 'billing', (trx) =>
        trx.updateTable('billing.periods').set({ used_seconds: '0' }).where('org_id', '=', ORG_A).executeTakeFirst(),
      ),
    );
    expect(Number(changed.numUpdatedRows)).toBe(0);
    const stillA = await database.driver.inTransaction(ORG_A, (tx) => h.limits.counters(tx));
    expect(stillA.callSeconds).toBe(1_200);
  });
});

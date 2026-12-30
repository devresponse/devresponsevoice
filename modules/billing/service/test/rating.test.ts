// The "Billing rating" tests of design 16 that apply to the counters (W1-LIM's card: "Rating-rule
// tests in section 16 that apply to counters pass"), each table-driven: the 10-second floor, rounding
// per cycle, the shared allowance and the 50% outbound share, own-key seconds, a key failing
// mid-cycle, a plan change mid-cycle and cap reached. Credits are W4's (addCredits; README.md).

import type { CountableCallUsage, Money, OrgId, OrgTransaction } from '@devresponse/voice-contracts';
import type { BillingLimitsAccountSeed, BillingLimitsPlanSeed } from '@devresponse/voice-contracts/suites';
import { inModule } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { ALERT_RAISED_EVENT, pricedOverage } from '../src/service.ts';
import { clearLimits, type Harness, harness, outboxEvents, seedAccount } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_rating_a';
const CYCLE_START = new Date('2026-11-15T17:00:00Z');
const CYCLE_END = new Date('2026-12-15T17:00:00Z');

function cad(amountMinor: number): Money {
  return { amountMinor, currency: 'CAD' };
}

/** 14.3 Pro: 500 minutes, $0.18 a minute and $0.02 a segment or transfer past them. */
const PRO: BillingLimitsPlanSeed = {
  voiceMinutes: 500,
  textSegments: 200,
  transfers: 100,
  outbound: 'all',
  overage: { perMinute: cad(18), perTextSegment: cad(2), perTransfer: cad(2) },
};

/** A 10-minute plan, so a few calls reach its edges. */
const SMALL: BillingLimitsPlanSeed = { ...PRO, voiceMinutes: 10, textSegments: 5, transfers: 2 };

function seed(changes: Partial<BillingLimitsAccountSeed> = {}): BillingLimitsAccountSeed {
  return {
    state: 'active',
    plan: PRO,
    cycleStart: CYCLE_START,
    cycleEnd: CYCLE_END,
    cap: null,
    pastDueSince: null,
    paidUntil: null,
    overageAllowed: false,
    suspended: false,
    used: {
      allowanceSeconds: 0,
      overageSeconds: 0,
      ownKeySeconds: 0,
      outboundSeconds: 0,
      textSegments: 0,
      ownKeyTextSegments: 0,
      transfers: 0,
    },
    ...changes,
  };
}

let callNumber = 0;
function call(changes: Partial<CountableCallUsage> = {}): CountableCallUsage {
  callNumber += 1;
  return {
    callId: `call_rating_${callNumber}`,
    direction: 'inbound',
    paidBy: 'deployment',
    answered: true,
    rejected: false,
    billedSeconds: 600,
    transfersConnected: 0,
    ...changes,
  };
}

let h: Harness;

beforeEach(async () => {
  await database.ready();
  await clearLimits(database);
  h = harness();
  h.clock.set('2026-12-09T15:00:00Z');
});

function run<T>(orgId: OrgId, work: (tx: OrgTransaction) => Promise<T>): Promise<T> {
  return database.driver.inTransaction(orgId, work);
}

async function countAll(orgId: OrgId, calls: CountableCallUsage[]) {
  const results = [];
  for (const usage of calls) results.push(await run(orgId, (tx) => h.limits.countCall(tx, usage)));
  return results;
}

async function overageMinor(orgId: OrgId): Promise<number> {
  return run(orgId, async (tx) => {
    const snapshot = await h.limits.snapshot(tx);
    return pricedOverage(snapshot, snapshot.used);
  });
}

describe('Billing rating (16): the 10-second floor (14.4 "Voice seconds")', () => {
  const cases: Array<{ name: string; usage: Partial<CountableCallUsage>; free: string | null; allowance: number }> = [
    { name: '9 s is free', usage: { billedSeconds: 9 }, free: 'under_10_seconds', allowance: 0 },
    { name: '10 s counts', usage: { billedSeconds: 10 }, free: null, allowance: 10 },
    { name: '0 s is free', usage: { billedSeconds: 0 }, free: 'under_10_seconds', allowance: 0 },
    {
      name: 'outbound 9 s is free',
      usage: { direction: 'outbound', billedSeconds: 9 },
      free: 'under_10_seconds',
      allowance: 0,
    },
    {
      name: 'outbound unanswered is free',
      usage: { direction: 'outbound', answered: false, billedSeconds: 45 },
      free: 'unanswered',
      allowance: 0,
    },
    {
      name: 'outbound voicemail left counts',
      usage: { direction: 'outbound', answered: true, billedSeconds: 45 },
      free: null,
      allowance: 45,
    },
    { name: 'rejected as spam is free', usage: { rejected: true, billedSeconds: 120 }, free: 'rejected', allowance: 0 },
    {
      name: 'rejected and short names rejected',
      usage: { rejected: true, billedSeconds: 3 },
      free: 'rejected',
      allowance: 0,
    },
    {
      name: 'an inbound call is answered whatever `answered` says',
      usage: { answered: false, billedSeconds: 30 },
      free: null,
      allowance: 30,
    },
  ];
  for (const { name, usage, free, allowance } of cases) {
    it(name, async () => {
      await seedAccount(database, ORG, seed());
      const [result] = await countAll(ORG, [call(usage)]);
      expect(result?.free).toBe(free);
      expect(result?.allowanceSeconds).toBe(allowance);
      const counters = await run(ORG, (tx) => h.limits.counters(tx));
      expect(counters.allowanceSeconds).toBe(allowance);
      // Free outbound seconds don't count toward outbound's share either.
      expect(counters.outboundSeconds).toBe(usage.direction === 'outbound' ? allowance : 0);
    });
  }
});

describe('Billing rating (16): rounding per cycle, not per call (14.4 "Overage minutes")', () => {
  // A 10-minute allowance used up; then the overage calls. Overage minutes = the cycle's seconds past
  // the allowance, divided by 60 and rounded up, at $0.18.
  const cases: Array<{ name: string; overageCalls: number[]; seconds: number; minor: number }> = [
    { name: 'one call of 61 s past the allowance is 2 minutes', overageCalls: [61], seconds: 61, minor: 36 },
    { name: 'two calls of 30 s are 1 minute, not 2', overageCalls: [30, 30], seconds: 60, minor: 18 },
    {
      name: 'three calls of 20 s and one of 15 s are 2 minutes',
      overageCalls: [20, 20, 20, 15],
      seconds: 75,
      minor: 36,
    },
    { name: 'nothing past the allowance is nothing', overageCalls: [], seconds: 0, minor: 0 },
  ];
  for (const { name, overageCalls, seconds, minor } of cases) {
    it(name, async () => {
      await seedAccount(database, ORG, seed({ plan: SMALL, used: { ...seed().used, allowanceSeconds: 600 } }));
      await countAll(
        ORG,
        overageCalls.map((billedSeconds) => call({ billedSeconds })),
      );
      const counters = await run(ORG, (tx) => h.limits.counters(tx));
      expect(counters.overageSeconds).toBe(seconds);
      expect(await overageMinor(ORG)).toBe(minor);
    });
  }
});

describe('Billing rating (16): the shared allowance and the 50% outbound share (14.4)', () => {
  // SMALL: 600 included seconds, outbound's share 300.
  const cases: Array<{
    name: string;
    calls: Array<Partial<CountableCallUsage>>;
    allowance: number;
    overage: number;
    outbound: number;
  }> = [
    {
      name: 'inbound and outbound draw on one allowance',
      calls: [{ billedSeconds: 200 }, { direction: 'outbound', billedSeconds: 200 }, { billedSeconds: 100 }],
      allowance: 500,
      overage: 0,
      outbound: 200,
    },
    {
      name: 'outbound draws at most 50% of the allowance; the rest is overage',
      calls: [{ direction: 'outbound', billedSeconds: 400 }],
      allowance: 300,
      overage: 100,
      outbound: 400,
    },
    {
      name: 'inbound still draws what outbound may not',
      calls: [{ direction: 'outbound', billedSeconds: 400 }, { billedSeconds: 300 }],
      allowance: 600,
      overage: 100,
      outbound: 400,
    },
    {
      name: 'own-key outbound seconds count toward the share, so later outbound goes to overage',
      calls: [
        { direction: 'outbound', paidBy: 'org', billedSeconds: 250 },
        { direction: 'outbound', billedSeconds: 100 },
      ],
      allowance: 50,
      overage: 50,
      outbound: 350,
    },
    {
      name: 'past the allowance, inbound is overage',
      calls: [{ billedSeconds: 600 }, { billedSeconds: 30 }],
      allowance: 600,
      overage: 30,
      outbound: 0,
    },
  ];
  for (const { name, calls, allowance, overage, outbound } of cases) {
    it(name, async () => {
      await seedAccount(database, ORG, seed({ plan: SMALL }));
      await countAll(
        ORG,
        calls.map((changes) => call(changes)),
      );
      const counters = await run(ORG, (tx) => h.limits.counters(tx));
      expect([counters.allowanceSeconds, counters.overageSeconds, counters.outboundSeconds]).toEqual([
        allowance,
        overage,
        outbound,
      ]);
    });
  }
});

describe('Billing rating (16): own-key seconds (BL-7)', () => {
  const cases: Array<{ name: string; calls: Array<Partial<CountableCallUsage>>; ownKey: number; allowance: number }> = [
    {
      name: 'own-key inbound seconds go to the platform-rate meter',
      calls: [{ paidBy: 'org', billedSeconds: 900 }],
      ownKey: 900,
      allowance: 0,
    },
    {
      name: 'own-key seconds never draw on the allowance, even past it',
      calls: [{ billedSeconds: 600 }, { paidBy: 'org', billedSeconds: 1_200 }],
      ownKey: 1_200,
      allowance: 600,
    },
    {
      name: 'own-key calls under 10 s are free too',
      calls: [{ paidBy: 'org', billedSeconds: 9 }],
      ownKey: 0,
      allowance: 0,
    },
  ];
  for (const { name, calls, ownKey, allowance } of cases) {
    it(name, async () => {
      await seedAccount(database, ORG, seed({ plan: SMALL }));
      await countAll(
        ORG,
        calls.map((changes) => call(changes)),
      );
      const counters = await run(ORG, (tx) => h.limits.counters(tx));
      expect(counters.ownKeySeconds).toBe(ownKey);
      expect(counters.allowanceSeconds).toBe(allowance);
      expect(counters.overageSeconds).toBe(0);
    });
  }

  it('an own-key call is allowed in and keeps its clock open whatever is left', async () => {
    await seedAccount(
      database,
      ORG,
      seed({ plan: { ...SMALL, overage: null }, used: { ...seed().used, allowanceSeconds: 600 } }),
    );
    expect(await run(ORG, (tx) => h.limits.checkInbound(tx, { paidBy: 'org' }))).toEqual({
      allowed: true,
      secondsLeft: null,
    });
    expect(await run(ORG, (tx) => h.limits.checkInbound(tx, { paidBy: 'deployment' }))).toEqual({
      allowed: false,
      reason: 'out_of_minutes',
    });
  });
});

describe('Billing rating (16): a key failing mid-cycle (BL-7: usage on the default keys is billed normally)', () => {
  const cases: Array<{
    name: string;
    before: number;
    after: number;
    allowance: number;
    ownKey: number;
    overage: number;
  }> = [
    {
      name: 'own key, then the default keys: only the default-key seconds draw on the allowance',
      before: 300,
      after: 200,
      allowance: 200,
      ownKey: 300,
      overage: 0,
    },
    {
      name: 'the default keys past the allowance are overage',
      before: 600,
      after: 700,
      allowance: 600,
      ownKey: 600,
      overage: 100,
    },
  ];
  for (const { name, before, after, allowance, ownKey, overage } of cases) {
    it(name, async () => {
      await seedAccount(database, ORG, seed({ plan: SMALL }));
      // The call counts by whoever paid for it, as the call setup resolved it (7.5).
      await countAll(ORG, [
        call({ paidBy: 'org', billedSeconds: before }),
        call({ paidBy: 'deployment', billedSeconds: after }),
      ]);
      const counters = await run(ORG, (tx) => h.limits.counters(tx));
      expect([counters.allowanceSeconds, counters.ownKeySeconds, counters.overageSeconds]).toEqual([
        allowance,
        ownKey,
        overage,
      ]);
    });
  }

  it('a call in progress when the key fails keeps the payer it started with; the next one checks the allowance', async () => {
    await seedAccount(
      database,
      ORG,
      seed({ plan: { ...SMALL, overage: null }, used: { ...seed().used, allowanceSeconds: 590 } }),
    );
    expect(
      await run(ORG, (tx) =>
        h.limits.clock(tx, { callId: 'call_key_a', direction: 'inbound', paidBy: 'org', connectedSeconds: 900 }),
      ),
    ).toEqual({
      secondsLeft: null,
    });
    expect(await run(ORG, (tx) => h.limits.checkInbound(tx, { paidBy: 'deployment' }))).toEqual({
      allowed: true,
      secondsLeft: 10,
    });
  });
});

describe('Billing rating (16): a plan change mid-cycle (14.5; contracts Q253)', () => {
  const MANAGED: BillingLimitsPlanSeed = {
    voiceMinutes: 10,
    textSegments: 5,
    transfers: 2,
    outbound: 'all',
    overage: null,
  };
  const cases: Array<{
    name: string;
    minutes: number;
    inbound: { allowed: boolean; secondsLeft?: number | null; reason?: string };
  }> = [
    {
      name: 'raised: the new allowance applies to what the cycle counted',
      minutes: 20,
      inbound: { allowed: true, secondsLeft: 900 },
    },
    {
      name: 'lowered below what was used: none of it is left',
      minutes: 4,
      inbound: { allowed: false, reason: 'out_of_minutes' },
    },
    { name: 'unchanged', minutes: 10, inbound: { allowed: true, secondsLeft: 300 } },
  ];
  for (const { name, minutes, inbound } of cases) {
    it(name, async () => {
      await seedAccount(database, ORG, seed({ state: 'managed', plan: MANAGED }));
      await countAll(ORG, [call({ billedSeconds: 300 })]);
      await run(ORG, (tx) =>
        h.limits.changeManagedTerms(tx, {
          allowances: { voiceMinutes: minutes, textSegments: 5, transfers: 2, phoneNumbers: 0 },
        }),
      );
      const counters = await run(ORG, (tx) => h.limits.counters(tx));
      expect(counters.allowanceSeconds).toBe(300);
      expect(counters.includedSeconds).toBe(minutes * 60);
      expect(await run(ORG, (tx) => h.limits.checkInbound(tx, { paidBy: 'deployment' }))).toEqual(inbound);
    });
  }

  it('a managed plan ended mid-cycle falls back to the Free plan on the same counters', async () => {
    await seedAccount(database, ORG, seed({ state: 'managed', plan: { ...MANAGED, voiceMinutes: 100 } }));
    await countAll(ORG, [call({ billedSeconds: 1_900 })]);
    await run(ORG, async (tx) => {
      await inModule(tx, 'billing', (trx) =>
        trx.updateTable('billing.accounts').set({ state: 'free', managed_allowances: null, outbound: 'off' }).execute(),
      );
    });
    // 1,900 s counted, more than Free's 30 minutes: nothing is left.
    expect(await run(ORG, (tx) => h.limits.checkInbound(tx, { paidBy: 'deployment' }))).toEqual({
      allowed: false,
      reason: 'out_of_minutes',
    });
  });
});

describe('Billing rating (16): cap reached (BL-8; contracts Q130)', () => {
  // SMALL at $0.18 a minute; the allowance is used up.
  const cases: Array<{
    name: string;
    capMinor: number;
    overageSeconds: number;
    texts: number;
    inbound: { allowed: boolean; secondsLeft?: number | null; reason?: string };
    event: boolean;
  }> = [
    {
      name: 'room for 2 whole minutes',
      capMinor: 36,
      overageSeconds: 0,
      texts: 0,
      inbound: { allowed: true, secondsLeft: 120 },
      event: false,
    },
    {
      name: 'a cap that pays for 1.5 minutes allows 1',
      capMinor: 27,
      overageSeconds: 0,
      texts: 0,
      inbound: { allowed: true, secondsLeft: 60 },
      event: false,
    },
    {
      name: 'reached: refused cap_reached, and the event',
      capMinor: 36,
      overageSeconds: 120,
      texts: 0,
      inbound: { allowed: false, reason: 'cap_reached' },
      event: true,
    },
    {
      name: 'partly used minute: what remains of it',
      capMinor: 36,
      overageSeconds: 70,
      texts: 0,
      inbound: { allowed: true, secondsLeft: 50 },
      event: false,
    },
    {
      name: 'texts past their allowance spend the cap first',
      capMinor: 36,
      overageSeconds: 0,
      texts: 5 + 9,
      inbound: { allowed: true, secondsLeft: 60 },
      event: false,
    },
  ];
  for (const { name, capMinor, overageSeconds, texts, inbound, event } of cases) {
    it(name, async () => {
      await seedAccount(
        database,
        ORG,
        seed({ plan: SMALL, cap: cad(capMinor), used: { ...seed().used, allowanceSeconds: 600, textSegments: texts } }),
      );
      if (overageSeconds > 0) await countAll(ORG, [call({ billedSeconds: overageSeconds })]);
      expect(await run(ORG, (tx) => h.limits.checkInbound(tx, { paidBy: 'deployment' }))).toEqual(inbound);
      expect(h.events.ofType('billing.cap_reached').length).toBe(event ? 1 : 0);
    });
  }

  it('the cap event carries the cap and the overage priced over the cycle, once per cycle', async () => {
    await seedAccount(
      database,
      ORG,
      seed({ plan: SMALL, cap: cad(36), used: { ...seed().used, allowanceSeconds: 600 } }),
    );
    await countAll(ORG, [call({ billedSeconds: 61 }), call({ billedSeconds: 59 }), call({ billedSeconds: 30 })]);
    const [reached, ...again] = h.events.ofType('billing.cap_reached');
    expect(again.length).toBe(0);
    expect(reached?.data).toEqual({
      cycle: '2026-11-15',
      cap: { amount_minor: 36, currency: 'CAD' },
      overage: { amount_minor: 36, currency: 'CAD' },
    });
  });

  it('the cap alert publishes billing.alert.raised.v1 with kind cap_reached and no allowance', async () => {
    await seedAccount(
      database,
      ORG,
      seed({ plan: SMALL, cap: cad(36), used: { ...seed().used, allowanceSeconds: 600 } }),
    );
    await countAll(ORG, [call({ billedSeconds: 61 }), call({ billedSeconds: 59 }), call({ billedSeconds: 30 })]);
    const raised = (await outboxEvents(database, ALERT_RAISED_EVENT)).filter((e) => e.payload.kind === 'cap_reached');
    expect(raised.length).toBe(1);
    expect(raised[0]?.payload).toMatchObject({
      allowance: null,
      data: { cap: { amount_minor: 36, currency: 'CAD' }, overage: { amount_minor: 36, currency: 'CAD' } },
    });
  });
});

// FakeBillingLimits against the BillingLimits contract suite (W1-LIM; 14.4, 14.5), and the fake's own
// behaviour and test controls: an organization never seeded is on Free, its default clock stands
// still, cycles open monthly at their end unless held, seeds take defaults and are checked, accounts
// change as webhooks would change them, and the calls in progress can be read back.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { Money, OrgTransaction } from '../src/common.ts';
import { PLAN_CALL_LIMIT_SECONDS } from '../src/constants.ts';
import { FAKE_BILLING_LIMITS_FREE_PLAN, FakeBillingLimits } from '../src/fakes/billing-limits.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import { REFERENCE_MAY_CALL_SHORT_DELAYS_MS } from '../src/fakes/rules.ts';
import {
  type BillingLimitsDriver,
  type BillingLimitsPlanSeed,
  billingLimitsContract,
} from '../src/suites/billing-limits.ts';

/** A clock a test sets by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-09T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date | string): void {
    this.#ms = new Date(at).getTime();
  }
}

function contractOn(freePlan?: typeof FAKE_BILLING_LIMITS_FREE_PLAN) {
  return () => {
    const clock = new ManualClock();
    const limits = new FakeBillingLimits({ now: clock.now, ...(freePlan === undefined ? {} : { freePlan }) });
    const driver: BillingLimitsDriver = {
      inTransaction: (orgId, work) => work(fakeOrgTransaction(orgId)),
      setNow: (at) => clock.set(at),
      seedAccount: (orgId, seed) => {
        limits.seedAccount(orgId, seed);
        // The suite tests BillingLimits alone, so nothing rolls a seeded cycle over
        // (BillingLimitsDriver.seedAccount).
        limits.holdCycle(orgId);
      },
    };
    return { subject: limits, driver };
  };
}

billingLimitsContract('FakeBillingLimits', { create: contractOn() });

// The suite reads the Free allowance from the subject, so another Free plan passes it too.
billingLimitsContract('FakeBillingLimits with a 60-minute Free plan', {
  create: contractOn({ voiceMinutes: 60, textSegments: 20, transfers: 4 }),
});

// The fake's own behaviour and test controls ------------------------------------------------------------

const ORG = 'org_a';
const TX: OrgTransaction = fakeOrgTransaction(ORG);

function cad(amountMinor: number): Money {
  return { amountMinor, currency: 'CAD' };
}

const PRO: BillingLimitsPlanSeed = {
  voiceMinutes: 500,
  textSegments: 200,
  transfers: 100,
  outbound: 'all',
  overage: { perMinute: cad(18), perTextSegment: cad(2), perTransfer: cad(2) },
};

function fake(): { clock: ManualClock; limits: FakeBillingLimits } {
  const clock = new ManualClock();
  return { clock, limits: new FakeBillingLimits({ now: clock.now }) };
}

describe('FakeBillingLimits', () => {
  it("puts an organization never seeded on Free, its cycle starting when it's first read (14.5 `free`)", async () => {
    const { limits } = fake();
    expect(await limits.effect(TX)).toEqual({
      state: 'free',
      suspended: false,
      limits: 'free',
      callLimitSeconds: FAKE_BILLING_LIMITS_FREE_PLAN.callLimitSeconds,
      overageAllowed: false,
      outbound: 'off',
      graceEndsAt: null,
      paidUntil: null,
      cycleStart: new Date('2026-12-09T15:00:00Z'),
      cycleEnd: new Date('2027-01-09T15:00:00Z'),
    });
    expect((await limits.counters(TX)).includedSeconds).toBe(FAKE_BILLING_LIMITS_FREE_PLAN.voiceMinutes * 60);
    expect(await limits.checkInbound(TX, { paidBy: 'deployment' })).toEqual({ allowed: true, secondsLeft: 1800 });
  });

  it('gives a Free plan passed in its own call limit, 30 minutes when it sets none, and refuses a limit of zero (IN-6; review item 47)', async () => {
    const short = new FakeBillingLimits({ freePlan: { ...FAKE_BILLING_LIMITS_FREE_PLAN, callLimitSeconds: 600 } });
    expect((await short.effect(TX)).callLimitSeconds).toBe(600);
    const unset = new FakeBillingLimits({ freePlan: { voiceMinutes: 30, textSegments: 10, transfers: 2 } });
    expect((await unset.effect(TX)).callLimitSeconds).toBe(PLAN_CALL_LIMIT_SECONDS);
    expect(
      () => new FakeBillingLimits({ freePlan: { ...FAKE_BILLING_LIMITS_FREE_PLAN, callLimitSeconds: 0 } }),
    ).toThrow(TypeError);
    expect(() =>
      new FakeBillingLimits().seedAccount(ORG, { state: 'active', plan: { ...PRO, callLimitSeconds: 0 } }),
    ).toThrow(TypeError);
  });

  it('without a clock, stands still at 2026-01-01T00:00:00Z, so runs are deterministic (README "Fakes"; FakeBillingLimitsOptions.now)', async () => {
    const limits = new FakeBillingLimits();
    limits.seedAccount(ORG, { state: 'past_due', plan: PRO });
    // Real time passes before the reads; the fake's clock doesn't, so the organization first read
    // below starts its cycle at the same instant as the seed.
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    expect(await limits.effect(TX)).toMatchObject({
      graceEndsAt: new Date('2026-01-08T00:00:00Z'),
      cycleStart: new Date('2026-01-01T00:00:00Z'),
      cycleEnd: new Date('2026-02-01T00:00:00Z'),
    });
    expect(await limits.effect(fakeOrgTransaction('org_b'))).toMatchObject({
      state: 'free',
      cycleStart: new Date('2026-01-01T00:00:00Z'),
      cycleEnd: new Date('2026-02-01T00:00:00Z'),
    });
  });

  it("opens the next monthly cycle at the end of each, with its counters at zero, standing in for W1-LIM's roll-over job (BL-6; BillingLimits.rollCycle)", async () => {
    const { clock, limits } = fake();
    limits.seedAccount(ORG, {
      state: 'active',
      plan: PRO,
      cycleStart: new Date('2026-11-15T17:00:00Z'),
      cycleEnd: new Date('2026-12-15T17:00:00Z'),
      used: { allowanceSeconds: 1000, textSegments: 4, transfers: 1 },
    });
    clock.set('2026-12-15T16:59:59Z');
    expect((await limits.counters(TX)).allowanceSeconds).toBe(1000);
    clock.set('2026-12-15T17:00:00Z');
    expect(await limits.counters(TX)).toMatchObject({
      cycleStart: new Date('2026-12-15T17:00:00Z'),
      cycleEnd: new Date('2027-01-15T17:00:00Z'),
      allowanceSeconds: 0,
      textSegments: 0,
      transfers: 0,
    });
    clock.set('2027-03-20T00:00:00Z');
    expect(await limits.counters(TX)).toMatchObject({
      cycleStart: new Date('2027-03-15T17:00:00Z'),
      cycleEnd: new Date('2027-04-15T17:00:00Z'),
    });
  });

  it("keeps a cycle's day of the month, or the month's last day, without drifting (BL-6)", async () => {
    const { clock, limits } = fake();
    clock.set('2027-01-20T00:00:00Z');
    limits.seedAccount(ORG, {
      state: 'active',
      plan: PRO,
      cycleStart: new Date('2026-12-31T05:00:00Z'),
      cycleEnd: new Date('2027-01-31T05:00:00Z'),
    });
    clock.set('2027-02-10T00:00:00Z');
    expect((await limits.counters(TX)).cycleEnd).toEqual(new Date('2027-02-28T05:00:00Z'));
    clock.set('2027-03-10T00:00:00Z');
    expect((await limits.counters(TX)).cycleEnd).toEqual(new Date('2027-03-31T05:00:00Z'));
  });

  it('keeps calls in progress across the end of a cycle and counts them in the cycle they end in', async () => {
    const { clock, limits } = fake();
    limits.seedAccount(ORG, {
      state: 'active',
      plan: PRO,
      cycleStart: new Date('2026-11-15T17:00:00Z'),
      cycleEnd: new Date('2026-12-15T17:00:00Z'),
    });
    clock.set('2026-12-15T16:58:00Z');
    expect(
      await limits.reserveOutbound(TX, {
        callId: 'call_1',
        taskId: 'task_1',
        purpose: 'reminder',
        paidBy: 'deployment',
      }),
    ).toEqual({ reserved: true, seconds: 300 });
    clock.set('2026-12-15T17:01:00Z');
    expect((await limits.counters(TX)).heldOutboundSeconds).toBe(300);
    await limits.countCall(TX, {
      callId: 'call_1',
      direction: 'outbound',
      paidBy: 'deployment',
      answered: true,
      rejected: false,
      billedSeconds: 180,
      transfersConnected: 0,
    });
    expect(await limits.counters(TX)).toMatchObject({
      cycleStart: new Date('2026-12-15T17:00:00Z'),
      allowanceSeconds: 180,
      outboundSeconds: 180,
      heldOutboundSeconds: 0,
    });
  });

  it("holds an organization's cycle past its end until released, as before the roll-over job runs, where a reservation refused for the minutes is tried again shortly, never at the past end (holdCycle; QUESTIONS.md Q126, Q159)", async () => {
    const { clock, limits } = fake();
    const reserve = (callId: string) =>
      limits.reserveOutbound(TX, { callId, taskId: `task_${callId}`, purpose: 'reminder', paidBy: 'deployment' });
    // Held before the seed, and kept across seedAccount and updateAccount. Outbound's share is used up.
    limits.holdCycle(ORG);
    limits.seedAccount(ORG, {
      state: 'active',
      plan: PRO,
      cycleStart: new Date('2026-11-15T17:00:00Z'),
      cycleEnd: new Date('2026-12-15T17:00:00Z'),
      used: { allowanceSeconds: 15000, outboundSeconds: 15000 },
    });
    limits.updateAccount(ORG, { cap: cad(1800) });
    clock.set('2026-12-20T00:00:00Z');
    expect(await limits.counters(TX)).toMatchObject({
      cycleEnd: new Date('2026-12-15T17:00:00Z'),
      outboundSeconds: 15000,
    });
    expect(await reserve('call_1')).toEqual({
      reserved: false,
      reason: 'outbound_minutes_cap',
      nextAttemptAt: new Date(Date.parse('2026-12-20T00:00:00Z') + REFERENCE_MAY_CALL_SHORT_DELAYS_MS.CALLS_AT_ONCE),
    });
    // Released, as when the roll-over job runs late: the next read opens the cycle the clock falls in.
    limits.holdCycle(ORG, false);
    expect(await limits.counters(TX)).toMatchObject({
      cycleStart: new Date('2026-12-15T17:00:00Z'),
      cycleEnd: new Date('2027-01-15T17:00:00Z'),
      outboundSeconds: 0,
    });
    expect(await reserve('call_2')).toEqual({ reserved: true, seconds: 300 });
  });

  it('fills in a seed: a cycle from now for a month, no cap, grace from now on past_due, nothing counted', async () => {
    const { limits } = fake();
    limits.seedAccount(ORG, { state: 'past_due', plan: PRO });
    expect(await limits.effect(TX)).toMatchObject({
      limits: 'plan',
      outbound: 'paused',
      graceEndsAt: new Date('2026-12-16T15:00:00Z'),
      cycleStart: new Date('2026-12-09T15:00:00Z'),
      cycleEnd: new Date('2027-01-09T15:00:00Z'),
    });
    expect(await limits.counters(TX)).toMatchObject({ allowanceSeconds: 0, overageSeconds: 0, transfers: 0 });
    expect(await limits.checkInbound(TX, { paidBy: 'deployment' })).toEqual({ allowed: true, secondsLeft: null });
  });

  it('refuses a seed it cannot use with a TypeError', () => {
    const { limits } = fake();
    const bad: Array<() => void> = [
      () => limits.seedAccount(ORG, { state: 'trial' as never, plan: PRO }),
      () => limits.seedAccount(ORG, { state: 'active' }),
      () => limits.seedAccount(ORG, { state: 'canceled', plan: null }),
      () =>
        limits.seedAccount(ORG, {
          state: 'active',
          plan: PRO,
          cycleStart: new Date('2026-12-01T00:00:00Z'),
          cycleEnd: new Date('2026-12-01T00:00:00Z'),
        }),
      () => limits.seedAccount(ORG, { state: 'active', plan: PRO, cycleStart: new Date(Number.NaN) }),
      () => limits.seedAccount(ORG, { state: 'active', plan: PRO, used: { allowanceSeconds: -1 } }),
      () => limits.seedAccount(ORG, { state: 'active', plan: PRO, used: { overageSeconds: 1.5 } }),
      () => limits.seedAccount(ORG, { state: 'active', plan: PRO, cap: { amountMinor: 1000, currency: 'USD' } }),
      () => limits.seedAccount(ORG, { state: 'active', plan: PRO, cap: cad(-1) }),
      () => limits.seedAccount(ORG, { state: 'active', plan: { ...PRO, voiceMinutes: -5 } }),
      () => limits.seedAccount(ORG, { state: 'active', plan: { ...PRO, outbound: 'paused' as never } }),
      () => limits.seedAccount(ORG, { state: 'past_due', plan: PRO, pastDueSince: new Date(Number.NaN) }),
    ];
    for (const seed of bad) expect(seed).toThrow(TypeError);
    expect(() => new FakeBillingLimits({ freePlan: { voiceMinutes: -1, textSegments: 0, transfers: 0 } })).toThrow(
      TypeError,
    );
  });

  it('updateAccount changes the account as a webhook would, keeping the cycle, counters and calls in progress', async () => {
    const { clock, limits } = fake();
    limits.seedAccount(ORG, { state: 'active', plan: PRO, used: { allowanceSeconds: 600 } });
    await limits.reserveOutbound(TX, { callId: 'call_1', taskId: 'task_1', purpose: 'reminder', paidBy: 'deployment' });
    const counters = await limits.counters(TX);
    clock.set('2026-12-10T15:00:00Z');
    limits.updateAccount(ORG, { state: 'past_due' });
    expect(await limits.effect(TX)).toMatchObject({
      state: 'past_due',
      outbound: 'paused',
      graceEndsAt: new Date('2026-12-17T15:00:00Z'),
    });
    expect(await limits.counters(TX)).toEqual(counters);
    expect(limits.callsInProgress(ORG)).toHaveLength(1);
    limits.updateAccount(ORG, { state: 'active', cap: cad(1800) });
    expect(await limits.effect(TX)).toMatchObject({ state: 'active', outbound: 'all', graceEndsAt: null });
    expect(await limits.checkInbound(TX, { paidBy: 'deployment' })).toEqual({
      allowed: true,
      secondsLeft: 30000 - 600 - 300 + 6000,
    });
    limits.updateAccount(ORG, { suspended: true });
    expect(await limits.checkInbound(TX, { paidBy: 'deployment' })).toEqual({ allowed: false, reason: 'suspended' });
    expect(() => limits.updateAccount(ORG, { plan: null })).toThrow(TypeError);
  });

  it('updateAccount to canceled keeps the paid plan until the end of the current cycle (14.5)', async () => {
    const { clock, limits } = fake();
    limits.seedAccount(ORG, {
      state: 'active',
      plan: PRO,
      cycleStart: new Date('2026-11-15T17:00:00Z'),
      cycleEnd: new Date('2026-12-15T17:00:00Z'),
    });
    clock.set('2026-12-20T00:00:00Z');
    limits.updateAccount(ORG, { state: 'canceled' });
    clock.set('2027-01-15T16:59:59Z');
    expect(await limits.effect(TX)).toMatchObject({ state: 'canceled', limits: 'plan', outbound: 'all' });
    clock.set('2027-01-15T17:00:00Z');
    expect(await limits.effect(TX)).toMatchObject({ state: 'canceled', limits: 'free', outbound: 'off' });
    expect((await limits.counters(TX)).includedSeconds).toBe(FAKE_BILLING_LIMITS_FREE_PLAN.voiceMinutes * 60);
  });

  it('reads back each call in progress with its reservation and latest reading, rounded up to the second (copies)', async () => {
    const { limits } = fake();
    limits.seedAccount(ORG, { state: 'active', plan: PRO });
    await limits.reserveOutbound(TX, { callId: 'call_1', taskId: 'task_1', purpose: 'reminder', paidBy: 'org' });
    await limits.clock(TX, { callId: 'call_1', direction: 'outbound', paidBy: 'org', connectedSeconds: 12.2 });
    await limits.clock(TX, { callId: 'call_2', direction: 'inbound', paidBy: 'deployment', connectedSeconds: 40 });
    await limits.clock(TX, { callId: 'call_2', direction: 'inbound', paidBy: 'deployment', connectedSeconds: 30 });
    const calls = limits.callsInProgress(ORG);
    expect(calls).toEqual([
      { callId: 'call_1', direction: 'outbound', paidBy: 'org', reservedSeconds: 300, connectedSeconds: 13 },
      { callId: 'call_2', direction: 'inbound', paidBy: 'deployment', reservedSeconds: 0, connectedSeconds: 40 },
    ]);
    const first = calls[0];
    if (first !== undefined) first.connectedSeconds = 999;
    expect(limits.callsInProgress(ORG)[0]?.connectedSeconds).toBe(13);
    expect(limits.callsInProgress('org_b')).toEqual([]);
  });

  it('answers 0 on the clock of a call already in progress once the organization is suspended (BillingLimits.clock)', async () => {
    const { limits } = fake();
    limits.seedAccount(ORG, { state: 'active', plan: PRO });
    expect(
      await limits.clock(TX, { callId: 'call_1', direction: 'inbound', paidBy: 'deployment', connectedSeconds: 10 }),
    ).toEqual({ secondsLeft: null });
    limits.updateAccount(ORG, { suspended: true });
    expect(
      await limits.clock(TX, { callId: 'call_1', direction: 'inbound', paidBy: 'deployment', connectedSeconds: 20 }),
    ).toEqual({ secondsLeft: 0 });
  });

  it('refuses counts and readings that are not whole, non-negative numbers with a TypeError', async () => {
    const { limits } = fake();
    limits.seedAccount(ORG, { state: 'active', plan: PRO });
    const call = {
      callId: 'call_1',
      direction: 'inbound',
      paidBy: 'deployment',
      answered: true,
      rejected: false,
      billedSeconds: 60,
      transfersConnected: 0,
    } as const;
    await expect(limits.countCall(TX, { ...call, billedSeconds: 1.5 })).rejects.toThrow(TypeError);
    await expect(limits.countCall(TX, { ...call, billedSeconds: -1 })).rejects.toThrow(TypeError);
    await expect(limits.countCall(TX, { ...call, transfersConnected: -1 })).rejects.toThrow(TypeError);
    await expect(
      limits.countTextSegments(TX, { carrierMessageId: 'msg_1', segments: -2, paidBy: 'deployment' }),
    ).rejects.toThrow(TypeError);
    for (const connectedSeconds of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        limits.clock(TX, { callId: 'call_2', direction: 'inbound', paidBy: 'deployment', connectedSeconds }),
      ).rejects.toThrow(TypeError);
    }
    expect(await limits.counters(TX)).toMatchObject({ allowanceSeconds: 0, textSegments: 0, transfers: 0 });
    expect(await limits.countCall(TX, call)).toMatchObject({ allowanceSeconds: 60, free: null });
  });

  it("keeps each fake to itself: one fake never sees another's accounts", async () => {
    const a = fake();
    const b = fake();
    a.limits.seedAccount(ORG, { state: 'active', plan: PRO, suspended: true });
    expect(await b.limits.effect(TX)).toMatchObject({ state: 'free', suspended: false });
  });
});

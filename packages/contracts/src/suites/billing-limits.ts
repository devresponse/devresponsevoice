// The BillingLimits contract (W1-LIM; 14.4 "What counts", 14.5 "Limits and the account's states"):
// the state table, call setup's check, the dialer's 5-minute reservation, the running clock, the
// counters, and a managed account's terms (Q253). FakeBillingLimits passes it (test/billing-limits.test.ts), and so must W1-LIM's service:
//
//   billingLimitsContract('W1-LIM', { create: () => ({ subject: service, driver, dispose }) });
//
// Each test seeds the accounts it needs, states one rule with its section, and reads the answer back
// through the interface. Plans follow 14.3's draft catalog. The Free plan's allowance is the catalog's
// (data, not a number of this suite): tests that need it read it from a `free` account's counters.
// Cycle roll-over is BillingLimits.rollCycle, which W1-LIM's job runs (Q236), and no job runs here:
// the subject reads the cycle a test seeded, also past its end, until a test calls rollCycle
// (BillingLimitsDriver.seedAccount; Q159). Only the rollCycle tests, the test of a yearly plan and the
// test of a reservation refused in that gap read counters after a cycle ends (Q126, Q157). Two tests reserve at the same time, as W2-DIAL's workers do: the
// driver runs each call in its own transaction and never queues them (TransactionDriver), which each
// test checks first (expectConcurrentTransactions), so they test the service's own lock (Q117, Q127).

import { describe, expect, it } from '@devresponse/voice-testing';
import type { CallId, Direction, Money, OrgId, OrgTransaction, PaidBy } from '../common.ts';
import {
  BILLING_LIMITS,
  BILLING_METERING,
  OUTBOUND_CAPS,
  OUTBOUND_DIALING,
  PLAN_CALL_LIMIT_SECONDS,
} from '../constants.ts';
import type {
  AllowanceUseCheck,
  AllowanceUseInput,
  BillingAccountEffect,
  BillingCycleCounters,
  BillingLimits,
  BillingOutboundAccess,
  CountableCallUsage,
  CountedCallUsage,
  InboundLimitCheck,
  ManagedTerms,
  ManagedTermsChanges,
  OutboundReservation,
  OutboundReservationRefusal,
} from '../domains/billing-limits.ts';
import { type DomainErrorCode, isDomainError } from '../domains/errors.ts';
import type { OutboundPurpose } from '../tools.ts';
import type { BillingAccountState } from '../vendors/billing-provider.ts';
import {
  type CreateInstance,
  expectConcurrentTransactions,
  type SuiteInstance,
  type TransactionDriver,
} from './instance.ts';

/**
 * A plan's allowances, outbound and prices past the allowance, as the account's price version
 * carries them (14.3), or the operator's allowances on a managed account (14.7 "managed allowances").
 */
export interface BillingLimitsPlanSeed {
  /** Included voice minutes per cycle (14.3 "Voice minutes"). */
  voiceMinutes: number;
  /** Included text segments per cycle (14.3). */
  textSegments: number;
  /** Included connected transfers per cycle (14.3 "Call transfers"). */
  transfers: number;
  /**
   * How many numbers the organization may hold (14.3 "Phone numbers"): what a managed account's terms
   * show (ManagedAllowances.phoneNumbers). The limits don't count numbers. Left out: 0.
   */
  phoneNumbers?: number;
  /** 14.3 "Outbound": `paused` is a state's effect (14.5), never a plan's. */
  outbound: Exclude<BillingOutboundAccess, 'paused'>;
  /**
   * Unit prices past the allowance (14.3 "Past the allowance"), in the cap's currency; null where the
   * plan refuses usage past it (Free) or bills it by hand (Enterprise).
   */
  overage: { perMinute: Money; perTextSegment: Money; perTransfer: Money } | null;
  /**
   * The longest one call may last (IN-6), in seconds: the catalog plan's `call_limit_seconds`, or the
   * one the operator set on a managed account. Left out, PLAN_CALL_LIMIT_SECONDS applies (review item
   * 47; BillingAccountEffect.callLimitSeconds).
   */
  callLimitSeconds?: number;
}

/**
 * An organization's billing account (14.7 `billing_accounts`) and its current cycle's row (8
 * `billing_periods`), as the provider's webhooks, the operator and earlier usage left them.
 */
export interface BillingLimitsAccountSeed {
  state: BillingAccountState;
  /**
   * The paid plan (`active`, `past_due`, `canceled`) or the operator's allowances (`managed`). Null on
   * `free`, where the catalog's Free plan applies.
   */
  plan: BillingLimitsPlanSeed | null;
  /** The current allowance cycle (BL-6). */
  cycleStart: Date;
  cycleEnd: Date;
  /** The organization's monthly spending cap on overage (BL-8); null for none. */
  cap: Money | null;
  /** `past_due`: when the payment failed; its 7 days of grace run from then (14.5). Null in other states. */
  pastDueSince: Date | null;
  /**
   * `canceled`: when the period the customer paid the provider for ends, the `endsAt` of its
   * `subscription.canceled` event, up to a year away on a yearly plan (BillingAccountEffect.paidUntil;
   * QUESTIONS.md Q235). Null in other states.
   */
  paidUntil: Date | null;
  /**
   * `managed`: whether the operator lets calls, inbound and outbound, go past the allowance
   * (BillingAccountEffect.overageAllowed: one flag for both directions; QUESTIONS.md Q128). False
   * elsewhere.
   */
  overageAllowed: boolean;
  /** Suspended in Voice, by the operator or by the kit (BillingAccountEffect.suspended; QUESTIONS.md Q255). */
  suspended: boolean;
  /** What the cycle has counted so far (14.4; BillingCycleCounters), with no call in progress. */
  used: Pick<
    BillingCycleCounters,
    | 'allowanceSeconds'
    | 'overageSeconds'
    | 'ownKeySeconds'
    | 'outboundSeconds'
    | 'textSegments'
    | 'ownKeyTextSegments'
    | 'transfers'
  >;
}

/**
 * What billingLimitsContract needs beyond BillingLimits, bound to the subject. Each method may return
 * a promise, which the suite awaits.
 */
export interface BillingLimitsDriver extends TransactionDriver {
  /** Sets the subject's clock to `at`. Each test sets it first, then only moves it forward. */
  setNow(at: Date): unknown;
  /**
   * Writes the organization's account and cycle (14.7; 8 `billing_periods`) before the subject reads
   * them. No job rolls the cycle over during the suite: the subject reads and counts into this cycle
   * also past its end, until the suite calls rollCycle (BillingLimits; QUESTIONS.md Q159, Q236). A
   * subject that also stands in for the job is held from it here, as FakeBillingLimits is with its
   * holdCycle.
   */
  seedAccount(orgId: OrgId, seed: BillingLimitsAccountSeed): unknown;
}

/** How billingLimitsContract reaches the service under test. */
export interface BillingLimitsContractOptions {
  /** A fresh service with no accounts, and its driver, for each test; `dispose` runs after the test. */
  create: CreateInstance<BillingLimits, BillingLimitsDriver>;
}

type Instance = SuiteInstance<BillingLimits, BillingLimitsDriver>;

// Fixtures ------------------------------------------------------------------------------------------

const ORG_A = 'org_limits_contract_a';
const ORG_B = 'org_limits_contract_b';
const ORG_C = 'org_limits_contract_c';
/** An organization seeded `free` to read the catalog's Free allowance. */
const ORG_FREE = 'org_limits_contract_free';

/** Wednesday 9 December 2026, 15:00 UTC: in the cycle below. */
const NOW = new Date('2026-12-09T15:00:00Z');
/** A monthly cycle from the 15th (BL-6). */
const CYCLE_START = new Date('2026-11-15T17:00:00Z');
const CYCLE_END = new Date('2026-12-15T17:00:00Z');

const SECOND_MS = 1_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const GRACE_MS = BILLING_LIMITS.PAST_DUE_GRACE_DAYS * DAY_MS;
/**
 * The longest short delay a refused reservation may answer: 15 minutes, as mayCall's
 * (OutboundReservation.nextAttemptAt; MayCall step 6; QUESTIONS.md Q157).
 */
const SHORT_DELAY_MAX_MS = 15 * 60 * SECOND_MS;
/** The dialer's reservation: 5 minutes (14.5). */
const RESERVED = OUTBOUND_DIALING.RESERVED_SECONDS;
/** Outbound's share of the included minutes (14.4). */
const SHARE = OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO;
const UNDER = BILLING_METERING.FREE_CALL_UNDER_SECONDS;

function cad(amountMinor: number): Money {
  return { amountMinor, currency: 'CAD' };
}

/** 14.3 Starter's price for a text segment or a transfer past the allowance: $0.02. */
const STARTER_SEGMENT_PRICE = cad(2);

/** 14.3 Starter: 150 minutes, callbacks and reminders, $0.20 a minute and $0.02 a segment or transfer past them. */
const STARTER: BillingLimitsPlanSeed = {
  voiceMinutes: 150,
  textSegments: 50,
  transfers: 20,
  outbound: 'callbacks_and_reminders',
  overage: { perMinute: cad(20), perTextSegment: STARTER_SEGMENT_PRICE, perTransfer: STARTER_SEGMENT_PRICE },
};

/** 14.3 Pro: 500 minutes, every purpose, $0.18 a minute past them. */
const PRO: BillingLimitsPlanSeed = {
  voiceMinutes: 500,
  textSegments: 200,
  transfers: 100,
  outbound: 'all',
  overage: { perMinute: cad(18), perTextSegment: cad(2), perTransfer: cad(2) },
};

/** A plan that refuses usage past its 150 minutes, as Free does (14.3), with every purpose. */
const NO_OVERAGE: BillingLimitsPlanSeed = {
  voiceMinutes: 150,
  textSegments: 50,
  transfers: 20,
  outbound: 'all',
  overage: null,
};

/** An operator's allowances (14.7), invoiced by hand (14.3 Enterprise). */
const MANAGED: BillingLimitsPlanSeed = {
  voiceMinutes: 1000,
  textSegments: 500,
  transfers: 100,
  phoneNumbers: 3,
  outbound: 'all',
  overage: null,
};

/** MANAGED's terms as BillingLimits.managedTerms answers them, with no call limit set. */
const MANAGED_TERMS: ManagedTerms = {
  allowances: { voiceMinutes: 1000, textSegments: 500, transfers: 100, phoneNumbers: 3 },
  callLimitSeconds: null,
  outboundAllowed: true,
};

type AccountChanges = Partial<Omit<BillingLimitsAccountSeed, 'used'>> & {
  used?: Partial<BillingLimitsAccountSeed['used']>;
};

/** An `active` Pro account in the cycle above, with nothing counted, and these changes. */
function account(changes: AccountChanges = {}): BillingLimitsAccountSeed {
  const { used, ...rest } = changes;
  return {
    state: 'active',
    plan: PRO,
    cycleStart: CYCLE_START,
    cycleEnd: CYCLE_END,
    cap: null,
    pastDueSince: null,
    // A canceled account in these tests is on a monthly plan unless the test gives another date.
    paidUntil: rest.state === 'canceled' ? CYCLE_END : null,
    overageAllowed: false,
    suspended: false,
    ...rest,
    used: {
      allowanceSeconds: 0,
      overageSeconds: 0,
      ownKeySeconds: 0,
      outboundSeconds: 0,
      textSegments: 0,
      ownKeyTextSegments: 0,
      transfers: 0,
      ...used,
    },
  };
}

/** A call's final usage: an inbound call of 10 minutes on the deployment's keys, unless changed. */
function usage(callId: CallId, changes: Partial<CountableCallUsage> = {}): CountableCallUsage {
  return {
    callId,
    direction: 'inbound',
    paidBy: 'deployment',
    answered: true,
    rejected: false,
    billedSeconds: 600,
    transfersConnected: 0,
    ...changes,
  };
}

function counted(callId: CallId, changes: Partial<CountedCallUsage> = {}): CountedCallUsage {
  return { callId, allowanceSeconds: 0, overageSeconds: 0, ownKeySeconds: 0, transfers: 0, free: null, ...changes };
}

function refusedReservation(reason: OutboundReservationRefusal, nextAttemptAt: Date | null): OutboundReservation {
  return { reserved: false, reason, nextAttemptAt };
}

/**
 * Asserts a reservation refused for `reason` whose next time to try is a short delay after `now`:
 * more than zero and at most SHORT_DELAY_MAX_MS (OutboundReservation.nextAttemptAt; QUESTIONS.md Q157).
 */
function expectShortDelay(answer: OutboundReservation, reason: OutboundReservationRefusal, now: Date): void {
  expect(answer.reserved ? null : answer.reason).toBe(reason);
  const next = answer.reserved ? null : answer.nextAttemptAt;
  expect(next).toBeInstanceOf(Date);
  if (next instanceof Date) {
    expect(next.getTime()).toBeGreaterThan(now.getTime());
    expect(next.getTime()).toBeLessThanOrEqual(now.getTime() + SHORT_DELAY_MAX_MS);
  }
}

const RESERVATION: OutboundReservation = { reserved: true, seconds: RESERVED };

/** One test's subject and driver, with each call made in its organization's transaction. */
class LimitsCase {
  readonly #instance: Instance;

  constructor(instance: Instance) {
    this.#instance = instance;
  }

  async setNow(at: Date): Promise<void> {
    await this.#instance.driver.setNow(at);
  }

  async seed(orgId: OrgId, changes: AccountChanges = {}): Promise<void> {
    await this.#instance.driver.seedAccount(orgId, account(changes));
  }

  #run<T>(orgId: OrgId, work: (subject: BillingLimits, tx: OrgTransaction) => Promise<T>): Promise<T> {
    return this.#instance.driver.inTransaction(orgId, (tx) => work(this.#instance.subject, tx));
  }

  /** Fails unless the driver runs calls made at the same time at the same time (TransactionDriver). */
  async driverRunsCallsAtOnce(orgId: OrgId): Promise<void> {
    await expectConcurrentTransactions(this.#instance.driver, orgId);
  }

  effect(orgId: OrgId): Promise<BillingAccountEffect> {
    return this.#run(orgId, (s, tx) => s.effect(tx));
  }

  counters(orgId: OrgId): Promise<BillingCycleCounters> {
    return this.#run(orgId, (s, tx) => s.counters(tx));
  }

  inbound(orgId: OrgId, paidBy: PaidBy = 'deployment'): Promise<InboundLimitCheck> {
    return this.#run(orgId, (s, tx) => s.checkInbound(tx, { paidBy }));
  }

  reserve(
    orgId: OrgId,
    callId: CallId,
    purpose: OutboundPurpose = 'reminder',
    paidBy: PaidBy = 'deployment',
  ): Promise<OutboundReservation> {
    return this.#run(orgId, (s, tx) => s.reserveOutbound(tx, { callId, taskId: `task_${callId}`, purpose, paidBy }));
  }

  /** The clock's answer: secondsLeft. */
  async clock(
    orgId: OrgId,
    callId: CallId,
    direction: Direction,
    connectedSeconds: number,
    paidBy: PaidBy = 'deployment',
  ): Promise<number | null> {
    const reading = await this.#run(orgId, (s, tx) => s.clock(tx, { callId, direction, paidBy, connectedSeconds }));
    return reading.secondsLeft;
  }

  count(orgId: OrgId, callUsage: CountableCallUsage): Promise<CountedCallUsage> {
    return this.#run(orgId, (s, tx) => s.countCall(tx, callUsage));
  }

  use(orgId: OrgId, input: AllowanceUseInput): Promise<AllowanceUseCheck> {
    return this.#run(orgId, (s, tx) => s.checkUse(tx, input));
  }

  roll(orgId: OrgId): Promise<BillingCycleCounters> {
    return this.#run(orgId, (s, tx) => s.rollCycle(tx));
  }

  texts(orgId: OrgId, carrierMessageId: string, segments: number, paidBy: PaidBy = 'deployment'): Promise<void> {
    return this.#run(orgId, (s, tx) => s.countTextSegments(tx, { carrierMessageId, segments, paidBy }));
  }

  terms(orgId: OrgId): Promise<ManagedTerms | null> {
    return this.#run(orgId, (s, tx) => s.managedTerms(tx));
  }

  changeTerms(orgId: OrgId, changes: ManagedTermsChanges): Promise<ManagedTerms> {
    return this.#run(orgId, (s, tx) => s.changeManagedTerms(tx, changes));
  }

  /** The DomainError code changeManagedTerms refused with, or `answered` when it changed the terms. */
  async termsRefusal(orgId: OrgId, changes: ManagedTermsChanges): Promise<DomainErrorCode | 'answered'> {
    try {
      await this.changeTerms(orgId, changes);
      return 'answered';
    } catch (error) {
      if (isDomainError(error)) return error.code;
      throw error;
    }
  }

  /** The catalog's Free allowance in seconds, read from a `free` account (14.3, 14.5). */
  async freeSeconds(): Promise<number> {
    await this.seed(ORG_FREE, { state: 'free', plan: null });
    const seconds = (await this.counters(ORG_FREE)).includedSeconds;
    // The suite's Free-limit tests need room for a short call; 14.3's draft has 30 minutes.
    expect(seconds).toBeGreaterThan(2 * RESERVED);
    return seconds;
  }
}

export function billingLimitsContract(subject: string, options: BillingLimitsContractOptions): void {
  /** One test with a fresh instance, its clock at NOW, disposed of after it. */
  const test = (title: string, body: (c: LimitsCase) => Promise<void>): void => {
    it(title, async () => {
      const instance = await options.create();
      try {
        await instance.driver.setNow(NOW);
        await body(new LimitsCase(instance));
      } finally {
        await instance.dispose?.();
      }
    });
  };

  describe(`BillingLimits contract: ${subject}`, () => {
    describe('effect: the account state table (14.5)', () => {
      test('free: Free limits, nothing past the allowance, outbound off (14.5 `free`)', async (c) => {
        await c.seed(ORG_A, { state: 'free', plan: null });
        const effect = await c.effect(ORG_A);
        // The Free plan's call limit is catalog data, so any whole number of seconds will do here.
        expect(Number.isInteger(effect.callLimitSeconds) && effect.callLimitSeconds > 0).toBe(true);
        expect(effect).toEqual({
          state: 'free',
          suspended: false,
          limits: 'free',
          callLimitSeconds: effect.callLimitSeconds,
          overageAllowed: false,
          outbound: 'off',
          graceEndsAt: null,
          paidUntil: null,
          cycleStart: CYCLE_START,
          cycleEnd: CYCLE_END,
        });
      });

      test("managed: the operator's allowances, overage only where the operator set it, outbound as set (14.5 `managed`; 14.7)", async (c) => {
        await c.seed(ORG_A, { state: 'managed', plan: MANAGED });
        await c.seed(ORG_B, {
          state: 'managed',
          plan: { ...MANAGED, outbound: 'callbacks_and_reminders' },
          overageAllowed: true,
        });
        await c.seed(ORG_C, { state: 'managed', plan: { ...MANAGED, outbound: 'off' } });
        const managed = { state: 'managed', suspended: false, limits: 'managed', graceEndsAt: null, paidUntil: null };
        expect(await c.effect(ORG_A)).toEqual({
          ...managed,
          callLimitSeconds: PLAN_CALL_LIMIT_SECONDS,
          overageAllowed: false,
          outbound: 'all',
          cycleStart: CYCLE_START,
          cycleEnd: CYCLE_END,
        });
        expect(await c.effect(ORG_B)).toMatchObject({ overageAllowed: true, outbound: 'callbacks_and_reminders' });
        expect(await c.effect(ORG_C)).toMatchObject({ overageAllowed: false, outbound: 'off' });
        expect((await c.counters(ORG_A)).includedSeconds).toBe(MANAGED.voiceMinutes * 60);
      });

      test("active: the plan's allowances, overage where the plan prices it, the plan's outbound (14.5 `active`; 14.3)", async (c) => {
        await c.seed(ORG_A, { plan: STARTER });
        await c.seed(ORG_B, { plan: PRO });
        await c.seed(ORG_C, { plan: NO_OVERAGE });
        expect(await c.effect(ORG_A)).toEqual({
          state: 'active',
          suspended: false,
          limits: 'plan',
          callLimitSeconds: PLAN_CALL_LIMIT_SECONDS,
          overageAllowed: true,
          outbound: 'callbacks_and_reminders',
          graceEndsAt: null,
          paidUntil: null,
          cycleStart: CYCLE_START,
          cycleEnd: CYCLE_END,
        });
        expect(await c.effect(ORG_B)).toMatchObject({ limits: 'plan', overageAllowed: true, outbound: 'all' });
        expect(await c.effect(ORG_C)).toMatchObject({ limits: 'plan', overageAllowed: false, outbound: 'all' });
        expect((await c.counters(ORG_A)).includedSeconds).toBe(STARTER.voiceMinutes * 60);
        expect((await c.counters(ORG_B)).includedSeconds).toBe(PRO.voiceMinutes * 60);
      });

      test('past_due: outbound paused at once, inbound on the plan for 7 days (14.5 `past_due`)', async (c) => {
        const since = new Date(NOW.getTime() - 2 * DAY_MS);
        await c.seed(ORG_A, { state: 'past_due', pastDueSince: since });
        expect(await c.effect(ORG_A)).toEqual({
          state: 'past_due',
          suspended: false,
          limits: 'plan',
          callLimitSeconds: PLAN_CALL_LIMIT_SECONDS,
          overageAllowed: true,
          outbound: 'paused',
          graceEndsAt: new Date(since.getTime() + GRACE_MS),
          paidUntil: null,
          cycleStart: CYCLE_START,
          cycleEnd: CYCLE_END,
        });
        expect((await c.counters(ORG_A)).includedSeconds).toBe(PRO.voiceMinutes * 60);
      });

      test('past_due: after 7 days, Free limits, with outbound still paused (14.5 "After 7 days: Free limits")', async (c) => {
        const free = await c.freeSeconds();
        const since = new Date(NOW.getTime() - 2 * DAY_MS);
        const graceEndsAt = new Date(since.getTime() + GRACE_MS);
        await c.seed(ORG_A, { state: 'past_due', pastDueSince: since });
        await c.setNow(new Date(graceEndsAt.getTime() - 1));
        expect(await c.effect(ORG_A)).toMatchObject({ limits: 'plan', overageAllowed: true, outbound: 'paused' });
        await c.setNow(graceEndsAt);
        expect(await c.effect(ORG_A)).toMatchObject({
          state: 'past_due',
          limits: 'free',
          overageAllowed: false,
          outbound: 'paused',
          graceEndsAt,
          paidUntil: null,
        });
        expect((await c.counters(ORG_A)).includedSeconds).toBe(free);
      });

      test('canceled on a monthly plan: the paid plan until the paid period ends with the cycle, then Free limits and no outbound (14.5 `canceled`)', async (c) => {
        await c.seed(ORG_A, { state: 'canceled', paidUntil: CYCLE_END });
        expect(await c.effect(ORG_A)).toEqual({
          state: 'canceled',
          suspended: false,
          limits: 'plan',
          callLimitSeconds: PLAN_CALL_LIMIT_SECONDS,
          overageAllowed: true,
          outbound: 'all',
          graceEndsAt: null,
          paidUntil: CYCLE_END,
          cycleStart: CYCLE_START,
          cycleEnd: CYCLE_END,
        });
        await c.setNow(new Date(CYCLE_END.getTime() - 1));
        expect(await c.effect(ORG_A)).toMatchObject({ limits: 'plan', overageAllowed: true, outbound: 'all' });
        await c.setNow(CYCLE_END);
        expect(await c.effect(ORG_A)).toMatchObject({ limits: 'free', overageAllowed: false, outbound: 'off' });
      });

      test("canceled on a yearly plan: the paid plan lasts until the provider's period ends, months after the allowance cycle it was canceled in, and only then come Free limits (14.5 `canceled`; QUESTIONS.md Q15, Q235)", async (c) => {
        const free = await c.freeSeconds();
        // Paid for a year, canceled in its second month: the period ends ten cycles later.
        const paidUntil = new Date('2027-10-15T17:00:00Z');
        await c.seed(ORG_A, { state: 'canceled', paidUntil });
        const paid = { limits: 'plan', overageAllowed: true, outbound: 'all', paidUntil };
        expect(await c.effect(ORG_A)).toMatchObject(paid);
        // The allowance cycle's end changes nothing, rolled over or not.
        await c.setNow(new Date(CYCLE_END.getTime() + DAY_MS));
        expect(await c.effect(ORG_A)).toMatchObject(paid);
        expect((await c.roll(ORG_A)).includedSeconds).toBe(PRO.voiceMinutes * 60);
        expect(await c.effect(ORG_A)).toMatchObject(paid);
        expect(await c.reserve(ORG_A, 'call_paid_year')).toEqual(RESERVATION);
        await c.setNow(new Date(paidUntil.getTime() - 1));
        expect(await c.effect(ORG_A)).toMatchObject(paid);
        await c.setNow(paidUntil);
        expect(await c.effect(ORG_A)).toMatchObject({
          state: 'canceled',
          limits: 'free',
          overageAllowed: false,
          outbound: 'off',
          paidUntil,
        });
        expect((await c.counters(ORG_A)).includedSeconds).toBe(free);
      });

      test("the call limit: the plan's own, also one the operator set on a managed account, and 30 minutes wherever none is set (IN-6; review item 47; QUESTIONS.md Q196)", async (c) => {
        expect(PLAN_CALL_LIMIT_SECONDS).toBe(30 * 60);
        await c.seed(ORG_A, { plan: { ...PRO, callLimitSeconds: 15 * 60 } });
        await c.seed(ORG_B, { state: 'managed', plan: { ...MANAGED, callLimitSeconds: 60 * 60 } });
        await c.seed(ORG_C, { state: 'managed', plan: MANAGED });
        expect((await c.effect(ORG_A)).callLimitSeconds).toBe(15 * 60);
        expect((await c.effect(ORG_B)).callLimitSeconds).toBe(60 * 60);
        expect((await c.effect(ORG_C)).callLimitSeconds).toBe(PLAN_CALL_LIMIT_SECONDS);
      });

      test("under Free limits the Free plan's call limit applies, whatever the paid plan set (IN-6; 14.5; review item 47)", async (c) => {
        await c.seed(ORG_FREE, { state: 'free', plan: null });
        const free = (await c.effect(ORG_FREE)).callLimitSeconds;
        const since = new Date(NOW.getTime() - 2 * DAY_MS);
        const own = free + 10 * 60;
        await c.seed(ORG_A, { state: 'past_due', pastDueSince: since, plan: { ...PRO, callLimitSeconds: own } });
        await c.seed(ORG_B, { state: 'canceled', paidUntil: CYCLE_END, plan: { ...PRO, callLimitSeconds: own } });
        expect((await c.effect(ORG_A)).callLimitSeconds).toBe(own);
        expect((await c.effect(ORG_B)).callLimitSeconds).toBe(own);
        await c.setNow(CYCLE_END);
        expect(await c.effect(ORG_A)).toMatchObject({ limits: 'free', callLimitSeconds: free });
        expect(await c.effect(ORG_B)).toMatchObject({ limits: 'free', callLimitSeconds: free });
      });

      test("suspension is reported apart from the state, whose effect it doesn't change (BillingAccountEffect; IN-7)", async (c) => {
        await c.seed(ORG_A, { suspended: true });
        expect(await c.effect(ORG_A)).toMatchObject({
          state: 'active',
          suspended: true,
          limits: 'plan',
          overageAllowed: true,
          outbound: 'all',
        });
      });

      test('effect and counters refuse nothing and change nothing (BillingLimits.effect, counters)', async (c) => {
        await c.seed(ORG_A, { used: { allowanceSeconds: 1200, outboundSeconds: 300 } });
        const effect = await c.effect(ORG_A);
        const counters = await c.counters(ORG_A);
        expect(await c.effect(ORG_A)).toEqual(effect);
        expect(await c.counters(ORG_A)).toEqual(counters);
      });
    });

    describe('counters (14.4; 8 `billing_periods`)', () => {
      test('the cycle, its included seconds and what it counted, with nothing held (BillingCycleCounters)', async (c) => {
        await c.seed(ORG_A, {
          used: {
            allowanceSeconds: 1200,
            overageSeconds: 0,
            ownKeySeconds: 300,
            outboundSeconds: 600,
            textSegments: 12,
            ownKeyTextSegments: 3,
            transfers: 2,
          },
        });
        expect(await c.counters(ORG_A)).toEqual({
          cycleStart: CYCLE_START,
          cycleEnd: CYCLE_END,
          includedSeconds: PRO.voiceMinutes * 60,
          allowanceSeconds: 1200,
          overageSeconds: 0,
          ownKeySeconds: 300,
          outboundSeconds: 600,
          heldOutboundSeconds: 0,
          textSegments: 12,
          ownKeyTextSegments: 3,
          transfers: 2,
        });
      });
    });

    describe('checkInbound: call setup (14.5 "Call setup (inbound)")', () => {
      test('allowed while allowance is left, with what is left as secondsLeft (14.5)', async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 8000 } });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 1000 });
      });

      test('refused out_of_minutes once the allowance is used up where the account may not go past it (14.5; 14.3 Free "Refused")', async (c) => {
        const free = await c.freeSeconds();
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 9000 } });
        await c.seed(ORG_B, { state: 'free', plan: null, used: { allowanceSeconds: free } });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: false, reason: 'out_of_minutes' });
        expect(await c.inbound(ORG_B)).toEqual({ allowed: false, reason: 'out_of_minutes' });
      });

      test('with overage, allowed past the allowance until the overage reaches the cap; secondsLeft counts the cap at the overage rate (14.5; BL-8)', async (c) => {
        // A $10.00 cap at $0.20 a minute: 50 minutes, 3,000 s, past the allowance.
        await c.seed(ORG_A, { plan: STARTER, cap: cad(1000), used: { allowanceSeconds: 8000 } });
        await c.seed(ORG_B, { plan: STARTER, cap: cad(1000), used: { allowanceSeconds: 9000, overageSeconds: 120 } });
        await c.seed(ORG_C, { plan: STARTER, cap: cad(1000), used: { allowanceSeconds: 9000, overageSeconds: 3000 } });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 4000 });
        expect(await c.inbound(ORG_B)).toEqual({ allowed: true, secondsLeft: 2880 });
        expect(await c.inbound(ORG_C)).toEqual({ allowed: false, reason: 'cap_reached' });
      });

      test('the cap allows whole overage minutes, as overage is rated in minutes rounded up (14.4 "Overage minutes"; BL-8)', async (c) => {
        // $10.10 at $0.20 a minute pays for 50 whole minutes: 3,000 s, not 3,030.
        await c.seed(ORG_A, { plan: STARTER, cap: cad(1010), used: { allowanceSeconds: 9000, overageSeconds: 2950 } });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 50 });
      });

      test("the cap is on all overage: the cycle's text segments and transfers past their allowance count against it (BL-8; 14.3)", async (c) => {
        // 10 segments and 5 transfers past the allowance cost $0.30: $9.70 left pays for 48 minutes.
        await c.seed(ORG_A, {
          plan: STARTER,
          cap: cad(1000),
          used: { allowanceSeconds: 9000, textSegments: 60, transfers: 25 },
        });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 2880 });
      });

      test('with overage and no cap nothing limits the call: secondsLeft is null (14.5; InboundLimitCheck)', async (c) => {
        await c.seed(ORG_A, { plan: PRO, used: { allowanceSeconds: 30000, overageSeconds: 5000 } });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: null });
      });

      test('an own-key call draws on no allowance: allowed with secondsLeft null whatever is left (BL-7)', async (c) => {
        const free = await c.freeSeconds();
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 9000 } });
        await c.seed(ORG_B, { state: 'free', plan: null, used: { allowanceSeconds: free } });
        expect(await c.inbound(ORG_A, 'org')).toEqual({ allowed: true, secondsLeft: null });
        expect(await c.inbound(ORG_B, 'org')).toEqual({ allowed: true, secondsLeft: null });
      });

      test('a suspended organization is refused first, own key or not (14.5; IN-7)', async (c) => {
        await c.seed(ORG_A, { suspended: true });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: false, reason: 'suspended' });
        expect(await c.inbound(ORG_A, 'org')).toEqual({ allowed: false, reason: 'suspended' });
      });

      test("calls in progress draw on the same balance: readings and outbound reservations count, own-key calls don't (14.5)", async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 8000 } });
        await c.clock(ORG_A, 'call_in_1', 'inbound', 300);
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 700 });
        expect(await c.reserve(ORG_A, 'call_out_1')).toEqual(RESERVATION);
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 400 });
        await c.clock(ORG_A, 'call_in_own', 'inbound', 200, 'org');
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 400 });
      });

      test('past_due after 7 days: inbound within the Free allowance, never past it (14.5 "After 7 days: Free limits")', async (c) => {
        const free = await c.freeSeconds();
        const since = new Date(NOW.getTime() - 8 * DAY_MS);
        await c.seed(ORG_A, { state: 'past_due', pastDueSince: since, used: { allowanceSeconds: free + 60 } });
        await c.seed(ORG_B, { state: 'past_due', pastDueSince: since, used: { allowanceSeconds: free - 100 } });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: false, reason: 'out_of_minutes' });
        expect(await c.inbound(ORG_B)).toEqual({ allowed: true, secondsLeft: 100 });
      });

      test('past_due within 7 days: inbound keeps the plan, overage to the cap included (14.5 "Keeps working for 7 days")', async (c) => {
        // $18.00 at $0.18 a minute: 100 minutes past the allowance.
        const since = new Date(NOW.getTime() - DAY_MS);
        await c.seed(ORG_A, {
          state: 'past_due',
          pastDueSince: since,
          cap: cad(1800),
          used: { allowanceSeconds: 30000 },
        });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 6000 });
      });

      test('canceled: inbound on the paid plan until the cycle ends (14.5 "Paid plan until the cycle ends")', async (c) => {
        await c.seed(ORG_A, { state: 'canceled', plan: NO_OVERAGE, used: { allowanceSeconds: 5000 } });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 4000 });
      });
    });

    describe('reserveOutbound: the dialer (14.5 "Dialer (outbound)")', () => {
      test('reserves 5 minutes, held until the call is counted, which settles it (14.5; 9.2)', async (c) => {
        await c.seed(ORG_A);
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(RESERVATION);
        expect(await c.counters(ORG_A)).toMatchObject({ heldOutboundSeconds: RESERVED, outboundSeconds: 0 });
        await c.count(ORG_A, usage('call_1', { direction: 'outbound', billedSeconds: 120 }));
        expect(await c.counters(ORG_A)).toMatchObject({
          heldOutboundSeconds: 0,
          outboundSeconds: 120,
          allowanceSeconds: 120,
        });
      });

      test('reserving again for the same call answers the same reservation and holds nothing more, even once counted (BillingLimits.reserveOutbound)', async (c) => {
        // The share has room for exactly one reservation: the second ask is the same call's, not another.
        const share = PRO.voiceMinutes * 60 * SHARE;
        await c.seed(ORG_A, { used: { allowanceSeconds: share - RESERVED, outboundSeconds: share - RESERVED } });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(RESERVATION);
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(RESERVATION);
        expect((await c.counters(ORG_A)).heldOutboundSeconds).toBe(RESERVED);
        await c.count(ORG_A, usage('call_1', { direction: 'outbound', answered: false, billedSeconds: 30 }));
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(RESERVATION);
        expect((await c.counters(ORG_A)).heldOutboundSeconds).toBe(0);
      });

      test('refused org_suspended while the operator suspends the organization (14.5; IN-7)', async (c) => {
        await c.seed(ORG_A, { suspended: true });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(refusedReservation('org_suspended', null));
      });

      test('refused outbound_not_in_plan when outbound is off: Free, a managed account set off, a canceled plan after its cycle (14.5)', async (c) => {
        await c.seed(ORG_A, { state: 'free', plan: null });
        await c.seed(ORG_B, { state: 'managed', plan: { ...MANAGED, outbound: 'off' } });
        await c.seed(ORG_C, { state: 'canceled' });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(refusedReservation('outbound_not_in_plan', null));
        expect(await c.reserve(ORG_B, 'call_2')).toEqual(refusedReservation('outbound_not_in_plan', null));
        expect(await c.reserve(ORG_C, 'call_3')).toEqual(RESERVATION);
        await c.setNow(CYCLE_END);
        expect(await c.reserve(ORG_C, 'call_4')).toEqual(refusedReservation('outbound_not_in_plan', null));
      });

      test('refused outbound_paused while past due, from the start and after the 7 days (14.5 "Paused at once")', async (c) => {
        await c.seed(ORG_A, { state: 'past_due', pastDueSince: new Date(NOW.getTime() - HOUR_MS) });
        await c.seed(ORG_B, { state: 'past_due', pastDueSince: new Date(NOW.getTime() - 8 * DAY_MS) });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(refusedReservation('outbound_paused', null));
        expect(await c.reserve(ORG_B, 'call_2')).toEqual(refusedReservation('outbound_paused', null));
      });

      test('with callbacks and reminders, only callbacks, reminders and confirmations (14.3 Starter; BILLING_CALLBACKS_AND_REMINDERS_PURPOSES)', async (c) => {
        await c.seed(ORG_A, { plan: STARTER });
        const allowed: OutboundPurpose[] = ['callback', 'reminder', 'confirmation'];
        const refused: OutboundPurpose[] = ['follow_up', 'reschedule', 'survey', 'selling'];
        for (const purpose of allowed) expect(await c.reserve(ORG_A, `call_${purpose}`, purpose)).toEqual(RESERVATION);
        for (const purpose of refused) {
          expect(await c.reserve(ORG_A, `call_${purpose}`, purpose)).toEqual(
            refusedReservation('purpose_not_in_plan', null),
          );
        }
        expect((await c.counters(ORG_A)).heldOutboundSeconds).toBe(allowed.length * RESERVED);
      });

      test('with all outbound, every purpose (14.3 Pro)', async (c) => {
        await c.seed(ORG_A, { plan: PRO });
        const purposes: OutboundPurpose[] = [
          'callback',
          'reminder',
          'confirmation',
          'follow_up',
          'reschedule',
          'survey',
          'selling',
        ];
        for (const purpose of purposes) {
          expect(await c.reserve(ORG_A, `call_${purpose}`, purpose)).toEqual(RESERVATION);
        }
      });

      test("refused outbound_minutes_cap when outbound's seconds, the reservations held and 5 more minutes pass 50% of the included minutes, until the cycle ends (14.4; 11.2 step 6)", async (c) => {
        // Pro: 30,000 included seconds, so outbound may use 15,000.
        const share = PRO.voiceMinutes * 60 * SHARE;
        await c.seed(ORG_A, { used: { allowanceSeconds: share - RESERVED, outboundSeconds: share - RESERVED } });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(RESERVATION);
        expect(await c.reserve(ORG_A, 'call_2')).toEqual(refusedReservation('outbound_minutes_cap', CYCLE_END));
      });

      test("the 50% share counts every payer's outbound seconds and reservations, own key included (14.4; BillingCycleCounters.outboundSeconds)", async (c) => {
        const share = PRO.voiceMinutes * 60 * SHARE;
        await c.seed(ORG_A, { used: { ownKeySeconds: share - 500, outboundSeconds: share - 500 } });
        expect(await c.reserve(ORG_A, 'call_1', 'reminder', 'org')).toEqual(RESERVATION);
        expect(await c.reserve(ORG_A, 'call_2')).toEqual(refusedReservation('outbound_minutes_cap', CYCLE_END));
        expect(await c.reserve(ORG_A, 'call_3', 'reminder', 'org')).toEqual(
          refusedReservation('outbound_minutes_cap', CYCLE_END),
        );
      });

      test('refused no_minutes_left with less than 5 minutes of allowance left where the account may not go past it (14.5)', async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 9000 - RESERVED + 1 } });
        await c.seed(ORG_B, { plan: NO_OVERAGE, used: { allowanceSeconds: 9000 - RESERVED } });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(refusedReservation('no_minutes_left', CYCLE_END));
        expect(await c.reserve(ORG_B, 'call_2')).toEqual(RESERVATION);
      });

      test('refused spending_cap_reached with less than 5 minutes left within the cap (BL-8; 14.5)', async (c) => {
        // A $10.00 cap at $0.20 a minute: 3,000 s past the allowance.
        await c.seed(ORG_A, { plan: STARTER, cap: cad(1000), used: { allowanceSeconds: 9000, overageSeconds: 2701 } });
        await c.seed(ORG_B, { plan: STARTER, cap: cad(1000), used: { allowanceSeconds: 9000, overageSeconds: 2700 } });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(refusedReservation('spending_cap_reached', CYCLE_END));
        expect(await c.reserve(ORG_B, 'call_2')).toEqual(RESERVATION);
      });

      test('the reservation counts the cap as call setup does: text and transfer overage spend it, and it allows whole overage minutes only (BL-8; 14.4)', async (c) => {
        // $10.00 less 60 segments and 10 transfers past the allowance ($1.40) pays for 43 whole
        // minutes, 2,580 s: 180 s past the 2,400 counted. Without them it would be 600 s.
        await c.seed(ORG_A, {
          plan: STARTER,
          cap: cad(1000),
          used: { allowanceSeconds: 9000, overageSeconds: 2400, textSegments: 110, transfers: 30 },
        });
        // $10.10 pays for 50 whole minutes, 3,000 s, not 3,030: 299 s past the 2,701 counted.
        await c.seed(ORG_B, { plan: STARTER, cap: cad(1010), used: { allowanceSeconds: 9000, overageSeconds: 2701 } });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(refusedReservation('spending_cap_reached', CYCLE_END));
        expect(await c.reserve(ORG_B, 'call_2')).toEqual(refusedReservation('spending_cap_reached', CYCLE_END));
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 180 });
        expect(await c.inbound(ORG_B)).toEqual({ allowed: true, secondsLeft: 299 });
      });

      test("a reservation refused for the minutes is tried again at the cycle's end however soon it comes, and once that has passed, before rollCycle rolls the cycle over, after a short delay, never at the past end (OutboundReservation.nextAttemptAt; QUESTIONS.md Q126, Q157, Q159)", async (c) => {
        // Used up: outbound's share (A), the allowance where the account may not go past it (B), and the
        // allowance and a $10.00 cap at $0.20 a minute (C).
        const share = PRO.voiceMinutes * 60 * SHARE;
        await c.seed(ORG_A, { used: { allowanceSeconds: share, outboundSeconds: share } });
        await c.seed(ORG_B, { plan: NO_OVERAGE, used: { allowanceSeconds: 9000 } });
        await c.seed(ORG_C, { plan: STARTER, cap: cad(1000), used: { allowanceSeconds: 9000, overageSeconds: 3000 } });
        const refusals: Array<[OrgId, OutboundReservationRefusal]> = [
          [ORG_A, 'outbound_minutes_cap'],
          [ORG_B, 'no_minutes_left'],
          [ORG_C, 'spending_cap_reached'],
        ];
        // A second before the end, the end is after now: it is the next time, not a short delay.
        await c.setNow(new Date(CYCLE_END.getTime() - SECOND_MS));
        for (const [org, reason] of refusals) {
          expect(await c.reserve(org, `call_${org}_before`)).toEqual(refusedReservation(reason, CYCLE_END));
        }
        // At the end and a day after, the subject still reads the ended cycle, which nothing rolled
        // over (BillingLimitsDriver.seedAccount): now plus a short delay, never the past end.
        for (const at of [CYCLE_END, new Date(CYCLE_END.getTime() + DAY_MS)]) {
          await c.setNow(at);
          expect((await c.counters(ORG_A)).cycleEnd).toEqual(CYCLE_END);
          for (const [org, reason] of refusals) {
            expectShortDelay(await c.reserve(org, `call_${org}_${at.getTime()}`), reason, at);
          }
        }
      });

      test("outbound goes past the allowance where the account's one overage flag allows it: a managed account follows the operator's setting (BillingAccountEffect.overageAllowed; QUESTIONS.md Q128)", async (c) => {
        // The operator's allowances are used up; outbound's share is untouched.
        const allowance = MANAGED.voiceMinutes * 60;
        await c.seed(ORG_A, {
          state: 'managed',
          plan: MANAGED,
          overageAllowed: true,
          used: { allowanceSeconds: allowance },
        });
        await c.seed(ORG_B, { state: 'managed', plan: MANAGED, used: { allowanceSeconds: allowance } });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(RESERVATION);
        expect(await c.reserve(ORG_B, 'call_2')).toEqual(refusedReservation('no_minutes_left', CYCLE_END));
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: null });
        expect(await c.inbound(ORG_B)).toEqual({ allowed: false, reason: 'out_of_minutes' });
      });

      test('an own-key call needs only the share, not the allowance or the cap (BL-7; BillingLimits.reserveOutbound)', async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 9000 } });
        expect(await c.reserve(ORG_A, 'call_1', 'reminder', 'org')).toEqual(RESERVATION);
        expect(await c.reserve(ORG_A, 'call_2')).toEqual(refusedReservation('no_minutes_left', CYCLE_END));
      });

      test('reservations held count against what is left: 5 minutes each (14.5)', async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 9000 - 2 * RESERVED } });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(RESERVATION);
        expect(await c.reserve(ORG_A, 'call_2')).toEqual(RESERVATION);
        expect(await c.reserve(ORG_A, 'call_3')).toEqual(refusedReservation('no_minutes_left', CYCLE_END));
      });

      test("two calls reserving the last 5 minutes at once can't both take them: one is reserved, the other refused no_minutes_left, under the organization's lock (BillingLimits.reserveOutbound; Q117, Q127)", async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 9000 - RESERVED } });
        await c.driverRunsCallsAtOnce(ORG_A);
        const answers = await Promise.all([c.reserve(ORG_A, 'call_1'), c.reserve(ORG_A, 'call_2')]);
        expect(answers.filter((answer) => answer.reserved)).toEqual([RESERVATION]);
        expect(answers.filter((answer) => !answer.reserved)).toEqual([
          refusedReservation('no_minutes_left', CYCLE_END),
        ]);
        expect((await c.counters(ORG_A)).heldOutboundSeconds).toBe(RESERVED);
      });

      test('two reservations for one call made at once both answer its reservation, which holds 5 minutes once (BillingLimits.reserveOutbound; Q127)', async (c) => {
        // Room for one reservation only: the second ask is the same call's, so it is answered, not refused.
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 9000 - RESERVED } });
        await c.driverRunsCallsAtOnce(ORG_A);
        expect(await Promise.all([c.reserve(ORG_A, 'call_1'), c.reserve(ORG_A, 'call_1')])).toEqual([
          RESERVATION,
          RESERVATION,
        ]);
        expect((await c.counters(ORG_A)).heldOutboundSeconds).toBe(RESERVED);
      });

      test('the refusals run in the order reserveOutbound states, each answered before every later one that also applies: suspended, off, paused, purpose, share, then the allowance and the cap (BillingLimits.reserveOutbound; OutboundReservationRefusal)', async (c) => {
        // Each account has less than 5 minutes left of outbound's share and of what it may spend, so
        // the last two checks would refuse too, and adds the earlier conditions its comment names.
        const free = await c.freeSeconds();
        const freeUsedUp: AccountChanges = {
          state: 'free',
          plan: null,
          used: { allowanceSeconds: free, outboundSeconds: free },
        };
        // Starter's 150 minutes, half of them outbound, and its $10.00 cap: 3,000 s past the allowance.
        const starterUsedUp: AccountChanges = {
          plan: STARTER,
          cap: cad(1000),
          used: { allowanceSeconds: 9000, outboundSeconds: 4500, overageSeconds: 3000 },
        };
        const pastDueUsedUp: AccountChanges = {
          ...starterUsedUp,
          state: 'past_due',
          pastDueSince: new Date(NOW.getTime() - HOUR_MS),
        };
        const cases: Array<[AccountChanges, OutboundPurpose, OutboundReservationRefusal]> = [
          // Suspended, with outbound off.
          [{ ...freeUsedUp, suspended: true }, 'reminder', 'org_suspended'],
          // Suspended, with outbound paused.
          [{ ...pastDueUsedUp, suspended: true }, 'follow_up', 'org_suspended'],
          // Suspended, with a purpose Starter doesn't allow.
          [{ ...starterUsedUp, suspended: true }, 'follow_up', 'org_suspended'],
          // Off.
          [freeUsedUp, 'reminder', 'outbound_not_in_plan'],
          // Paused, on a plan that doesn't allow the purpose.
          [pastDueUsedUp, 'follow_up', 'outbound_paused'],
          // The purpose.
          [starterUsedUp, 'follow_up', 'purpose_not_in_plan'],
          // The share, with 100 s of it left, and the allowance used up where the account may not go
          // past it. The share has more left than the money, so a check by which is tighter fails.
          [
            { plan: NO_OVERAGE, used: { allowanceSeconds: 9000, outboundSeconds: 4400 } },
            'reminder',
            'outbound_minutes_cap',
          ],
          // The share, with 100 s of it left, and the allowance and the cap used up where the
          // account may go past it.
          [
            { ...starterUsedUp, used: { allowanceSeconds: 9000, outboundSeconds: 4400, overageSeconds: 3000 } },
            'reminder',
            'outbound_minutes_cap',
          ],
        ];
        for (const [i, [changes, purpose, reason]] of cases.entries()) {
          const org = `org_limits_contract_order_${i}`;
          await c.seed(org, changes);
          const next = reason === 'outbound_minutes_cap' ? CYCLE_END : null;
          expect(await c.reserve(org, `call_${i}`, purpose)).toEqual(refusedReservation(reason, next));
        }
        // Off, on a plan that doesn't allow the purpose either: a canceled Starter plan after its cycle.
        await c.seed(ORG_A, { ...starterUsedUp, state: 'canceled' });
        await c.setNow(CYCLE_END);
        expect(await c.reserve(ORG_A, 'call_canceled', 'follow_up')).toEqual(
          refusedReservation('outbound_not_in_plan', null),
        );
      });

      test('a refused reservation holds nothing (BillingLimits.reserveOutbound: no partial reservation)', async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 8800 } });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(refusedReservation('no_minutes_left', CYCLE_END));
        expect((await c.counters(ORG_A)).heldOutboundSeconds).toBe(0);
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 200 });
      });
    });

    describe('clock: during a call (14.5 "During a call")', () => {
      test("inbound: what is left of the allowance less the call's connected seconds, never below 0 (14.5)", async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 8000 } });
        expect(await c.clock(ORG_A, 'call_1', 'inbound', 0)).toBe(1000);
        expect(await c.clock(ORG_A, 'call_1', 'inbound', 400)).toBe(600);
        expect(await c.clock(ORG_A, 'call_1', 'inbound', 1000)).toBe(0);
        expect(await c.clock(ORG_A, 'call_1', 'inbound', 1060)).toBe(0);
      });

      test("checkInbound's secondsLeft is what the clock answers at 0 s, overage within the cap included (InboundLimitCheck; BL-8)", async (c) => {
        // 500 s of allowance, and $10.00 less 5 segments' $0.10 at $0.20 a minute: 49 minutes.
        await c.seed(ORG_A, { plan: STARTER, cap: cad(1000), used: { allowanceSeconds: 8500, textSegments: 55 } });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 3440 });
        expect(await c.clock(ORG_A, 'call_1', 'inbound', 0)).toBe(3440);
      });

      test('null when nothing limits the call: an own-key inbound call, inbound overage with no cap (CallClockReading)', async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 9000 } });
        await c.seed(ORG_B, { plan: PRO, used: { allowanceSeconds: 30000 } });
        expect(await c.clock(ORG_A, 'call_1', 'inbound', 100, 'org')).toBeNull();
        expect(await c.clock(ORG_B, 'call_2', 'inbound', 100)).toBeNull();
      });

      test("concurrent calls draw on one balance: each call's latest reading counts for the others (14.5)", async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 8000 } });
        expect(await c.clock(ORG_A, 'call_1', 'inbound', 300)).toBe(700);
        expect(await c.clock(ORG_A, 'call_2', 'inbound', 0)).toBe(700);
        expect(await c.clock(ORG_A, 'call_1', 'inbound', 500)).toBe(500);
        expect(await c.clock(ORG_A, 'call_2', 'inbound', 100)).toBe(400);
      });

      test("outbound: the reservation is topped up from outbound's share as the call runs (14.5; 10.2 minute top-ups)", async (c) => {
        const share = PRO.voiceMinutes * 60 * SHARE;
        await c.seed(ORG_A, { used: { allowanceSeconds: share - 1000, outboundSeconds: share - 1000 } });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(RESERVATION);
        expect(await c.clock(ORG_A, 'call_1', 'outbound', 0)).toBe(1000);
        expect((await c.counters(ORG_A)).heldOutboundSeconds).toBe(RESERVED);
        expect(await c.clock(ORG_A, 'call_1', 'outbound', 600)).toBe(400);
        expect((await c.counters(ORG_A)).heldOutboundSeconds).toBe(600);
        expect(await c.clock(ORG_A, 'call_1', 'outbound', 1000)).toBe(0);
      });

      test('outbound: within the allowance and cap too, unless the call is on its own keys (14.5; BL-7)', async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 8500 } });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(RESERVATION);
        expect(await c.clock(ORG_A, 'call_1', 'outbound', 0)).toBe(500);
        // On its own keys: outbound's 4,500 s share, less call_1's reservation.
        expect(await c.clock(ORG_A, 'call_2', 'outbound', 0, 'org')).toBe(4500 - RESERVED);
      });

      test('readings never move the counters; countCall does (BillingLimits.clock)', async (c) => {
        await c.seed(ORG_A);
        const before = await c.counters(ORG_A);
        expect(await c.reserve(ORG_A, 'call_out')).toEqual(RESERVATION);
        await c.clock(ORG_A, 'call_in', 'inbound', 900);
        await c.clock(ORG_A, 'call_out', 'outbound', 400);
        expect(await c.counters(ORG_A)).toEqual({ ...before, heldOutboundSeconds: 400 });
      });

      test('a call already counted answers 0 (BillingLimits.clock)', async (c) => {
        await c.seed(ORG_A);
        await c.clock(ORG_A, 'call_1', 'inbound', 100);
        await c.count(ORG_A, usage('call_1', { billedSeconds: 100 }));
        expect(await c.clock(ORG_A, 'call_1', 'inbound', 120)).toBe(0);
      });

      test("a suspended organization's clock answers 0 for every call, own key and outbound included, and still records the readings: it takes no calls in or out (BillingLimits.clock; BillingAccountEffect)", async (c) => {
        // Pro with no cap: unsuspended, these would answer null, null and what's left of the share twice.
        await c.seed(ORG_A, { suspended: true });
        expect(await c.clock(ORG_A, 'call_1', 'inbound', 10)).toBe(0);
        expect(await c.clock(ORG_A, 'call_2', 'inbound', 10, 'org')).toBe(0);
        expect(await c.clock(ORG_A, 'call_3', 'outbound', 120)).toBe(0);
        expect(await c.clock(ORG_A, 'call_4', 'outbound', 60, 'org')).toBe(0);
        expect((await c.counters(ORG_A)).heldOutboundSeconds).toBe(180);
      });
    });

    describe('countCall: what counts (14.4 "What counts")', () => {
      test('counts connected seconds against the allowance, which inbound and outbound share (14.4 "Voice seconds")', async (c) => {
        await c.seed(ORG_A);
        expect(await c.count(ORG_A, usage('call_1'))).toEqual(counted('call_1', { allowanceSeconds: 600 }));
        expect(await c.count(ORG_A, usage('call_2', { direction: 'outbound', billedSeconds: 300 }))).toEqual(
          counted('call_2', { allowanceSeconds: 300 }),
        );
        expect(await c.counters(ORG_A)).toMatchObject({
          allowanceSeconds: 900,
          overageSeconds: 0,
          outboundSeconds: 300,
        });
      });

      test('seconds past the allowance are overage, whether or not the account may go past it (14.4 "Overage minutes")', async (c) => {
        await c.seed(ORG_A, { plan: STARTER, used: { allowanceSeconds: 8900 } });
        await c.seed(ORG_B, { plan: NO_OVERAGE, used: { allowanceSeconds: 9000 } });
        expect(await c.count(ORG_A, usage('call_1', { billedSeconds: 300 }))).toEqual(
          counted('call_1', { allowanceSeconds: 100, overageSeconds: 200 }),
        );
        expect(await c.count(ORG_B, usage('call_2', { billedSeconds: 60 }))).toEqual(
          counted('call_2', { overageSeconds: 60 }),
        );
        expect(await c.counters(ORG_A)).toMatchObject({ allowanceSeconds: 9000, overageSeconds: 200 });
      });

      test(`free: calls under ${UNDER} s; a call of ${UNDER} s counts (14.4; BILLING_METERING)`, async (c) => {
        await c.seed(ORG_A);
        expect(await c.count(ORG_A, usage('call_1', { billedSeconds: UNDER - 1 }))).toEqual(
          counted('call_1', { free: 'under_10_seconds' }),
        );
        expect(await c.count(ORG_A, usage('call_2', { billedSeconds: UNDER }))).toEqual(
          counted('call_2', { allowanceSeconds: UNDER }),
        );
        expect((await c.counters(ORG_A)).allowanceSeconds).toBe(UNDER);
      });

      test('free: calls rejected as blocked or spam (14.4; IN-7)', async (c) => {
        await c.seed(ORG_A);
        expect(await c.count(ORG_A, usage('call_1', { rejected: true, billedSeconds: 120 }))).toEqual(
          counted('call_1', { free: 'rejected' }),
        );
        expect((await c.counters(ORG_A)).allowanceSeconds).toBe(0);
      });

      test('free: outbound calls nobody answered; a voicemail left counts (14.4)', async (c) => {
        await c.seed(ORG_A);
        const outbound = { direction: 'outbound', billedSeconds: 45 } as const;
        expect(await c.count(ORG_A, usage('call_1', { ...outbound, answered: false }))).toEqual(
          counted('call_1', { free: 'unanswered' }),
        );
        expect(await c.count(ORG_A, usage('call_2', { ...outbound, answered: true }))).toEqual(
          counted('call_2', { allowanceSeconds: 45 }),
        );
        expect(await c.counters(ORG_A)).toMatchObject({ allowanceSeconds: 45, outboundSeconds: 45 });
      });

      test('only an outbound call nobody answered is free: an inbound call counts by its seconds whatever `answered` says (14.4 "Outbound calls that aren\'t answered are free"; BillingLimits.countCall)', async (c) => {
        await c.seed(ORG_A);
        expect(await c.count(ORG_A, usage('call_1', { answered: false }))).toEqual(
          counted('call_1', { allowanceSeconds: 600 }),
        );
        expect(await c.counters(ORG_A)).toMatchObject({ allowanceSeconds: 600, outboundSeconds: 0 });
      });

      test('own-key seconds go to the platform-rate meter, never the allowance; outbound ones still count for the share (BL-7; 14.4)', async (c) => {
        await c.seed(ORG_A);
        expect(await c.count(ORG_A, usage('call_1', { paidBy: 'org' }))).toEqual(
          counted('call_1', { ownKeySeconds: 600 }),
        );
        expect(
          await c.count(ORG_A, usage('call_2', { paidBy: 'org', direction: 'outbound', billedSeconds: 300 })),
        ).toEqual(counted('call_2', { ownKeySeconds: 300 }));
        expect(await c.count(ORG_A, usage('call_3', { paidBy: 'org', billedSeconds: UNDER - 1 }))).toEqual(
          counted('call_3', { free: 'under_10_seconds' }),
        );
        expect(await c.counters(ORG_A)).toMatchObject({
          allowanceSeconds: 0,
          ownKeySeconds: 900,
          outboundSeconds: 300,
        });
      });

      test('outbound draws at most 50% of the allowance; its seconds past that are overage (14.4 "outbound may use at most 50%")', async (c) => {
        const share = PRO.voiceMinutes * 60 * SHARE;
        await c.seed(ORG_A, { used: { allowanceSeconds: 20000, outboundSeconds: share - 200 } });
        expect(await c.count(ORG_A, usage('call_1', { direction: 'outbound', billedSeconds: 600 }))).toEqual(
          counted('call_1', { allowanceSeconds: 200, overageSeconds: 400 }),
        );
        expect(await c.counters(ORG_A)).toMatchObject({
          allowanceSeconds: 20200,
          overageSeconds: 400,
          outboundSeconds: share + 400,
        });
      });

      test("the 50% draw is measured by every payer's outbound seconds: own-key outbound seconds use the share too, though never the allowance (14.4; BillingCycleCounters.outboundSeconds)", async (c) => {
        // Own-key outbound calls used all but 200 s of the share; the allowance is untouched.
        const share = PRO.voiceMinutes * 60 * SHARE;
        await c.seed(ORG_A, { used: { ownKeySeconds: share - 200, outboundSeconds: share - 200 } });
        expect(await c.count(ORG_A, usage('call_1', { direction: 'outbound', billedSeconds: 600 }))).toEqual(
          counted('call_1', { allowanceSeconds: 200, overageSeconds: 400 }),
        );
        expect(await c.counters(ORG_A)).toMatchObject({
          allowanceSeconds: 200,
          overageSeconds: 400,
          ownKeySeconds: share - 200,
          outboundSeconds: share + 400,
        });
      });

      test('each connected transfer counts once (14.4 "Call transfers")', async (c) => {
        await c.seed(ORG_A, { used: { transfers: 3 } });
        expect(await c.count(ORG_A, usage('call_1', { billedSeconds: 120, transfersConnected: 2 }))).toEqual(
          counted('call_1', { allowanceSeconds: 120, transfers: 2 }),
        );
        expect((await c.counters(ORG_A)).transfers).toBe(5);
      });

      test('counting the same call again answers the first result and changes nothing (BillingLimits.countCall)', async (c) => {
        await c.seed(ORG_A);
        const first = await c.count(ORG_A, usage('call_1'));
        const counters = await c.counters(ORG_A);
        expect(await c.count(ORG_A, usage('call_1', { billedSeconds: 900, transfersConnected: 3 }))).toEqual(first);
        expect(await c.counters(ORG_A)).toEqual(counters);
      });

      test('settles the call\'s reservation and readings (14.5 "the reservation is settled when the call ends")', async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 8000 } });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(RESERVATION);
        await c.clock(ORG_A, 'call_1', 'outbound', 200);
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 1000 - RESERVED });
        await c.count(ORG_A, usage('call_1', { direction: 'outbound', billedSeconds: 200 }));
        expect((await c.counters(ORG_A)).heldOutboundSeconds).toBe(0);
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: 800 });
      });

      test("free seconds aren't outbound seconds: they use none of the share (14.4; BillingCycleCounters.outboundSeconds)", async (c) => {
        await c.seed(ORG_A);
        await c.count(ORG_A, usage('call_1', { direction: 'outbound', answered: false, billedSeconds: 45 }));
        await c.count(ORG_A, usage('call_2', { direction: 'outbound', billedSeconds: UNDER - 1 }));
        expect((await c.counters(ORG_A)).outboundSeconds).toBe(0);
      });
    });

    describe('countTextSegments (14.4 "Text segments")', () => {
      test('counts settled segments; a later count for the same text moves the counter by the difference (14.4)', async (c) => {
        await c.seed(ORG_A);
        await c.texts(ORG_A, 'msg_carrier_1', 2);
        expect((await c.counters(ORG_A)).textSegments).toBe(2);
        await c.texts(ORG_A, 'msg_carrier_1', 3);
        expect((await c.counters(ORG_A)).textSegments).toBe(3);
        await c.texts(ORG_A, 'msg_carrier_1', 1);
        expect((await c.counters(ORG_A)).textSegments).toBe(1);
        await c.texts(ORG_A, 'msg_carrier_2', 4);
        expect((await c.counters(ORG_A)).textSegments).toBe(5);
      });

      test('own-key segments are counted apart, never against the allowance (BL-7)', async (c) => {
        await c.seed(ORG_A);
        await c.texts(ORG_A, 'msg_carrier_1', 2, 'org');
        await c.texts(ORG_A, 'msg_carrier_1', 5, 'org');
        expect(await c.counters(ORG_A)).toMatchObject({ textSegments: 0, ownKeyTextSegments: 5 });
      });
    });

    describe('checkUse: one more text segment or transfer (14.3; BL-8; QUESTIONS.md Q237)', () => {
      const TEXT: AllowanceUseInput = { kind: 'text_segment', paidBy: 'deployment' };
      const TRANSFER: AllowanceUseInput = { kind: 'transfer' };
      const ALLOWED: AllowanceUseCheck = { allowed: true };

      test('allowed while the cycle has counted fewer than the allowance, and the last one of the allowance is allowed (14.3)', async (c) => {
        await c.seed(ORG_A, {
          plan: NO_OVERAGE,
          used: { textSegments: NO_OVERAGE.textSegments - 1, transfers: NO_OVERAGE.transfers - 1 },
        });
        expect(await c.use(ORG_A, TEXT)).toEqual(ALLOWED);
        expect(await c.use(ORG_A, TRANSFER)).toEqual(ALLOWED);
      });

      test('refused allowance_used once the allowance is used up where the account may not go past it: each kind by its own count (14.3 Free "Refused")', async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { textSegments: NO_OVERAGE.textSegments } });
        expect(await c.use(ORG_A, TEXT)).toEqual({ allowed: false, reason: 'allowance_used' });
        expect(await c.use(ORG_A, TRANSFER)).toEqual(ALLOWED);
        await c.seed(ORG_B, { plan: NO_OVERAGE, used: { transfers: NO_OVERAGE.transfers } });
        expect(await c.use(ORG_B, TRANSFER)).toEqual({ allowed: false, reason: 'allowance_used' });
        expect(await c.use(ORG_B, TEXT)).toEqual(ALLOWED);
      });

      test('a Free account is refused past the Free allowance, which countTextSegments and countCall fill (14.3 Free; 14.5 `free`)', async (c) => {
        await c.seed(ORG_A, { state: 'free', plan: null });
        let texts = 0;
        while ((await c.use(ORG_A, TEXT)).allowed) {
          texts += 1;
          await c.texts(ORG_A, `SM_free_${texts}`, 1);
          expect(texts).toBeLessThan(1000);
        }
        expect(texts).toBeGreaterThan(0);
        expect((await c.counters(ORG_A)).textSegments).toBe(texts);
        expect(await c.use(ORG_A, TEXT)).toEqual({ allowed: false, reason: 'allowance_used' });
        let transfers = 0;
        while ((await c.use(ORG_A, TRANSFER)).allowed) {
          transfers += 1;
          await c.count(ORG_A, usage(`call_free_${transfers}`, { transfersConnected: 1 }));
          expect(transfers).toBeLessThan(1000);
        }
        expect(transfers).toBeGreaterThan(0);
        expect(await c.use(ORG_A, TRANSFER)).toEqual({ allowed: false, reason: 'allowance_used' });
      });

      test('a managed account goes past the allowance only where the operator set it (BillingAccountEffect.overageAllowed; QUESTIONS.md Q128)', async (c) => {
        const used = { textSegments: MANAGED.textSegments, transfers: MANAGED.transfers };
        await c.seed(ORG_A, { state: 'managed', plan: MANAGED, used });
        await c.seed(ORG_B, { state: 'managed', plan: MANAGED, overageAllowed: true, used });
        for (const input of [TEXT, TRANSFER]) {
          expect(await c.use(ORG_A, input)).toEqual({ allowed: false, reason: 'allowance_used' });
          expect(await c.use(ORG_B, input)).toEqual(ALLOWED);
        }
      });

      test('with overage and no cap, texts and transfers past the allowance are allowed and charged (14.3 "Past the allowance")', async (c) => {
        await c.seed(ORG_A, {
          plan: STARTER,
          used: { textSegments: STARTER.textSegments + 40, transfers: STARTER.transfers + 40 },
        });
        expect(await c.use(ORG_A, TEXT)).toEqual(ALLOWED);
        expect(await c.use(ORG_A, TRANSFER)).toEqual(ALLOWED);
      });

      test('with a cap, one more is allowed only while it fits in what the cap leaves: refused cap_reached at the cap (BL-8)', async (c) => {
        // A $10.00 cap at $0.02 a segment or transfer: 499 past the allowance leave room for one more.
        const cap = cad(1000);
        const room = cap.amountMinor / STARTER_SEGMENT_PRICE.amountMinor;
        await c.seed(ORG_A, { plan: STARTER, cap, used: { textSegments: STARTER.textSegments + room - 1 } });
        expect(await c.use(ORG_A, TEXT)).toEqual(ALLOWED);
        expect(await c.use(ORG_A, TRANSFER)).toEqual(ALLOWED);
        await c.seed(ORG_B, { plan: STARTER, cap, used: { textSegments: STARTER.textSegments + room } });
        expect(await c.use(ORG_B, TEXT)).toEqual({ allowed: false, reason: 'cap_reached' });
        // The cap is on all overage: a transfer past its own allowance has no room either, while one
        // within its allowance costs nothing and is allowed.
        expect(await c.use(ORG_B, TRANSFER)).toEqual(ALLOWED);
        await c.seed(ORG_C, {
          plan: STARTER,
          cap,
          used: { textSegments: STARTER.textSegments + room, transfers: STARTER.transfers },
        });
        expect(await c.use(ORG_C, TRANSFER)).toEqual({ allowed: false, reason: 'cap_reached' });
      });

      test("the cap counts the cycle's overage minutes too, in whole minutes rounded up (BL-8; 14.4)", async (c) => {
        // $10.00 at $0.20 a minute: 49 minutes and 1 second of overage are rated as 50 minutes, the cap.
        const used = { allowanceSeconds: 9000, textSegments: STARTER.textSegments, transfers: STARTER.transfers };
        await c.seed(ORG_A, { plan: STARTER, cap: cad(1000), used: { ...used, overageSeconds: 49 * 60 + 1 } });
        expect(await c.use(ORG_A, TEXT)).toEqual({ allowed: false, reason: 'cap_reached' });
        expect(await c.use(ORG_A, TRANSFER)).toEqual({ allowed: false, reason: 'cap_reached' });
        await c.seed(ORG_B, { plan: STARTER, cap: cad(1000), used: { ...used, overageSeconds: 49 * 60 } });
        expect(await c.use(ORG_B, TEXT)).toEqual(ALLOWED);
        expect(await c.use(ORG_B, TRANSFER)).toEqual(ALLOWED);
      });

      test('a text on the own carrier account draws on no allowance: allowed whatever is used (BL-7)', async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { textSegments: NO_OVERAGE.textSegments } });
        expect(await c.use(ORG_A, { kind: 'text_segment', paidBy: 'org' })).toEqual(ALLOWED);
      });

      test('a suspended organization is refused first, own key included (IN-7)', async (c) => {
        await c.seed(ORG_A, { suspended: true });
        expect(await c.use(ORG_A, { kind: 'text_segment', paidBy: 'org' })).toEqual({
          allowed: false,
          reason: 'suspended',
        });
        expect(await c.use(ORG_A, TRANSFER)).toEqual({ allowed: false, reason: 'suspended' });
      });

      test('checkUse counts and holds nothing: asking again answers the same (BillingLimits.checkUse)', async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { textSegments: NO_OVERAGE.textSegments - 1 } });
        const before = await c.counters(ORG_A);
        expect(await c.use(ORG_A, TEXT)).toEqual(ALLOWED);
        expect(await c.use(ORG_A, TEXT)).toEqual(ALLOWED);
        expect(await c.counters(ORG_A)).toEqual(before);
      });
    });

    describe('rollCycle: the allowance cycle rolls over (BL-6; QUESTIONS.md Q236)', () => {
      const NEXT_END = new Date('2027-01-15T17:00:00Z');

      test("changes nothing while the cycle hasn't ended, and answers its counters (BillingLimits.rollCycle)", async (c) => {
        await c.seed(ORG_A, { used: { allowanceSeconds: 1200, textSegments: 3, transfers: 1 } });
        const before = await c.counters(ORG_A);
        await c.setNow(new Date(CYCLE_END.getTime() - 1));
        expect(await c.roll(ORG_A)).toEqual(before);
        expect(await c.counters(ORG_A)).toEqual(before);
      });

      test('once the cycle has ended, opens the next one where it ended, a calendar month long, with every counter at zero, so used-up minutes come back (BL-6; 14.5)', async (c) => {
        // A managed account that used its allowance up: inbound goes to the safety net, outbound waits.
        const all = MANAGED.voiceMinutes * 60;
        await c.seed(ORG_A, {
          state: 'managed',
          plan: MANAGED,
          used: {
            allowanceSeconds: all,
            outboundSeconds: 600,
            ownKeySeconds: 60,
            textSegments: 9,
            ownKeyTextSegments: 2,
            transfers: 3,
          },
        });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: false, reason: 'out_of_minutes' });
        await c.setNow(CYCLE_END);
        // Nothing rolls by itself: the ended cycle is still read.
        expect(await c.inbound(ORG_A)).toEqual({ allowed: false, reason: 'out_of_minutes' });
        const rolled = await c.roll(ORG_A);
        expect(rolled).toEqual({
          cycleStart: CYCLE_END,
          cycleEnd: NEXT_END,
          includedSeconds: all,
          allowanceSeconds: 0,
          overageSeconds: 0,
          ownKeySeconds: 0,
          outboundSeconds: 0,
          heldOutboundSeconds: 0,
          textSegments: 0,
          ownKeyTextSegments: 0,
          transfers: 0,
        });
        expect(await c.counters(ORG_A)).toEqual(rolled);
        expect(await c.effect(ORG_A)).toMatchObject({ cycleStart: CYCLE_END, cycleEnd: NEXT_END });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: all });
        expect(await c.reserve(ORG_A, 'call_after_roll')).toEqual(RESERVATION);
        // Rolling again changes nothing.
        expect(await c.roll(ORG_A)).toMatchObject({
          cycleStart: CYCLE_END,
          cycleEnd: NEXT_END,
          heldOutboundSeconds: RESERVED,
        });
      });

      test('a roll that comes late opens the cycle the clock falls in, on the same day of the month (BL-6)', async (c) => {
        await c.seed(ORG_A, { used: { allowanceSeconds: 1200 } });
        await c.setNow(new Date('2027-02-20T00:00:00Z'));
        expect(await c.roll(ORG_A)).toMatchObject({
          cycleStart: new Date('2027-02-15T17:00:00Z'),
          cycleEnd: new Date('2027-03-15T17:00:00Z'),
          allowanceSeconds: 0,
        });
      });

      test("after the roll a reservation refused for the minutes waits for the new cycle's end again (OutboundReservation.nextAttemptAt)", async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 9000 } });
        await c.setNow(new Date(CYCLE_END.getTime() + HOUR_MS));
        expectShortDelay(
          await c.reserve(ORG_A, 'call_before_roll'),
          'no_minutes_left',
          new Date(CYCLE_END.getTime() + HOUR_MS),
        );
        await c.roll(ORG_A);
        await c.count(ORG_A, usage('call_uses_all', { billedSeconds: 9000 }));
        expect(await c.reserve(ORG_A, 'call_after_roll')).toEqual(refusedReservation('no_minutes_left', NEXT_END));
      });

      test("rolling one organization's cycle leaves another's in place (12)", async (c) => {
        await c.seed(ORG_A, { used: { allowanceSeconds: 600 } });
        await c.seed(ORG_B, { used: { allowanceSeconds: 900 } });
        await c.setNow(CYCLE_END);
        await c.roll(ORG_A);
        expect(await c.counters(ORG_B)).toMatchObject({ cycleEnd: CYCLE_END, allowanceSeconds: 900 });
      });
    });

    describe("managed terms: the operator's allowances, call limit and outbound switch (14.7; 10.4; QUESTIONS.md Q253)", () => {
      test('answers the terms of a managed account, and null for every other account', async (c) => {
        await c.seed(ORG_A, { state: 'managed', plan: MANAGED });
        await c.seed(ORG_B, {
          state: 'managed',
          plan: { ...MANAGED, outbound: 'off', callLimitSeconds: HOUR_MS / 1000 },
        });
        expect(await c.terms(ORG_A)).toEqual(MANAGED_TERMS);
        expect(await c.terms(ORG_B)).toEqual({ ...MANAGED_TERMS, callLimitSeconds: 3600, outboundAllowed: false });
        await c.seed(ORG_FREE, { state: 'free', plan: null });
        expect(await c.terms(ORG_FREE)).toBeNull();
        const others: AccountChanges[] = [
          { state: 'active' },
          { state: 'past_due', pastDueSince: NOW },
          { state: 'canceled' },
        ];
        for (const other of others) {
          await c.seed(ORG_C, other);
          expect(await c.terms(ORG_C)).toBeNull();
        }
      });

      test('new allowances apply from the next check on, to what the cycle has already counted', async (c) => {
        const used = { allowanceSeconds: 600 * 60, transfers: 50 };
        await c.seed(ORG_A, { state: 'managed', plan: MANAGED, used });
        const allowances = { voiceMinutes: 2000, textSegments: 400, transfers: 40, phoneNumbers: 5 };
        expect(await c.changeTerms(ORG_A, { allowances })).toEqual({ ...MANAGED_TERMS, allowances });
        expect(await c.terms(ORG_A)).toEqual({ ...MANAGED_TERMS, allowances });
        expect(await c.counters(ORG_A)).toMatchObject({
          cycleStart: CYCLE_START,
          cycleEnd: CYCLE_END,
          includedSeconds: 2000 * 60,
          allowanceSeconds: 600 * 60,
          transfers: 50,
        });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: true, secondsLeft: (2000 - 600) * 60 });
        // 50 transfers counted, 40 allowed now, and no overage on this account.
        expect(await c.use(ORG_A, { kind: 'transfer' })).toEqual({ allowed: false, reason: 'allowance_used' });
        // Lowered below what was used: none of it is left.
        await c.changeTerms(ORG_A, { allowances: { ...allowances, voiceMinutes: 500 } });
        expect(await c.inbound(ORG_A)).toEqual({ allowed: false, reason: 'out_of_minutes' });
      });

      test("sets the operator's call limit, and takes it away so 30 minutes apply (QUESTIONS.md Q196)", async (c) => {
        await c.seed(ORG_A, { state: 'managed', plan: MANAGED });
        expect(await c.changeTerms(ORG_A, { callLimitSeconds: 45 * 60 })).toEqual({
          ...MANAGED_TERMS,
          callLimitSeconds: 45 * 60,
        });
        expect((await c.effect(ORG_A)).callLimitSeconds).toBe(45 * 60);
        expect(await c.changeTerms(ORG_A, { callLimitSeconds: null })).toEqual(MANAGED_TERMS);
        expect((await c.effect(ORG_A)).callLimitSeconds).toBe(PLAN_CALL_LIMIT_SECONDS);
      });

      test('outbound off refuses later reservations and leaves held ones; on gives every purpose unless it had outbound', async (c) => {
        await c.seed(ORG_A, { state: 'managed', plan: MANAGED });
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(RESERVATION);
        expect(await c.changeTerms(ORG_A, { outboundAllowed: false })).toEqual({
          ...MANAGED_TERMS,
          outboundAllowed: false,
        });
        expect((await c.effect(ORG_A)).outbound).toBe('off');
        expect(await c.reserve(ORG_A, 'call_2')).toEqual(refusedReservation('outbound_not_in_plan', null));
        // The call reserved before keeps its reservation.
        expect((await c.counters(ORG_A)).heldOutboundSeconds).toBe(RESERVED);
        await c.changeTerms(ORG_A, { outboundAllowed: true });
        expect((await c.effect(ORG_A)).outbound).toBe('all');
        expect(await c.reserve(ORG_A, 'call_3', 'selling')).toEqual(RESERVATION);

        await c.seed(ORG_B, { state: 'managed', plan: { ...MANAGED, outbound: 'callbacks_and_reminders' } });
        expect((await c.changeTerms(ORG_B, { outboundAllowed: true })).outboundAllowed).toBe(true);
        expect((await c.effect(ORG_B)).outbound).toBe('callbacks_and_reminders');
        await c.changeTerms(ORG_B, { outboundAllowed: false });
        await c.changeTerms(ORG_B, { outboundAllowed: true });
        expect((await c.effect(ORG_B)).outbound).toBe('all');
      });

      test('leaves what it is not given, the overage flag included', async (c) => {
        await c.seed(ORG_A, {
          state: 'managed',
          plan: { ...MANAGED, outbound: 'off', callLimitSeconds: 20 * 60 },
          overageAllowed: true,
        });
        const before = await c.terms(ORG_A);
        expect(await c.changeTerms(ORG_A, {})).toEqual(before);
        await c.changeTerms(ORG_A, { allowances: { ...MANAGED_TERMS.allowances, transfers: 7 } });
        expect(await c.terms(ORG_A)).toEqual({
          allowances: { ...MANAGED_TERMS.allowances, transfers: 7 },
          callLimitSeconds: 20 * 60,
          outboundAllowed: false,
        });
        expect(await c.effect(ORG_A)).toMatchObject({
          overageAllowed: true,
          outbound: 'off',
          callLimitSeconds: 20 * 60,
        });
      });

      test("refuses conflict on an account that isn't managed, changing nothing (14.6)", async (c) => {
        await c.seed(ORG_A, { plan: PRO });
        await c.seed(ORG_FREE, { state: 'free', plan: null });
        const before = await c.effect(ORG_A);
        const freeBefore = await c.effect(ORG_FREE);
        expect(await c.termsRefusal(ORG_A, { outboundAllowed: false })).toBe('conflict');
        expect(await c.termsRefusal(ORG_A, { allowances: MANAGED_TERMS.allowances })).toBe('conflict');
        expect(await c.termsRefusal(ORG_FREE, { outboundAllowed: true })).toBe('conflict');
        expect(await c.effect(ORG_A)).toEqual(before);
        expect(await c.effect(ORG_FREE)).toEqual(freeBefore);
        expect(await c.terms(ORG_A)).toBeNull();
      });

      test('refuses invalid_input for a negative or fractional allowance or call limit, changing nothing', async (c) => {
        await c.seed(ORG_A, { state: 'managed', plan: MANAGED });
        const bad: ManagedTermsChanges[] = [
          { allowances: { ...MANAGED_TERMS.allowances, voiceMinutes: -1 } },
          { allowances: { ...MANAGED_TERMS.allowances, transfers: 2.5 } },
          { allowances: { ...MANAGED_TERMS.allowances, phoneNumbers: -2 }, outboundAllowed: false },
          { callLimitSeconds: 0, outboundAllowed: false },
          { callLimitSeconds: 90.5 },
          // Valid allowances with a bad call limit: neither is kept.
          { allowances: { ...MANAGED_TERMS.allowances, voiceMinutes: 5 }, callLimitSeconds: -60 },
        ];
        for (const changes of bad) expect(await c.termsRefusal(ORG_A, changes)).toBe('invalid_input');
        expect(await c.terms(ORG_A)).toEqual(MANAGED_TERMS);
        expect((await c.effect(ORG_A)).outbound).toBe('all');
      });

      test("one organization's change never changes another's terms (12)", async (c) => {
        await c.seed(ORG_A, { state: 'managed', plan: MANAGED });
        await c.seed(ORG_B, { state: 'managed', plan: MANAGED });
        await c.changeTerms(ORG_A, {
          allowances: { voiceMinutes: 10, textSegments: 1, transfers: 1, phoneNumbers: 1 },
          callLimitSeconds: 600,
          outboundAllowed: false,
        });
        expect(await c.terms(ORG_B)).toEqual(MANAGED_TERMS);
        expect(await c.effect(ORG_B)).toMatchObject({ outbound: 'all', callLimitSeconds: PLAN_CALL_LIMIT_SECONDS });
        expect((await c.counters(ORG_B)).includedSeconds).toBe(MANAGED.voiceMinutes * 60);
      });
    });

    describe('tenant isolation (12; AGENTS.md "Tenant isolation")', () => {
      test("one organization's usage, reservations and readings never move another's counters or answers (12)", async (c) => {
        await c.seed(ORG_A, { plan: NO_OVERAGE, used: { allowanceSeconds: 8000 } });
        await c.seed(ORG_B, { plan: NO_OVERAGE });
        const before = await c.counters(ORG_B);
        expect(await c.reserve(ORG_A, 'call_1')).toEqual(RESERVATION);
        await c.clock(ORG_A, 'call_2', 'inbound', 300);
        await c.count(ORG_A, usage('call_1', { direction: 'outbound', billedSeconds: 200 }));
        await c.count(ORG_A, usage('call_3', { billedSeconds: 120, transfersConnected: 1 }));
        await c.texts(ORG_A, 'msg_carrier_1', 3);
        expect(await c.counters(ORG_B)).toEqual(before);
        expect(await c.inbound(ORG_B)).toEqual({ allowed: true, secondsLeft: 9000 });
        // The same call IDs in another organization are other calls.
        expect(await c.reserve(ORG_B, 'call_1')).toEqual(RESERVATION);
        expect(await c.clock(ORG_B, 'call_1', 'outbound', 0)).toBe(4500);
        expect(await c.count(ORG_B, usage('call_1', { direction: 'outbound', billedSeconds: 100 }))).toEqual(
          counted('call_1', { allowanceSeconds: 100 }),
        );
        expect(await c.counters(ORG_A)).toMatchObject({
          allowanceSeconds: 8320,
          outboundSeconds: 200,
          textSegments: 3,
        });
      });

      test("one organization's state and suspension never change another's effect (12)", async (c) => {
        await c.seed(ORG_A, { state: 'free', plan: null, suspended: true });
        await c.seed(ORG_B, { plan: PRO });
        expect(await c.effect(ORG_B)).toMatchObject({ state: 'active', suspended: false, outbound: 'all' });
        expect(await c.inbound(ORG_B)).toEqual({ allowed: true, secondsLeft: null });
        expect(await c.reserve(ORG_B, 'call_1')).toEqual(RESERVATION);
      });
    });
  });
}

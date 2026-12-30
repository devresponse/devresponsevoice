// The BillingLimits contract (docs/design/billing-design.md, sections 3 and 5): the state table, call
// setup's check, the dialer's 5-minute reservation, the running clock, what calls, texts, replies and
// emails cost, the months, and a managed account's terms. FakeBillingLimits passes it
// (test/billing-limits.test.ts), and so must modules/billing/service.
//
//   billingLimitsContract('Billing on Postgres', { catalog, create: () => ({ subject: service, driver, dispose }) });
//
// Each test seeds the accounts it needs and reads the answer back through the interface. Tiers and
// credit prices are the catalog's (data, not numbers of this suite): expectations are computed from
// `options.catalog`. No job runs here: the subject reads the month a test seeded, also past its end,
// until the test calls rollCycle. Two tests make calls at the same time, as real callers do: the driver
// runs each in its own transaction and never queues them (TransactionDriver), which each test checks
// first (expectConcurrentTransactions), so they test the service's own lock (QUESTIONS.md Q117, Q127).

import { describe, expect, it } from '@devresponse/voice-testing';
import type { CallId, OrgId, OrgTransaction, PaidBy } from '../common.ts';
import {
  BILLING_CREDITS,
  BILLING_LIMITS,
  BILLING_METERING,
  OUTBOUND_CAPS,
  OUTBOUND_DIALING,
  PHONE_NUMBER_RELEASE,
} from '../constants.ts';
import {
  type BillingCatalog,
  type CreditEvent,
  creditPrice,
  MILLI_PER_CREDIT,
  PLAN_FEATURES,
  type PlanFeature,
  unitsFor,
} from '../domains/billing-catalog.ts';
import {
  type AllowanceUseInput,
  type BillingAccountEffect,
  type BillingCycleCounters,
  type BillingLimits,
  type CallClockInput,
  type CountableCallUsage,
  type CountableUse,
  type CountedCallUsage,
  type ManagedTerms,
  type ManagedTermsChanges,
  type MeteredUse,
  type MeteredUseKind,
  managedCreditsMilli,
  type OutboundReservation,
  type OutboundReservationRefusal,
} from '../domains/billing-limits.ts';
import { isPlanRequiredError, type PlanLimitName, type PlanRequiredError } from '../domains/entitlements.ts';
import { type DomainErrorCode, isDomainError } from '../domains/errors.ts';
import { planOnSale, rateOf } from '../fakes/billing-catalog.ts';
import type { OutboundPurpose } from '../tools.ts';
import type { BillingAccountState } from '../vendors/billing-provider.ts';
import {
  type CreateInstance,
  expectConcurrentTransactions,
  type SuiteInstance,
  type TransactionDriver,
} from './instance.ts';

/** An organization's billing account and its month, as payments, the operator and earlier use left them. */
export interface BillingLimitsAccountSeed {
  state: BillingAccountState;
  /** The tier's key in the catalog, in its version on sale: read in the paid states and on a trial. */
  plan: string;
  /** `managed`: the operator's terms. Null in other states. */
  managed: ManagedTerms | null;
  cycleStart: Date;
  cycleEnd: Date;
  /** `past_due`: when the payment failed. Null in other states. */
  pastDueSince: Date | null;
  /**
   * `active`, `past_due` and `canceled`: when the period the customer paid for ends. A month that
   * starts at or after it brings its credits only once a payment has moved it. Null in other states.
   */
  paidUntil: Date | null;
  /** `trial`: when it ends. Null in other states. */
  trialEndsAt: Date | null;
  suspended: boolean;
  /** What is left of the month's credits, which have come already; of the trial's on a trial. */
  remainingMilli: number;
  /** Credits used in the month so far, with nothing in progress. */
  usedMilli: number;
  /** What of them outbound calls used. */
  outboundMilli: number;
}

/** What billingLimitsContract needs beyond BillingLimits, bound to the subject. */
export interface BillingLimitsDriver extends TransactionDriver {
  /** Sets the subject's clock to `at`. Each test sets it first, then only moves it forward. */
  setNow(at: Date): unknown;
  /**
   * Writes the organization's account and month before the subject reads them. No job opens the next
   * month during the suite: a subject that also stands in for the job is held from it here, as
   * FakeBillingLimits is with its holdCycle.
   */
  seedAccount(orgId: OrgId, seed: BillingLimitsAccountSeed): unknown;
}

/** How billingLimitsContract reaches the service under test. */
export interface BillingLimitsContractOptions {
  /** The tiers and credit prices the subject applies. It sells free, starter, pro and enterprise. */
  catalog: BillingCatalog;
  /** A fresh service with no accounts, and its driver, for each test; `dispose` runs after the test. */
  create: CreateInstance<BillingLimits, BillingLimitsDriver>;
}

const ORG_A = 'org_limits_contract_a';
const ORG_B = 'org_limits_contract_b';

/** Wednesday 9 December 2026, 15:00 UTC: in the month below. */
const NOW = new Date('2026-12-09T15:00:00Z');
const CYCLE_START = new Date('2026-11-15T17:00:00Z');
const CYCLE_END = new Date('2026-12-15T17:00:00Z');
const NEXT_END = new Date('2027-01-15T17:00:00Z');

const SECOND_MS = 1_000;
const DAY_MS = 86_400_000;
const GRACE_MS = BILLING_LIMITS.PAST_DUE_GRACE_DAYS * DAY_MS;
/** The longest short delay a refused reservation may answer (OutboundReservation.nextAttemptAt; Q157). */
const SHORT_DELAY_MAX_MS = 15 * 60 * SECOND_MS;
const RESERVED = OUTBOUND_DIALING.RESERVED_SECONDS;
const SHARE = OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO;
const UNDER = BILLING_METERING.FREE_CALL_UNDER_SECONDS;
const AHEAD = BILLING_CREDITS.CALL_HOLD_AHEAD_MILLI;

const MANAGED: ManagedTerms = {
  allowances: { voiceMinutes: 100, textSegments: 50, transfers: 10, phoneNumbers: 3 },
  callLimitSeconds: null,
  outboundAllowed: true,
};

function after(date: Date, ms: number): Date {
  return new Date(date.getTime() + ms);
}

export function billingLimitsContract(name: string, options: BillingLimitsContractOptions): void {
  const { catalog } = options;
  const price = (event: CreditEvent, quantity = 1): number => creditPrice(rateOf(catalog, event), quantity);
  const month = (plan: string): number => (planOnSale(catalog, plan).credits ?? 0) * MILLI_PER_CREDIT;
  const managedMonth = (terms: ManagedTerms): number =>
    managedCreditsMilli(terms.allowances, (event) => rateOf(catalog, event));
  /** Enough for calls, and small enough that a test can use it up. */
  const HUNDRED_MINUTES = price('voice_in', 6_000);

  /** An `active` Pro account in the month above, paid until its end, with these changes. */
  function account(changes: Partial<BillingLimitsAccountSeed> = {}): BillingLimitsAccountSeed {
    const state = changes.state ?? 'active';
    const paid = state === 'active' || state === 'past_due' || state === 'canceled';
    return {
      state,
      plan: 'pro',
      managed: state === 'managed' ? MANAGED : null,
      cycleStart: CYCLE_START,
      cycleEnd: CYCLE_END,
      pastDueSince: state === 'past_due' ? NOW : null,
      paidUntil: paid ? CYCLE_END : null,
      trialEndsAt: state === 'trial' ? after(NOW, 10 * DAY_MS) : null,
      suspended: false,
      remainingMilli: HUNDRED_MINUTES,
      usedMilli: 0,
      outboundMilli: 0,
      ...changes,
    };
  }

  /** One test's subject and driver, with each call made in its organization's transaction. */
  class Case {
    readonly #instance: SuiteInstance<BillingLimits, BillingLimitsDriver>;
    constructor(instance: SuiteInstance<BillingLimits, BillingLimitsDriver>) {
      this.#instance = instance;
    }
    async setNow(at: Date): Promise<void> {
      await this.#instance.driver.setNow(at);
    }
    async seed(changes: Partial<BillingLimitsAccountSeed> = {}, orgId: OrgId = ORG_A): Promise<void> {
      await this.#instance.driver.seedAccount(orgId, account(changes));
    }
    run<T>(work: (subject: BillingLimits, tx: OrgTransaction) => Promise<T>, orgId: OrgId = ORG_A): Promise<T> {
      return this.#instance.driver.inTransaction(orgId, (tx) => work(this.#instance.subject, tx));
    }
    atOnce(): Promise<void> {
      return expectConcurrentTransactions(this.#instance.driver, ORG_A);
    }
    effect = (orgId?: OrgId): Promise<BillingAccountEffect> => this.run((s, tx) => s.effect(tx), orgId);
    counters = (orgId?: OrgId): Promise<BillingCycleCounters> => this.run((s, tx) => s.counters(tx), orgId);
    roll = (): Promise<BillingCycleCounters> => this.run((s, tx) => s.rollCycle(tx));
    inbound = (paidBy: PaidBy = 'deployment') => this.run((s, tx) => s.checkInbound(tx, { paidBy }));
    reserve = (callId: CallId, purpose: OutboundPurpose = 'callback', paidBy: PaidBy = 'deployment') =>
      this.run((s, tx) => s.reserveOutbound(tx, { callId, taskId: `task_${callId}`, purpose, paidBy }));
    clock = async (callId: CallId, connectedSeconds: number, more: Partial<CallClockInput> = {}): Promise<number> => {
      const input: CallClockInput = { callId, direction: 'inbound', paidBy: 'deployment', connectedSeconds, ...more };
      return (await this.run((s, tx) => s.clock(tx, input))).secondsLeft;
    };
    count = (callId: CallId, changes: Partial<CountableCallUsage> = {}): Promise<CountedCallUsage> =>
      this.run((s, tx) =>
        s.countCall(tx, {
          callId,
          direction: 'inbound',
          paidBy: 'deployment',
          vendor: 'suite-engine',
          answered: true,
          rejected: false,
          billedSeconds: 600,
          transfersConnected: 0,
          ...changes,
        }),
      );
    check = (input: AllowanceUseInput) => this.run((s, tx) => s.checkUse(tx, input));
    hold = (use: MeteredUse) => this.run((s, tx) => s.holdUse(tx, use));
    use = (use: MeteredUse & Pick<CountableUse, 'free'>) =>
      this.run((s, tx) => s.countUse(tx, { vendor: 'suite-vendor', ...use }));
    release = (use: MeteredUse) => this.run((s, tx) => s.releaseUse(tx, use));
    terms = () => this.run((s, tx) => s.managedTerms(tx));
    change = (changes: ManagedTermsChanges) => this.run((s, tx) => s.changeManagedTerms(tx, changes));
  }

  function use(kind: MeteredUseKind, id: string, quantity = 1, paidBy: PaidBy = 'deployment'): MeteredUse {
    return { kind, source: { module: 'suite', id }, quantity, paidBy };
  }

  function test(title: string, body: (c: Case) => Promise<void>): void {
    it(title, async () => {
      const instance = await options.create();
      try {
        const c = new Case(instance);
        await c.setNow(NOW);
        await body(c);
      } finally {
        await instance.dispose?.();
      }
    });
  }

  function refused(answer: OutboundReservation, reason: OutboundReservationRefusal, next: Date | null): void {
    expect(answer).toEqual({ reserved: false, reason, nextAttemptAt: next });
  }

  async function domainError(work: Promise<unknown>, code: DomainErrorCode): Promise<void> {
    let thrown: unknown;
    try {
      await work;
    } catch (error) {
      thrown = error;
    }
    expect(isDomainError(thrown) ? thrown.code : thrown).toBe(code);
  }

  describe(`${name}: BillingLimits contract`, () => {
    describe('effect: what the state allows', () => {
      const cases: Array<{
        title: string;
        seed: Partial<BillingLimitsAccountSeed>;
        at?: Date;
        expected: Partial<BillingAccountEffect>;
      }> = [
        {
          title: 'free: Free terms, no outbound',
          seed: { state: 'free' },
          expected: { limits: 'free', outbound: 'off' },
        },
        {
          title: 'active on Starter: its terms, callbacks and reminders',
          seed: { plan: 'starter' },
          expected: { limits: 'plan', outbound: 'callbacks_and_reminders' },
        },
        { title: 'active on Pro: every purpose', seed: {}, expected: { limits: 'plan', outbound: 'all' } },
        {
          title: 'trial: the terms of its tier',
          seed: { state: 'trial', trialEndsAt: after(NOW, DAY_MS) },
          expected: { limits: 'plan', outbound: 'all', trialEndsAt: after(NOW, DAY_MS) },
        },
        {
          title: 'a trial that has ended: Free',
          seed: { state: 'trial', trialEndsAt: after(NOW, DAY_MS) },
          at: after(NOW, DAY_MS),
          expected: { state: 'trial', limits: 'free', outbound: 'off' },
        },
        {
          title: 'past_due in its first 7 days: the tier, with outbound paused',
          seed: { state: 'past_due' },
          at: after(NOW, GRACE_MS - 1),
          expected: { limits: 'plan', outbound: 'paused', graceEndsAt: after(NOW, GRACE_MS) },
        },
        {
          title: 'past_due after 7 days: Free, with outbound paused',
          seed: { state: 'past_due' },
          at: after(NOW, GRACE_MS),
          expected: { limits: 'free', outbound: 'paused' },
        },
        {
          title: 'canceled: the tier until the paid period ends, up to a year away',
          seed: { state: 'canceled', paidUntil: after(NOW, 200 * DAY_MS) },
          at: after(NOW, 200 * DAY_MS - 1),
          expected: { limits: 'plan', outbound: 'all', paidUntil: after(NOW, 200 * DAY_MS) },
        },
        {
          title: 'canceled once the paid period has ended: Free',
          seed: { state: 'canceled', paidUntil: after(NOW, DAY_MS) },
          at: after(NOW, DAY_MS),
          expected: { limits: 'free', outbound: 'off' },
        },
        {
          title: "managed: the operator's terms",
          seed: { state: 'managed', managed: { ...MANAGED, callLimitSeconds: 900 } },
          expected: { limits: 'managed', outbound: 'all', callLimitSeconds: 900 },
        },
        {
          title: 'managed with outbound turned off',
          seed: { state: 'managed', managed: { ...MANAGED, outboundAllowed: false } },
          expected: { limits: 'managed', outbound: 'off' },
        },
      ];
      for (const { title, seed, at, expected } of cases) {
        test(title, async (c) => {
          await c.seed(seed);
          if (at !== undefined) await c.setNow(at);
          expect(await c.effect()).toMatchObject({ suspended: false, ...expected });
        });
      }

      test('the longest call is the tier’s, until the operator sets one', async (c) => {
        await c.seed();
        expect((await c.effect()).callLimitSeconds).toBe(planOnSale(catalog, 'pro').call_limit_seconds);
        await c.seed({ state: 'free' });
        expect((await c.effect()).callLimitSeconds).toBe(planOnSale(catalog).call_limit_seconds);
      });

      test('an organization nobody set up is free, with a month from now and its credits', async (c) => {
        const counters = await c.counters();
        expect(counters).toMatchObject({
          cycleStart: NOW,
          includedMilli: month('free'),
          remainingMilli: month('free'),
          usedMilli: 0,
          heldMilli: 0,
        });
        expect(await c.effect()).toMatchObject({ state: 'free', limits: 'free' });
      });
    });

    describe('checkInbound', () => {
      test('answers the seconds the credits pay for, by who pays for the engine', async (c) => {
        await c.seed();
        expect(await c.inbound()).toEqual({ allowed: true, secondsLeft: 6_000 });
        const ownKeys = unitsFor(rateOf(catalog, 'voice_own_keys'), HUNDRED_MINUTES);
        expect(await c.inbound('org')).toEqual({ allowed: true, secondsLeft: ownKeys });
      });

      test('refuses with no credits left, also on the organization’s own keys, and a suspended one first', async (c) => {
        await c.seed({ remainingMilli: 0 });
        expect(await c.inbound()).toEqual({ allowed: false, reason: 'out_of_minutes' });
        expect(await c.inbound('org')).toEqual({ allowed: false, reason: 'out_of_minutes' });
        await c.seed({ remainingMilli: 0, suspended: true });
        expect(await c.inbound()).toEqual({ allowed: false, reason: 'suspended' });
      });

      test('sees what calls in progress hold as gone', async (c) => {
        await c.seed({ remainingMilli: AHEAD });
        expect(await c.clock('call_1', 0)).toBe(unitsFor(rateOf(catalog, 'voice_in'), AHEAD));
        expect(await c.inbound()).toEqual({ allowed: false, reason: 'out_of_minutes' });
      });
    });

    describe('clock', () => {
      test('holds what the call used and some more, and answers what the rest pays for', async (c) => {
        await c.seed();
        expect(await c.clock('call_1', 0)).toBe(6_000);
        expect((await c.counters()).heldMilli).toBe(AHEAD);
        expect(await c.clock('call_1', 119.2)).toBe(5_880);
        expect((await c.counters()).heldMilli).toBe(price('voice_in', 120) + AHEAD);
        // An older reading changes nothing, and another call gets what is left.
        expect(await c.clock('call_1', 30)).toBe(5_880);
        const others = HUNDRED_MINUTES - price('voice_in', 120) - AHEAD;
        expect(await c.clock('call_2', 0)).toBe(unitsFor(rateOf(catalog, 'voice_in'), others));
      });

      test('ends the call when the credits do, however late the reading comes', async (c) => {
        await c.seed({ remainingMilli: price('voice_in', 60) });
        expect(await c.clock('call_1', 59)).toBe(1);
        expect(await c.clock('call_1', 60)).toBe(0);
        expect(await c.clock('call_1', 75)).toBe(0);
        expect(await c.clock('call_2', 0)).toBe(0);
      });

      test('answers 0 for a suspended organization and a call already counted', async (c) => {
        await c.seed({ suspended: true });
        expect(await c.clock('call_1', 5)).toBe(0);
        await c.seed();
        await c.count('call_2', { billedSeconds: 60 });
        expect(await c.clock('call_2', 61)).toBe(0);
        expect((await c.counters()).heldMilli).toBe(0);
      });

      test('a hold lapses when no reading comes, and the next one takes it again', async (c) => {
        await c.seed({ remainingMilli: AHEAD });
        await c.clock('call_1', 0);
        await c.setNow(after(NOW, BILLING_CREDITS.HOLD_MS + 1));
        expect((await c.counters()).heldMilli).toBe(0);
        expect((await c.inbound()).allowed).toBe(true);
        await c.clock('call_1', 10);
        expect((await c.inbound()).allowed).toBe(false);
      });

      test('refuses a reading that is no number of seconds', async (c) => {
        await c.seed();
        for (const seconds of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
          await expect(c.clock('call_1', seconds)).rejects.toThrow(TypeError);
        }
      });

      test('an outbound call may run no longer than outbound’s half of the month', async (c) => {
        await c.seed();
        const half = unitsFor(rateOf(catalog, 'voice_out'), Math.floor(HUNDRED_MINUTES * SHARE));
        expect(await c.clock('call_1', 60, { direction: 'outbound' })).toBe(half - 60);
      });
    });

    describe('reserveOutbound', () => {
      test('holds 5 minutes, once per call, and shows them', async (c) => {
        await c.seed();
        expect(await c.reserve('call_1')).toEqual({ reserved: true, seconds: RESERVED });
        expect(await c.reserve('call_1')).toEqual({ reserved: true, seconds: RESERVED });
        expect(await c.counters()).toMatchObject({
          heldMilli: price('voice_out', RESERVED),
          heldOutboundSeconds: RESERVED,
          outboundSeconds: 0,
          includedSeconds: unitsFor(rateOf(catalog, 'voice_out'), HUNDRED_MINUTES),
        });
      });

      test('refuses in order: suspended, no outbound, paused, the purpose', async (c) => {
        await c.seed({ state: 'free', suspended: true });
        refused(await c.reserve('call_1'), 'org_suspended', null);
        await c.seed({ state: 'free' });
        refused(await c.reserve('call_1'), 'outbound_not_in_plan', null);
        await c.seed({ state: 'past_due' });
        refused(await c.reserve('call_1'), 'outbound_paused', null);
        await c.seed({ plan: 'starter' });
        refused(await c.reserve('call_1', 'follow_up'), 'purpose_not_in_plan', null);
        for (const purpose of ['callback', 'reminder', 'confirmation'] as const) {
          expect((await c.reserve(`call_${purpose}`, purpose)).reserved).toBe(true);
        }
      });

      test('refuses past half of the month’s credits, counting every outbound call', async (c) => {
        const five = price('voice_out', RESERVED);
        // Used and left make 20 reservations' worth: 10 is half.
        const seed = { usedMilli: 9 * five, outboundMilli: 9 * five, remainingMilli: 11 * five };
        await c.seed(seed);
        expect((await c.reserve('call_1')).reserved).toBe(true);
        refused(await c.reserve('call_2'), 'outbound_minutes_cap', CYCLE_END);
        await c.seed({ ...seed, usedMilli: 9 * five + 1, outboundMilli: 9 * five + 1, remainingMilli: 11 * five - 1 });
        refused(await c.reserve('call_1'), 'outbound_minutes_cap', CYCLE_END);
      });

      test('refuses with less than 5 minutes left; own keys need their own price', async (c) => {
        const five = price('voice_out', RESERVED);
        await c.seed({ usedMilli: 10 * five, remainingMilli: five - 1 });
        refused(await c.reserve('call_1'), 'no_minutes_left', CYCLE_END);
        expect((await c.reserve('call_2', 'callback', 'org')).reserved).toBe(true);
        expect((await c.counters()).heldMilli).toBe(price('voice_own_keys', RESERVED));
      });

      test('in a month that has ended and isn’t rolled over yet, says to try again shortly', async (c) => {
        await c.seed({ usedMilli: HUNDRED_MINUTES, remainingMilli: 0 });
        const late = after(CYCLE_END, 60_000);
        await c.setNow(late);
        const answer = await c.reserve('call_1');
        const next = answer.reserved ? null : answer.nextAttemptAt;
        expect(answer.reserved ? null : answer.reason).toBe('no_minutes_left');
        expect((next?.getTime() ?? 0) > late.getTime()).toBe(true);
        expect((next?.getTime() ?? 0) <= late.getTime() + SHORT_DELAY_MAX_MS).toBe(true);
      });

      test('two reservations at the same moment never take the last 5 minutes twice', async (c) => {
        await c.atOnce();
        const five = price('voice_out', RESERVED);
        await c.seed({ usedMilli: 10 * five, remainingMilli: five });
        const answers = await Promise.all([c.reserve('call_1'), c.reserve('call_2')]);
        expect(answers.filter((answer) => answer.reserved)).toHaveLength(1);
        expect((await c.counters()).heldMilli).toBe(five);
      });
    });

    describe('countCall', () => {
      test('charges a call by its direction and who pays, and its transfers', async (c) => {
        await c.seed();
        const calls: Array<[Partial<CountableCallUsage>, number]> = [
          [{ billedSeconds: 61 }, price('voice_in', 61)],
          [{ direction: 'outbound', billedSeconds: 90 }, price('voice_out', 90)],
          [{ paidBy: 'org', billedSeconds: 600 }, price('voice_own_keys', 600)],
          [{ billedSeconds: 30, transfersConnected: 2 }, price('voice_in', 30) + price('transfer', 2)],
        ];
        let used = 0;
        for (const [index, [changes, milli]] of calls.entries()) {
          expect(await c.count(`call_${index}`, changes)).toMatchObject({
            callId: `call_${index}`,
            chargedMilli: milli,
            absorbedMilli: 0,
            free: null,
          });
          used += milli;
        }
        expect(await c.counters()).toMatchObject({
          usedMilli: used,
          remainingMilli: HUNDRED_MINUTES - used,
          callSeconds: 61 + 90 + 30,
          ownKeySeconds: 600,
          outboundSeconds: 90,
          transfers: 2,
        });
      });

      test('blocked, unanswered and very short calls are free, but not their transfers', async (c) => {
        await c.seed();
        const free: Array<[Partial<CountableCallUsage>, CountedCallUsage['free']]> = [
          [{ rejected: true }, 'rejected'],
          [{ direction: 'outbound', answered: false }, 'unanswered'],
          [{ billedSeconds: UNDER - 1 }, 'under_10_seconds'],
        ];
        for (const [index, [changes, why]] of free.entries()) {
          expect(await c.count(`call_${index}`, changes)).toMatchObject({ chargedMilli: 0, free: why });
        }
        expect((await c.counters()).usedMilli).toBe(0);
        expect(await c.count('call_inbound', { answered: false, billedSeconds: UNDER })).toMatchObject({ free: null });
        const short = await c.count('call_short', { billedSeconds: 5, transfersConnected: 1 });
        expect(short).toMatchObject({ chargedMilli: price('transfer'), free: 'under_10_seconds' });
      });

      test('counts a call once, and gives its hold back', async (c) => {
        await c.seed();
        await c.clock('call_1', 100);
        const first = await c.count('call_1', { billedSeconds: 120 });
        expect(await c.count('call_1', { billedSeconds: 9_999 })).toEqual(first);
        expect(await c.counters()).toMatchObject({ usedMilli: price('voice_in', 120), heldMilli: 0, callSeconds: 120 });
      });

      test('a call longer than the credits takes the last ones, and the rest is absorbed', async (c) => {
        await c.seed({ remainingMilli: price('voice_in', 60) });
        expect(await c.count('call_1', { billedSeconds: 90 })).toMatchObject({
          chargedMilli: price('voice_in', 60),
          absorbedMilli: price('voice_in', 90) - price('voice_in', 60),
        });
        expect(await c.counters()).toMatchObject({
          remainingMilli: 0,
          absorbedMilli: price('voice_in', 90) - price('voice_in', 60),
        });
      });

      test('refuses seconds or transfers that are no whole number', async (c) => {
        await c.seed();
        await expect(c.count('call_1', { billedSeconds: 1.5 })).rejects.toThrow(TypeError);
        await expect(c.count('call_1', { transfersConnected: -1 })).rejects.toThrow(TypeError);
      });
    });

    describe('texts, replies and emails', () => {
      const priced = ['text_sent', 'text_received', 'ai_chat_reply', 'ai_email_reply', 'ai_text_reply'] as const;

      test('each kind is held, then charged once, at its price', async (c) => {
        await c.seed();
        let used = 0;
        for (const kind of priced) {
          expect(await c.hold(use(kind, 'a', 2))).toEqual({ allowed: true });
          expect((await c.counters()).heldMilli).toBe(price(kind, 2));
          expect(await c.use(use(kind, 'a', 2))).toEqual({ chargedMilli: price(kind, 2), absorbedMilli: 0 });
          expect(await c.use(use(kind, 'a', 2))).toEqual({ chargedMilli: price(kind, 2), absorbedMilli: 0 });
          expect(await c.hold(use(kind, 'a', 2))).toEqual({ allowed: true });
          used += price(kind, 2);
          expect(await c.counters()).toMatchObject({ heldMilli: 0, usedMilli: used });
        }
        expect(await c.counters()).toMatchObject({
          textSegments: 2,
          textSegmentsReceived: 2,
          aiChatReplies: 2,
          aiEmailReplies: 2,
          aiTextReplies: 2,
        });
      });

      test('a hold is all or nothing, and one given back is there for the next', async (c) => {
        await c.seed({ remainingMilli: price('text_sent', 3) });
        expect(await c.hold(use('text_sent', 'a', 2))).toEqual({ allowed: true });
        expect(await c.hold(use('text_sent', 'a', 2))).toEqual({ allowed: true });
        expect(await c.hold(use('text_sent', 'b', 2))).toEqual({ allowed: false, reason: 'allowance_used' });
        await c.release(use('text_sent', 'a'));
        await c.release(use('text_sent', 'a'));
        expect(await c.hold(use('text_sent', 'b', 2))).toEqual({ allowed: true });
        expect((await c.counters()).usedMilli).toBe(0);
      });

      test('a text counted again with another length moves the difference, in both directions', async (c) => {
        await c.seed();
        await c.use(use('text_sent', 'a', 2));
        expect(await c.use(use('text_sent', 'a', 5))).toEqual({
          chargedMilli: price('text_sent', 5),
          absorbedMilli: 0,
        });
        expect(await c.counters()).toMatchObject({
          textSegments: 5,
          remainingMilli: HUNDRED_MINUTES - price('text_sent', 5),
        });
        expect((await c.use(use('text_sent', 'a', 1))).chargedMilli).toBe(price('text_sent', 1));
        expect((await c.use(use('text_sent', 'a', 0))).chargedMilli).toBe(0);
        expect(await c.counters()).toMatchObject({ textSegments: 0, usedMilli: 0, remainingMilli: HUNDRED_MINUTES });
        expect((await c.use(use('text_sent', 'a', 3))).chargedMilli).toBe(price('text_sent', 3));
      });

      test('what was absorbed goes first when a text turns out shorter', async (c) => {
        await c.seed({ remainingMilli: price('text_sent', 2) });
        expect(await c.use(use('text_sent', 'a', 3))).toEqual({
          chargedMilli: price('text_sent', 2),
          absorbedMilli: price('text_sent', 1),
        });
        expect(await c.use(use('text_sent', 'a', 1))).toEqual({
          chargedMilli: price('text_sent', 1),
          absorbedMilli: 0,
        });
        expect(await c.counters()).toMatchObject({ remainingMilli: price('text_sent', 1), absorbedMilli: 0 });
      });

      test('on the organization’s own account a use is counted and costs nothing', async (c) => {
        await c.seed({ remainingMilli: 0 });
        expect(await c.hold(use('text_sent', 'a', 4, 'org'))).toEqual({ allowed: true });
        expect(await c.use(use('text_sent', 'a', 4, 'org'))).toEqual({ chargedMilli: 0, absorbedMilli: 0 });
        expect(await c.counters()).toMatchObject({ ownKeyTextSegments: 4, textSegments: 0, usedMilli: 0 });
      });

      test('a verification code, a staff email and an instant answer are free', async (c) => {
        await c.seed({ remainingMilli: 0 });
        const free = { chargedMilli: 0, absorbedMilli: 0 };
        expect(await c.use({ ...use('text_sent', 'code', 2), free: 'verification_code' })).toEqual(free);
        expect(await c.hold(use('email', 'a'))).toEqual({ allowed: true });
        expect(await c.use(use('email', 'a'))).toEqual(free);
        expect(await c.use(use('instant_answer', 'a'))).toEqual(free);
        expect(await c.use(use('email_received', 'a'))).toEqual(free);
        expect(await c.counters()).toMatchObject({
          textSegments: 2,
          emails: 1,
          emailsReceived: 1,
          instantAnswers: 1,
          usedMilli: 0,
        });
      });

      test('emails stop at the fair-use limit, until a day has passed', async (c) => {
        await c.seed();
        await c.run(async (s, tx) => {
          for (let i = 0; i < BILLING_CREDITS.FREE_EMAILS_PER_DAY; i += 1) {
            const own = { vendor: 'suite-vendor', source: { module: 'suite', id: `mail_${i}` } };
            await s.countUse(tx, { ...use('email', 'x'), ...own, free: 'verification_code' });
            await s.countUse(tx, { ...use('email_received', 'x'), ...own });
          }
        });
        // Claim codes and mail that came in don't count.
        expect(await c.hold(use('email', 'one'))).toEqual({ allowed: true });
        await c.run(async (s, tx) => {
          for (let i = 0; i < BILLING_CREDITS.FREE_EMAILS_PER_DAY; i += 1) {
            await s.countUse(tx, { vendor: 'suite-vendor', ...use('email', `sent_${i}`) });
          }
        });
        expect(await c.hold(use('email', 'one_more'))).toEqual({ allowed: false, reason: 'fair_use' });
        await c.setNow(after(NOW, DAY_MS + SECOND_MS));
        expect(await c.hold(use('email', 'one_more'))).toEqual({ allowed: true });
      });

      test('usesLeft says how many more the credits not held pay for', async (c) => {
        const left = (kind: MeteredUseKind) => c.run((s, tx) => s.usesLeft(tx, kind));
        await c.seed({ remainingMilli: price('ai_chat_reply', 3) - 1 });
        expect(await left('ai_chat_reply')).toBe(2);
        await c.hold(use('ai_chat_reply', 'a'));
        expect(await left('ai_chat_reply')).toBe(1);
        expect(await left('email')).toBe(null);
      });

      test('checkUse asks without holding; a transfer isn’t stopped by the call that asks for it', async (c) => {
        const input: AllowanceUseInput = { kind: 'text_sent', paidBy: 'deployment' };
        await c.seed({ remainingMilli: AHEAD });
        expect(await c.check(input)).toEqual({ allowed: true });
        expect(await c.check({ ...input, quantity: AHEAD })).toEqual({ allowed: false, reason: 'allowance_used' });
        await c.clock('call_1', 0);
        expect(await c.check(input)).toEqual({ allowed: false, reason: 'allowance_used' });
        expect(await c.check({ ...input, paidBy: 'org' })).toEqual({ allowed: true });
        expect(await c.check({ kind: 'transfer' })).toEqual({ allowed: true });
        await c.seed({ remainingMilli: price('transfer') - 1 });
        expect(await c.check({ kind: 'transfer' })).toEqual({ allowed: false, reason: 'allowance_used' });
      });

      test('a suspended organization uses nothing, and what it used before is still recorded', async (c) => {
        await c.seed({ suspended: true });
        expect(await c.hold(use('text_sent', 'a'))).toEqual({ allowed: false, reason: 'suspended' });
        expect(await c.hold(use('email', 'a'))).toEqual({ allowed: false, reason: 'suspended' });
        expect(await c.check({ kind: 'transfer' })).toEqual({ allowed: false, reason: 'suspended' });
        expect((await c.use(use('text_sent', 'a'))).chargedMilli).toBe(price('text_sent'));
      });

      test('two holds at the same moment never take the last credits twice', async (c) => {
        await c.atOnce();
        await c.seed({ remainingMilli: price('ai_chat_reply') });
        const answers = await Promise.all([c.hold(use('ai_chat_reply', 'a')), c.hold(use('ai_chat_reply', 'b'))]);
        expect(answers.filter((answer) => answer.allowed)).toHaveLength(1);
      });
    });

    describe('the tier: features and limits', () => {
      const refusal = async (work: Promise<unknown>): Promise<PlanRequiredError> => {
        const error = await work.then(
          () => null,
          (thrown: unknown) => thrown,
        );
        if (!isPlanRequiredError(error)) throw new Error(`expected PlanRequiredError, got ${String(error)}`);
        return error;
      };
      const has = (c: Case, feature: PlanFeature) => c.run((s, tx) => s.hasFeature(tx, feature));
      const limit = (c: Case, name: PlanLimitName) => c.run((s, tx) => s.limitOf(tx, name));

      test('has the features of its tier, and refuses the others with the lowest tier that has them', async (c) => {
        await c.setNow(NOW);
        await c.seed({ plan: 'starter' });
        const { features } = planOnSale(catalog, 'starter');
        for (const feature of PLAN_FEATURES) {
          expect(await has(c, feature)).toBe(features.includes(feature));
          const asked = c.run((s, tx) => s.requireFeature(tx, feature));
          if (features.includes(feature)) await asked;
          else {
            const error = await refusal(asked);
            const lowest = catalog.plans.find((plan) =>
              plan.versions.some((version) => version.on_sale && version.features.includes(feature)),
            );
            expect(error.code).toBe('not_allowed');
            expect(error.details).toEqual({
              feature,
              limit: null,
              plan: lowest === undefined ? null : { key: lowest.key, name: lowest.name },
            });
            expect(error.message).toContain('Starter');
          }
        }
      });

      test('an organization with no account has what Free has', async (c) => {
        await c.setNow(NOW);
        const free = planOnSale(catalog, 'free');
        expect(await has(c, 'webhooks')).toBe(free.features.includes('webhooks'));
        expect(await limit(c, 'agents')).toBe(free.limits?.agents ?? null);
      });

      test('allows as many as the tier says and names the lowest tier with room for more', async (c) => {
        await c.setNow(NOW);
        await c.seed({ plan: 'starter' });
        const allowed = planOnSale(catalog, 'starter').limits?.agents ?? 0;
        expect(await limit(c, 'agents')).toBe(allowed);
        await c.run((s, tx) => s.requireRoom(tx, 'agents', allowed));
        const error = await refusal(c.run((s, tx) => s.requireRoom(tx, 'agents', allowed + 1)));
        expect(error.details).toEqual({ feature: null, limit: 'agents', plan: { key: 'pro', name: 'Pro' } });
        expect(error.message).toContain(String(allowed));
      });

      test('a managed account has every feature, the numbers the operator allows, and no other limit', async (c) => {
        await c.setNow(NOW);
        await c.seed({ state: 'managed' });
        for (const feature of PLAN_FEATURES) expect(await has(c, feature)).toBe(true);
        expect(await limit(c, 'agents')).toBe(null);
        expect(await limit(c, 'knowledge_mb')).toBe(null);
        expect(await limit(c, 'phone_numbers')).toBe(MANAGED.allowances.phoneNumbers);
        const wanted = MANAGED.allowances.phoneNumbers + 1;
        const error = await refusal(c.run((s, tx) => s.requireRoom(tx, 'phone_numbers', wanted)));
        expect(error.details).toEqual({ feature: null, limit: 'phone_numbers', plan: null });
      });

      test('says how long a number beyond the limit is kept, and releases none on agreed terms', async (c) => {
        await c.setNow(NOW);
        await c.seed({ plan: 'starter' });
        const days = await c.run((s, tx) => s.numberKeepDays(tx));
        expect([PHONE_NUMBER_RELEASE.KEEP_DAYS, PHONE_NUMBER_RELEASE.KEEP_DAYS_AFTER_TRIAL]).toContain(days);
        await c.seed({ state: 'managed' }, ORG_B);
        expect(await c.run((s, tx) => s.numberKeepDays(tx), ORG_B)).toBe(null);
      });

      test('is Free once a trial, the grace of a late payment or the last paid period ends', async (c) => {
        await c.setNow(NOW);
        await c.seed({ state: 'trial', trialEndsAt: after(NOW, DAY_MS) });
        expect(await has(c, 'own_keys')).toBe(true);
        await c.setNow(after(NOW, DAY_MS));
        expect(await has(c, 'own_keys')).toBe(false);
        await c.seed({ state: 'past_due', pastDueSince: NOW }, ORG_B);
        const later = () => c.run((s, tx) => s.hasFeature(tx, 'own_keys'), ORG_B);
        expect(await later()).toBe(true);
        await c.setNow(after(NOW, GRACE_MS));
        expect(await later()).toBe(false);
      });

      test('texts and mail wait for a tier that has them; what arrives and free chat answers do not', async (c) => {
        await c.setNow(NOW);
        await c.seed({ state: 'free' });
        for (const kind of ['text_sent', 'ai_text_reply', 'email', 'ai_email_reply'] as const) {
          expect(await c.check({ kind, paidBy: 'deployment' })).toEqual({ allowed: false, reason: 'plan_required' });
          expect(await c.hold(use(kind, kind))).toEqual({ allowed: false, reason: 'plan_required' });
        }
        for (const kind of ['text_received', 'ai_chat_reply', 'instant_answer', 'email_received'] as const) {
          expect(await c.hold(use(kind, kind))).toEqual({ allowed: true });
        }
      });
    });

    describe('months', () => {
      test('nothing moves before the month ends, and then its credits are replaced', async (c) => {
        await c.seed({ paidUntil: NEXT_END });
        await c.use(use('text_sent', 'a', 4));
        await c.setNow(after(CYCLE_END, -1));
        expect(await c.roll()).toMatchObject({ cycleEnd: CYCLE_END, textSegments: 4 });
        await c.setNow(CYCLE_END);
        const fresh = {
          cycleStart: CYCLE_END,
          cycleEnd: NEXT_END,
          includedMilli: month('pro'),
          remainingMilli: month('pro'),
          usedMilli: 0,
          textSegments: 0,
        };
        expect(await c.roll()).toMatchObject(fresh);
        expect(await c.roll()).toMatchObject(fresh);
      });

      test('Free and managed organizations get theirs too, and months nobody used bring one', async (c) => {
        await c.seed({ state: 'free', remainingMilli: 7 });
        await c.setNow(new Date('2027-03-20T00:00:00Z'));
        expect(await c.roll()).toMatchObject({
          cycleStart: new Date('2027-03-15T17:00:00Z'),
          cycleEnd: new Date('2027-04-15T17:00:00Z'),
          remainingMilli: month('free'),
        });
        await c.setNow(NOW);
        await c.seed({ state: 'managed', remainingMilli: 7 });
        await c.setNow(CYCLE_END);
        expect(await c.roll()).toMatchObject({
          remainingMilli: managedMonth(MANAGED),
          includedMilli: managedMonth(MANAGED),
        });
      });

      test('a month that isn’t paid yet brings nothing, and the last credits stay', async (c) => {
        await c.seed({ remainingMilli: 5_000 });
        await c.setNow(CYCLE_END);
        expect(await c.roll()).toMatchObject({ cycleStart: CYCLE_END, includedMilli: 0, remainingMilli: 5_000 });
        await c.setNow(after(CYCLE_END, 3 * DAY_MS));
        expect(await c.counters()).toMatchObject({ includedMilli: 0, remainingMilli: 5_000 });
      });

      test('a payment that keeps failing leaves the organization on Free, with Free’s credits', async (c) => {
        await c.seed({ state: 'past_due', pastDueSince: CYCLE_END, remainingMilli: 5_000 });
        await c.setNow(CYCLE_END);
        await c.roll();
        await c.setNow(after(CYCLE_END, GRACE_MS - 1));
        expect(await c.counters()).toMatchObject({ includedMilli: 0, remainingMilli: 5_000 });
        await c.setNow(after(CYCLE_END, GRACE_MS));
        expect(await c.counters()).toMatchObject({ includedMilli: month('free'), remainingMilli: month('free') });
      });

      test('a trial’s credits come once and end with it', async (c) => {
        const ends = after(CYCLE_END, 3 * DAY_MS);
        await c.seed({ state: 'trial', trialEndsAt: ends, remainingMilli: 9_000 });
        await c.setNow(CYCLE_END);
        expect(await c.roll()).toMatchObject({ remainingMilli: 9_000 });
        await c.setNow(ends);
        expect(await c.counters()).toMatchObject({ remainingMilli: month('free') });
      });

      test('a month ends on the day it began, or on a shorter month’s last', async (c) => {
        await c.seed({
          state: 'free',
          cycleStart: new Date('2026-12-31T10:00:00Z'),
          cycleEnd: new Date('2027-01-31T10:00:00Z'),
        });
        await c.setNow(new Date('2027-02-01T00:00:00Z'));
        expect((await c.roll()).cycleEnd).toEqual(new Date('2027-02-28T10:00:00Z'));
        await c.setNow(new Date('2027-03-01T00:00:00Z'));
        expect((await c.roll()).cycleEnd).toEqual(new Date('2027-03-31T10:00:00Z'));
      });

      test('a call that runs over the month’s end is charged to the new one', async (c) => {
        await c.seed({ paidUntil: NEXT_END });
        await c.setNow(after(CYCLE_END, -60_000));
        await c.clock('call_1', 60);
        await c.setNow(CYCLE_END);
        expect((await c.roll()).heldMilli).toBe(price('voice_in', 60) + AHEAD);
        await c.count('call_1', { billedSeconds: 120 });
        expect(await c.counters()).toMatchObject({ usedMilli: price('voice_in', 120), heldMilli: 0 });
      });

      test('a text of last month that failed since doesn’t change this month’s use', async (c) => {
        await c.seed({ paidUntil: NEXT_END });
        await c.use(use('text_sent', 'a', 3));
        await c.setNow(CYCLE_END);
        await c.roll();
        expect((await c.use(use('text_sent', 'a', 0))).chargedMilli).toBe(0);
        expect(await c.counters()).toMatchObject({ usedMilli: 0, textSegments: 0, remainingMilli: month('pro') });
      });
    });

    describe('managed terms', () => {
      test('are answered for a managed account only', async (c) => {
        await c.seed({ state: 'managed' });
        expect(await c.terms()).toEqual(MANAGED);
        await c.seed();
        expect(await c.terms()).toBe(null);
        await domainError(c.change({ outboundAllowed: false }), 'conflict');
      });

      test('change alone what is given, and the month’s credits move by the difference', async (c) => {
        const before = managedMonth(MANAGED);
        await c.seed({ state: 'managed', remainingMilli: before - 1_000, usedMilli: 1_000 });
        const allowances = { ...MANAGED.allowances, voiceMinutes: 200 };
        const more = { ...MANAGED, allowances };
        expect(await c.change({ allowances })).toEqual(more);
        expect(await c.counters()).toMatchObject({
          includedMilli: managedMonth(more),
          remainingMilli: managedMonth(more) - 1_000,
        });
        const agreed = { ...allowances, aiCredits: 20 };
        expect((await c.change({ allowances: agreed, callLimitSeconds: 600 })).allowances).toEqual(agreed);
        expect(await c.counters()).toMatchObject({ includedMilli: 20_000, remainingMilli: 19_000 });
        expect((await c.effect()).callLimitSeconds).toBe(600);
        await c.change({ allowances: { ...allowances, aiCredits: 0 }, callLimitSeconds: null, outboundAllowed: false });
        expect(await c.counters()).toMatchObject({ remainingMilli: 0, usedMilli: 1_000 });
        expect(await c.effect()).toMatchObject({
          outbound: 'off',
          callLimitSeconds: planOnSale(catalog, 'enterprise').call_limit_seconds,
        });
      });

      test('refuse what is no allowance or call limit, changing nothing', async (c) => {
        await c.seed({ state: 'managed' });
        const { allowances } = MANAGED;
        for (const changes of [
          { allowances: { ...allowances, voiceMinutes: -1 } },
          { allowances: { ...allowances, aiCredits: 1.5 } },
          { callLimitSeconds: 0 },
        ]) {
          await domainError(c.change(changes), 'invalid_input');
        }
        expect(await c.terms()).toEqual(MANAGED);
      });
    });

    test('one organization’s use never touches another’s', async (c) => {
      await c.seed();
      await c.seed({ plan: 'starter' }, ORG_B);
      const before = await c.counters(ORG_B);
      await c.clock('call_1', 30);
      await c.count('call_1');
      await c.use(use('text_sent', 'a', 5));
      expect(await c.counters(ORG_B)).toEqual(before);
    });
  });
}

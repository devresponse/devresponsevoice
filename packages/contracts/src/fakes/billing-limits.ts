// BillingLimits (W1-LIM; 14.4 "What counts", 14.5 "Limits and the account's states") in memory, for
// the tests of its callers: call setup (W1-SETUP), the dialer (W2-DIAL), the runner's clock (W1-RUN)
// and TaskService. Each organization's account is seeded with its state, plan, cycle, cap and what
// the cycle has counted (seedAccount); the fake keeps the counters, the calls in progress and the
// 14.5 state table against its clock. It passes billingLimitsContract (suites/billing-limits.ts).
//
// Cycles: roll-over is BillingLimits.rollCycle, which W1-LIM's own job runs (BL-6; QUESTIONS.md Q236).
// The fake also stands in for that job, so its callers' tests can run past a cycle's end: when the
// clock reaches the cycle's end, it opens the next monthly cycle with its counters at zero. A test can
// hold an organization's cycle instead (holdCycle), as when the job hasn't run yet: the fake then
// reads and counts into the ended cycle, as W1-LIM's service does, until rollCycle is called, and a reservation refused for the minutes answers now plus
// a short delay, never the past cycle end (OutboundReservation.nextAttemptAt; QUESTIONS.md Q159). An
// organization never seeded is on Free (14.5 `free`), its cycle starting when the fake first reads it.

import type { CallId, Direction, Money, OrgId, OrgTransaction, PaidBy } from '../common.ts';
import {
  BILLING_LIMITS,
  BILLING_METERING,
  OUTBOUND_CAPS,
  OUTBOUND_DIALING,
  PLAN_CALL_LIMIT_SECONDS,
} from '../constants.ts';
import {
  type AllowanceUseCheck,
  type AllowanceUseInput,
  BILLING_CALLBACKS_AND_REMINDERS_PURPOSES,
  type BillingAccountEffect,
  type BillingCycleCounters,
  type BillingLimits,
  type CallClockInput,
  type CallClockReading,
  type CountableCallUsage,
  type CountableTextSegments,
  type CountedCallUsage,
  type InboundLimitCheck,
  type InboundLimitInput,
  type ManagedTerms,
  type ManagedTermsChanges,
  type OutboundReservation,
  type OutboundReservationInput,
  type OutboundReservationRefusal,
} from '../domains/billing-limits.ts';
import { DomainError } from '../domains/errors.ts';
import type { BillingLimitsAccountSeed, BillingLimitsPlanSeed } from '../suites/billing-limits.ts';
import { BillingAccountStateSchema } from '../vendors/billing-provider.ts';
import { REFERENCE_MAY_CALL_SHORT_DELAYS_MS } from './rules.ts';

/** Where the fake's default clock stands still: 2026-01-01T00:00:00Z. */
const FAKE_LIMITS_EPOCH_MS = Date.UTC(2026, 0, 1);
const DAY_MS = 86_400_000;
const GRACE_MS = BILLING_LIMITS.PAST_DUE_GRACE_DAYS * DAY_MS;
/** The dialer's reservation (14.5: "Reserves 5 minutes"). */
const RESERVED_SECONDS = OUTBOUND_DIALING.RESERVED_SECONDS;
/** Overage is rated in whole minutes, rounded up over the cycle (14.4 "Overage minutes"). */
const OVERAGE_UNIT_SECONDS = BILLING_METERING.OVERAGE_UNIT_SECONDS;
/**
 * The short delay after now that a reservation refused for the minutes answers once its cycle has
 * ended and isn't rolled over yet (holdCycle; OutboundReservation.nextAttemptAt): the reference
 * mayCall's short delay for `outbound_minutes_cap` then. Not a design number: the fakes' own choice,
 * within the 15 minutes MayCall step 6 allows (QUESTIONS.md Q157).
 */
const HELD_CYCLE_RETRY_MS = REFERENCE_MAY_CALL_SHORT_DELAYS_MS.CALLS_AT_ONCE;

/**
 * A Free plan's allowances (14.3) and call limit (IN-6): what applies on `free` and wherever 14.5 says
 * "Free limits". A call limit left out is PLAN_CALL_LIMIT_SECONDS.
 */
type FreeAllowances = Pick<BillingLimitsPlanSeed, 'voiceMinutes' | 'textSegments' | 'transfers' | 'callLimitSeconds'>;

/**
 * The Free plan of 14.3's draft launch catalog: 30 voice minutes, 10 text segments and 2 transfers a
 * cycle, and calls of up to 30 minutes (review item 47). Catalog data (W4-CAT's `billing/catalog.json`),
 * not a constant of the design: a test may pass its own with FakeBillingLimitsOptions.freePlan.
 */
export const FAKE_BILLING_LIMITS_FREE_PLAN: FreeAllowances = {
  voiceMinutes: 30,
  textSegments: 10,
  transfers: 2,
  callLimitSeconds: PLAN_CALL_LIMIT_SECONDS,
};

/** How a FakeBillingLimits is built. */
export interface FakeBillingLimitsOptions {
  /**
   * The service's clock (BillingLimits: "with the service's clock"). Default: stopped at
   * 2026-01-01T00:00:00Z, so that runs are deterministic; a test that runs past a cycle's end or a
   * grace period gives a clock it can move.
   */
  now?: () => Date;
  /** The Free plan's allowances (14.3). Default FAKE_BILLING_LIMITS_FREE_PLAN. */
  freePlan?: FreeAllowances;
}

/**
 * What FakeBillingLimits.seedAccount takes: BillingLimitsAccountSeed, the suite driver's seed, where
 * everything but `state` may be left out. Defaults: no plan (only `free` may have none), a cycle from
 * now to a month later, no cap, `pastDueSince` now on `past_due`, `paidUntil` the cycle's end on
 * `canceled` (a monthly plan, whose paid period is its cycle), no managed overage, not suspended,
 * nothing counted.
 */
export type FakeBillingLimitsSeed = Pick<BillingLimitsAccountSeed, 'state'> &
  Partial<Omit<BillingLimitsAccountSeed, 'state' | 'used'>> & {
    used?: Partial<BillingLimitsAccountSeed['used']>;
  };

/** What FakeBillingLimits.updateAccount changes; the cycle, its counters and the calls in progress stay. */
export type FakeBillingLimitsAccountChanges = Partial<
  Pick<
    BillingLimitsAccountSeed,
    'state' | 'plan' | 'cap' | 'pastDueSince' | 'paidUntil' | 'overageAllowed' | 'suspended'
  >
>;

/** A call in progress as the fake holds it (14.5): its reservation and its latest reading. */
export interface FakeBillingLimitsCall {
  callId: CallId;
  direction: Direction;
  paidBy: PaidBy;
  /** The dialer's reservation: 300 s for an outbound call reserveOutbound took, else 0. */
  reservedSeconds: number;
  /** The latest connected seconds clock was given, rounded up to the second (14.4). */
  connectedSeconds: number;
}

type Used = BillingLimitsAccountSeed['used'];

interface Account {
  state: BillingAccountEffect['state'];
  plan: BillingLimitsPlanSeed | null;
  cap: Money | null;
  pastDueSince: number | null;
  /** `canceled`: the end of the period paid for, until which the paid plan applies (14.5; QUESTIONS.md Q235). */
  paidUntil: number | null;
  overageAllowed: boolean;
  suspended: boolean;
  /** The seeded cycle's end: later cycles are whole months from it (BL-6). */
  anchorEnd: number;
  /** 0 for the seeded cycle, then one more for each cycle opened since. */
  cycleIndex: number;
  cycleStart: number;
  cycleEnd: number;
  used: Used;
  live: Map<CallId, FakeBillingLimitsCall>;
  /** Calls reserveOutbound reserved for, so a second reservation answers the first (reserveOutbound). */
  reserved: Set<CallId>;
  counted: Map<CallId, CountedCallUsage>;
  /** Each text's last count, so a later one moves the counter by the difference (14.4). */
  texts: Map<string, { segments: number; paidBy: PaidBy }>;
}

/** What the account may still use now. */
interface Balance {
  includedSeconds: number;
  allowanceLeft: number;
  /** What the cap still allows past the allowance, in whole overage minutes' seconds; Infinity with no limit, 0 without overage. */
  capRoom: number;
  /** Outbound's share of the included seconds (14.4: at most 50%). */
  shareSeconds: number;
}

/**
 * BillingLimits in memory (W1-LIM; 14.4, 14.5).
 *
 * - Effect: the 14.5 table (BillingAccountEffect), from the seeded state, `pastDueSince` (7 days of
 *   grace) and a `canceled` account's `paidUntil`, the end of the period it paid for, which is the
 *   end of the cycle it was canceled in unless the seed or the update says otherwise (a yearly plan).
 * - checkUse: one more text segment or transfer, by BillingLimits.checkUse's five steps, on the
 *   counted usage only.
 * - rollCycle: opens the cycle the clock falls in, also for a held organization, and answers its
 *   counters.
 * - Balance: the allowance left (the plan's, the operator's or the Free plan's minutes, by `limits`),
 *   plus, where overage is allowed (`overageAllowed`, for inbound and outbound alike), what the cap
 *   still allows: its amount less the cycle's text and transfer overage, in whole minutes at the
 *   overage rate, less the overage seconds counted. No cap, or no overage prices, is no limit. Calls
 *   in progress hold what they used, and an outbound one at least its 300 s reservation, out of that
 *   balance (own-key calls hold none of it) and out of outbound's 50% share (every outbound call,
 *   whoever pays).
 * - countCall: free calls first (rejected, an unanswered outbound call, under 10 s), then own-key
 *   seconds to `ownKeySeconds`, then the allowance, an outbound call drawing no more than what's left
 *   of the share by `outboundSeconds` of every payer; the rest is overage. `answered` is read for
 *   outbound calls only. Connected transfers always count.
 * - A suspended organization's clock reads 0 for every call, own key included, after recording the
 *   reading: it takes no calls in or out, so the runner wraps them up (BillingLimits.clock).
 * - A reservation refused for the minutes answers the cycle's end, which is after now unless a test
 *   holds the cycle past it (holdCycle); then now plus
 *   REFERENCE_MAY_CALL_SHORT_DELAYS_MS.CALLS_AT_ONCE (OutboundReservation.nextAttemptAt).
 *
 * - Managed terms: a managed account's seeded plan is its terms (BillingLimits.managedTerms), with no
 *   numbers when the seed gives none. changeManagedTerms edits that plan in place, keeping the cycle,
 *   its counters and the calls in progress; turning outbound on gives `all` unless it had outbound.
 *
 * Test controls: `seedAccount`, `updateAccount`, `holdCycle`, `callsInProgress`.
 */
export class FakeBillingLimits implements BillingLimits {
  readonly #now: () => Date;
  readonly #free: FreeAllowances;
  readonly #accounts = new Map<OrgId, Account>();
  /** Organizations whose cycle stays in place past its end, as before W1-LIM's job runs rollCycle (holdCycle). */
  readonly #held = new Set<OrgId>();

  constructor(options: FakeBillingLimitsOptions = {}) {
    this.#now = options.now ?? (() => new Date(FAKE_LIMITS_EPOCH_MS));
    const free = options.freePlan ?? FAKE_BILLING_LIMITS_FREE_PLAN;
    wholeNumber('freePlan.voiceMinutes', free.voiceMinutes);
    wholeNumber('freePlan.textSegments', free.textSegments);
    wholeNumber('freePlan.transfers', free.transfers);
    if (free.callLimitSeconds !== undefined) positiveWholeNumber('freePlan.callLimitSeconds', free.callLimitSeconds);
    this.#free = { ...free };
  }

  async effect(tx: OrgTransaction): Promise<BillingAccountEffect> {
    return this.#read(tx).effect;
  }

  async counters(tx: OrgTransaction): Promise<BillingCycleCounters> {
    const { account, balance } = this.#read(tx);
    return {
      cycleStart: new Date(account.cycleStart),
      cycleEnd: new Date(account.cycleEnd),
      includedSeconds: balance.includedSeconds,
      ...account.used,
      heldOutboundSeconds: outboundHeld(account, null),
    };
  }

  async checkInbound(tx: OrgTransaction, input: InboundLimitInput): Promise<InboundLimitCheck> {
    const { account, effect, balance } = this.#read(tx);
    if (effect.suspended) return { allowed: false, reason: 'suspended' };
    if (input.paidBy === 'org' || balance.capRoom === Number.POSITIVE_INFINITY) {
      return { allowed: true, secondsLeft: null };
    }
    const left = balance.allowanceLeft + balance.capRoom - balanceHeld(account, null);
    if (left > 0) return { allowed: true, secondsLeft: left };
    return { allowed: false, reason: effect.overageAllowed ? 'cap_reached' : 'out_of_minutes' };
  }

  async reserveOutbound(tx: OrgTransaction, input: OutboundReservationInput): Promise<OutboundReservation> {
    const { account, effect, balance, now } = this.#read(tx);
    if (account.reserved.has(input.callId) || account.counted.has(input.callId)) {
      return { reserved: true, seconds: RESERVED_SECONDS };
    }
    // The minutes come back when the cycle ends; a cycle held past its end, before rollCycle rolls it
    // over, is tried again shortly, never at its past end (QUESTIONS.md Q126, Q157, Q159).
    const minutesBack = account.cycleEnd > now ? account.cycleEnd : now + HELD_CYCLE_RETRY_MS;
    const refuse = (reason: OutboundReservationRefusal, untilMinutesBack: boolean): OutboundReservation => ({
      reserved: false,
      reason,
      nextAttemptAt: untilMinutesBack ? new Date(minutesBack) : null,
    });
    if (effect.suspended) return refuse('org_suspended', false);
    if (effect.outbound === 'off') return refuse('outbound_not_in_plan', false);
    if (effect.outbound === 'paused') return refuse('outbound_paused', false);
    if (
      effect.outbound === 'callbacks_and_reminders' &&
      !BILLING_CALLBACKS_AND_REMINDERS_PURPOSES.includes(input.purpose)
    ) {
      return refuse('purpose_not_in_plan', false);
    }
    if (account.used.outboundSeconds + outboundHeld(account, null) + RESERVED_SECONDS > balance.shareSeconds) {
      return refuse('outbound_minutes_cap', true);
    }
    if (input.paidBy === 'deployment' && balance.capRoom !== Number.POSITIVE_INFINITY) {
      const left = balance.allowanceLeft + balance.capRoom - balanceHeld(account, null);
      if (left < RESERVED_SECONDS)
        return refuse(effect.overageAllowed ? 'spending_cap_reached' : 'no_minutes_left', true);
    }
    const reading = account.live.get(input.callId)?.connectedSeconds ?? 0;
    account.live.set(input.callId, {
      callId: input.callId,
      direction: 'outbound',
      paidBy: input.paidBy,
      reservedSeconds: RESERVED_SECONDS,
      connectedSeconds: reading,
    });
    account.reserved.add(input.callId);
    return { reserved: true, seconds: RESERVED_SECONDS };
  }

  async clock(tx: OrgTransaction, input: CallClockInput): Promise<CallClockReading> {
    const { account, effect, balance } = this.#read(tx);
    if (account.counted.has(input.callId)) return { secondsLeft: 0 };
    if (!Number.isFinite(input.connectedSeconds) || input.connectedSeconds < 0) {
      throw new TypeError('connectedSeconds must be a finite number of seconds, 0 or more');
    }
    const earlier = account.live.get(input.callId);
    const used = Math.max(earlier?.connectedSeconds ?? 0, Math.ceil(input.connectedSeconds));
    account.live.set(input.callId, {
      callId: input.callId,
      direction: input.direction,
      paidBy: input.paidBy,
      reservedSeconds: earlier?.reservedSeconds ?? 0,
      connectedSeconds: used,
    });
    if (effect.suspended) return { secondsLeft: 0 };
    const balanceLeft =
      input.paidBy === 'org' || balance.capRoom === Number.POSITIVE_INFINITY
        ? null
        : balance.allowanceLeft + balance.capRoom - balanceHeld(account, input.callId) - used;
    if (input.direction === 'inbound') return { secondsLeft: balanceLeft === null ? null : Math.max(0, balanceLeft) };
    const shareLeft = balance.shareSeconds - account.used.outboundSeconds - outboundHeld(account, input.callId) - used;
    return { secondsLeft: Math.max(0, balanceLeft === null ? shareLeft : Math.min(shareLeft, balanceLeft)) };
  }

  async countCall(tx: OrgTransaction, usage: CountableCallUsage): Promise<CountedCallUsage> {
    const { account, balance } = this.#read(tx);
    const earlier = account.counted.get(usage.callId);
    if (earlier !== undefined) return { ...earlier };
    wholeNumber('billedSeconds', usage.billedSeconds);
    wholeNumber('transfersConnected', usage.transfersConnected);
    account.live.delete(usage.callId);
    const free: CountedCallUsage['free'] = usage.rejected
      ? 'rejected'
      : usage.direction === 'outbound' && !usage.answered
        ? 'unanswered'
        : usage.billedSeconds < BILLING_METERING.FREE_CALL_UNDER_SECONDS
          ? 'under_10_seconds'
          : null;
    const result: CountedCallUsage = {
      callId: usage.callId,
      allowanceSeconds: 0,
      overageSeconds: 0,
      ownKeySeconds: 0,
      transfers: usage.transfersConnected,
      free,
    };
    if (free === null) {
      const seconds = usage.billedSeconds;
      if (usage.paidBy === 'org') {
        result.ownKeySeconds = seconds;
      } else {
        let draw = Math.min(seconds, balance.allowanceLeft);
        if (usage.direction === 'outbound') {
          draw = Math.min(draw, Math.max(0, balance.shareSeconds - account.used.outboundSeconds));
        }
        result.allowanceSeconds = draw;
        result.overageSeconds = seconds - draw;
      }
      account.used.allowanceSeconds += result.allowanceSeconds;
      account.used.overageSeconds += result.overageSeconds;
      account.used.ownKeySeconds += result.ownKeySeconds;
      if (usage.direction === 'outbound') account.used.outboundSeconds += seconds;
    }
    account.used.transfers += result.transfers;
    account.counted.set(usage.callId, result);
    return { ...result };
  }

  async checkUse(tx: OrgTransaction, input: AllowanceUseInput): Promise<AllowanceUseCheck> {
    if (input.kind !== 'text_segment' && input.kind !== 'transfer') {
      throw new TypeError('checkUse is asked about a text_segment or a transfer');
    }
    const { account, effect } = this.#read(tx);
    if (effect.suspended) return { allowed: false, reason: 'suspended' };
    if (input.kind === 'text_segment' && input.paidBy === 'org') return { allowed: true };
    const allowances = this.#allowances(account, effect);
    const text = input.kind === 'text_segment';
    const used = text ? account.used.textSegments : account.used.transfers;
    if (used < (text ? allowances.textSegments : allowances.transfers)) return { allowed: true };
    if (!effect.overageAllowed) return { allowed: false, reason: 'allowance_used' };
    const prices = effect.limits === 'free' ? null : (account.plan?.overage ?? null);
    if (account.cap === null || prices === null) return { allowed: true };
    // BL-8: the cap is on all of the cycle's overage, priced as 14.4 rates it.
    const spent =
      Math.ceil(account.used.overageSeconds / OVERAGE_UNIT_SECONDS) * prices.perMinute.amountMinor +
      Math.max(0, account.used.textSegments - allowances.textSegments) * prices.perTextSegment.amountMinor +
      Math.max(0, account.used.transfers - allowances.transfers) * prices.perTransfer.amountMinor;
    const price = text ? prices.perTextSegment.amountMinor : prices.perTransfer.amountMinor;
    if (spent + price > account.cap.amountMinor) return { allowed: false, reason: 'cap_reached' };
    return { allowed: true };
  }

  async rollCycle(tx: OrgTransaction): Promise<BillingCycleCounters> {
    const now = this.#now().getTime();
    roll(this.#account(tx.orgId, now), now);
    return this.counters(tx);
  }

  async countTextSegments(tx: OrgTransaction, input: CountableTextSegments): Promise<void> {
    const { account } = this.#read(tx);
    wholeNumber('segments', input.segments);
    const move = (paidBy: PaidBy, segments: number): void => {
      const counter = paidBy === 'org' ? 'ownKeyTextSegments' : 'textSegments';
      account.used[counter] = Math.max(0, account.used[counter] + segments);
    };
    const earlier = account.texts.get(input.carrierMessageId);
    if (earlier !== undefined) move(earlier.paidBy, -earlier.segments);
    move(input.paidBy, input.segments);
    account.texts.set(input.carrierMessageId, { segments: input.segments, paidBy: input.paidBy });
  }

  async managedTerms(tx: OrgTransaction): Promise<ManagedTerms | null> {
    const { account } = this.#read(tx);
    return termsOf(account);
  }

  async changeManagedTerms(tx: OrgTransaction, changes: ManagedTermsChanges): Promise<ManagedTerms> {
    const { account } = this.#read(tx);
    const plan = account.state === 'managed' ? account.plan : null;
    if (plan === null) {
      throw new DomainError('conflict', "This organization isn't on a managed plan.");
    }
    const next: BillingLimitsPlanSeed = structuredClone(plan);
    try {
      if (changes.allowances !== undefined) {
        const { voiceMinutes, textSegments, transfers, phoneNumbers } = changes.allowances;
        for (const [name, value] of Object.entries({ voiceMinutes, textSegments, transfers, phoneNumbers })) {
          wholeNumber(`allowances.${name}`, value);
        }
        Object.assign(next, { voiceMinutes, textSegments, transfers, phoneNumbers });
      }
      if (changes.callLimitSeconds !== undefined) {
        if (changes.callLimitSeconds === null) delete next.callLimitSeconds;
        else {
          positiveWholeNumber('callLimitSeconds', changes.callLimitSeconds);
          next.callLimitSeconds = changes.callLimitSeconds;
        }
      }
    } catch (error) {
      throw new DomainError('invalid_input', error instanceof Error ? error.message : String(error));
    }
    if (changes.outboundAllowed === false) next.outbound = 'off';
    if (changes.outboundAllowed === true && next.outbound === 'off') next.outbound = 'all';
    account.plan = next;
    return termsOf(account) as ManagedTerms;
  }

  /**
   * Test control: the organization's account, cycle and counters, replacing what it had, with no call
   * in progress. Throws a TypeError for an unknown state, a missing plan, a cycle that doesn't end
   * after it starts, a negative or fractional count, or a cap in another currency than the prices.
   */
  seedAccount(orgId: OrgId, seed: FakeBillingLimitsSeed): void {
    const now = this.#now().getTime();
    const cycleStart = time('cycleStart', seed.cycleStart ?? new Date(now));
    const cycleEnd = time('cycleEnd', seed.cycleEnd ?? new Date(addMonths(cycleStart, 1)));
    if (cycleEnd <= cycleStart) throw new TypeError('cycleEnd must come after cycleStart');
    const used: Used = {
      allowanceSeconds: 0,
      overageSeconds: 0,
      ownKeySeconds: 0,
      outboundSeconds: 0,
      textSegments: 0,
      ownKeyTextSegments: 0,
      transfers: 0,
      ...seed.used,
    };
    for (const [name, value] of Object.entries(used)) wholeNumber(`used.${name}`, value);
    const account: Account = {
      state: 'free',
      plan: null,
      cap: null,
      pastDueSince: null,
      paidUntil: null,
      overageAllowed: false,
      suspended: false,
      anchorEnd: cycleEnd,
      cycleIndex: 0,
      cycleStart,
      cycleEnd,
      used,
      live: new Map(),
      reserved: new Set(),
      counted: new Map(),
      texts: new Map(),
    };
    applyChanges(account, seed, now);
    this.#accounts.set(orgId, account);
  }

  /**
   * Test control: changes the account as a provider webhook or the operator would (a payment failing,
   * a cancellation, a new cap, a suspension), keeping its cycle, counters and calls in progress. A
   * change to `canceled` keeps the paid plan until `paidUntil`, or without one until the current cycle
   * ends, as on a monthly plan; to `past_due` without
   * `pastDueSince`, from now. Throws a TypeError as seedAccount does.
   */
  updateAccount(orgId: OrgId, changes: FakeBillingLimitsAccountChanges): void {
    const account = this.#account(orgId, this.#now().getTime());
    applyChanges(account, changes, this.#now().getTime());
  }

  /**
   * Test control: keeps the organization's cycle in place past its end, as it stays until
   * W1-LIM's job runs rollCycle (QUESTIONS.md Q159, Q236); with `held` false, the fake opens the
   * cycle the clock falls in at its next read, as the job running late does. While held, every
   * method but rollCycle reads and counts into the ended cycle, as W1-LIM's service does, and a reservation refused
   * for the minutes answers now plus REFERENCE_MAY_CALL_SHORT_DELAYS_MS.CALLS_AT_ONCE
   * (OutboundReservation.nextAttemptAt). Kept across seedAccount and updateAccount.
   */
  holdCycle(orgId: OrgId, held = true): void {
    if (held) this.#held.add(orgId);
    else this.#held.delete(orgId);
  }

  /** Test control: the organization's calls in progress, with what each holds (copies). */
  callsInProgress(orgId: OrgId): FakeBillingLimitsCall[] {
    const account = this.#account(orgId, this.#now().getTime());
    return [...account.live.values()].map((call) => ({ ...call }));
  }

  /** The organization's account at the clock's time, with its effect and balance, and that time. */
  #read(tx: OrgTransaction): { account: Account; effect: BillingAccountEffect; balance: Balance; now: number } {
    const now = this.#now().getTime();
    const account = this.#account(tx.orgId, now);
    const effect = effectOf(account, now, this.#free.callLimitSeconds ?? PLAN_CALL_LIMIT_SECONDS);
    return { account, effect, balance: this.#balance(account, effect), now };
  }

  /**
   * The account, made `free` if never seeded, in the cycle the time falls in (BL-6; standing in for
   * W1-LIM's job, which runs rollCycle), or in its held cycle (holdCycle).
   */
  #account(orgId: OrgId, now: number): Account {
    let account = this.#accounts.get(orgId);
    if (account === undefined) {
      this.seedAccount(orgId, { state: 'free', cycleStart: new Date(now) });
      account = this.#accounts.get(orgId);
      if (account === undefined) throw new Error('unreachable: the account was just seeded');
    }
    if (!this.#held.has(orgId)) roll(account, now);
    return account;
  }

  /** The allowances that apply now: the Free plan's on Free limits, else the plan's or the operator's. */
  #allowances(account: Account, effect: BillingAccountEffect): FreeAllowances {
    return effect.limits === 'free' || account.plan === null ? this.#free : account.plan;
  }

  #balance(account: Account, effect: BillingAccountEffect): Balance {
    const allowances = this.#allowances(account, effect);
    const includedSeconds = allowances.voiceMinutes * 60;
    const allowanceLeft = Math.max(0, includedSeconds - account.used.allowanceSeconds);
    const shareSeconds = Math.floor(includedSeconds * OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO);
    const prices = effect.limits === 'free' ? null : (account.plan?.overage ?? null);
    let capRoom = 0;
    if (effect.overageAllowed) {
      if (account.cap === null || prices === null || prices.perMinute.amountMinor <= 0) {
        capRoom = Number.POSITIVE_INFINITY;
      } else {
        // BL-8: the cap is on the cycle's overage, so the text segments and transfers past their
        // allowance spend it first; the minutes it still pays for are whole ones (14.4).
        const textOverage = Math.max(0, account.used.textSegments - allowances.textSegments);
        const transferOverage = Math.max(0, account.used.transfers - allowances.transfers);
        const spent =
          textOverage * prices.perTextSegment.amountMinor + transferOverage * prices.perTransfer.amountMinor;
        const minutes = Math.max(0, Math.floor((account.cap.amountMinor - spent) / prices.perMinute.amountMinor));
        capRoom = Math.max(0, minutes * OVERAGE_UNIT_SECONDS - account.used.overageSeconds);
      }
    }
    return { includedSeconds, allowanceLeft, capRoom, shareSeconds };
  }
}

/**
 * Opens the cycle the instant falls in, with its counters at zero, when the account's cycle has ended
 * (BillingLimits.rollCycle; BL-6): whole months from the seeded cycle's end, on the same day of the
 * month or the month's last.
 */
function roll(account: Account, now: number): void {
  while (now >= account.cycleEnd) {
    account.cycleIndex += 1;
    account.cycleStart = account.cycleEnd;
    account.cycleEnd = addMonths(account.anchorEnd, account.cycleIndex);
    account.used = {
      allowanceSeconds: 0,
      overageSeconds: 0,
      ownKeySeconds: 0,
      outboundSeconds: 0,
      textSegments: 0,
      ownKeyTextSegments: 0,
      transfers: 0,
    };
  }
}

/**
 * The 14.5 table for the account at the instant (BillingAccountEffect), with the call limit of the
 * allowances that apply: the plan's or the operator's, else `freeCallLimit` on Free limits.
 */
function effectOf(account: Account, now: number, freeCallLimit: number): BillingAccountEffect {
  const priced = (account.plan?.overage ?? null) !== null;
  const planOutbound = account.plan?.outbound ?? 'off';
  let limits: BillingAccountEffect['limits'] = 'free';
  let overageAllowed = false;
  let outbound: BillingAccountEffect['outbound'] = 'off';
  let graceEndsAt: Date | null = null;
  switch (account.state) {
    case 'free':
      break;
    case 'managed':
      limits = 'managed';
      overageAllowed = account.overageAllowed;
      outbound = planOutbound;
      break;
    case 'active':
      limits = 'plan';
      overageAllowed = priced;
      outbound = planOutbound;
      break;
    case 'past_due': {
      const graceEnd = (account.pastDueSince ?? now) + GRACE_MS;
      graceEndsAt = new Date(graceEnd);
      outbound = 'paused';
      if (now < graceEnd) {
        limits = 'plan';
        overageAllowed = priced;
      }
      break;
    }
    case 'canceled':
      if (now < (account.paidUntil ?? account.cycleEnd)) {
        limits = 'plan';
        overageAllowed = priced;
        outbound = planOutbound;
      }
      break;
  }
  const planCallLimit = account.plan?.callLimitSeconds ?? PLAN_CALL_LIMIT_SECONDS;
  return {
    state: account.state,
    suspended: account.suspended,
    limits,
    callLimitSeconds: limits === 'free' ? freeCallLimit : planCallLimit,
    overageAllowed,
    outbound,
    graceEndsAt,
    paidUntil: account.state === 'canceled' ? new Date(account.paidUntil ?? account.cycleEnd) : null,
    cycleStart: new Date(account.cycleStart),
    cycleEnd: new Date(account.cycleEnd),
  };
}

/** Applies a seed's or an update's account fields, checking the result. */
/** A managed account's terms (BillingLimits.managedTerms), or null for any other account. */
function termsOf(account: Account): ManagedTerms | null {
  const plan = account.plan;
  if (account.state !== 'managed' || plan === null) return null;
  return {
    allowances: {
      voiceMinutes: plan.voiceMinutes,
      textSegments: plan.textSegments,
      transfers: plan.transfers,
      phoneNumbers: plan.phoneNumbers ?? 0,
    },
    callLimitSeconds: plan.callLimitSeconds ?? null,
    outboundAllowed: plan.outbound !== 'off',
  };
}

function applyChanges(account: Account, changes: FakeBillingLimitsAccountChanges, now: number): void {
  const state = changes.state ?? account.state;
  if (!BillingAccountStateSchema.safeParse(state).success) throw new TypeError(`unknown account state: ${state}`);
  const plan = changes.plan === undefined ? account.plan : changes.plan;
  if (plan === null && state !== 'free') throw new TypeError(`a ${state} account needs its plan`);
  if (plan !== null) checkPlan(plan);
  const cap = changes.cap === undefined ? account.cap : changes.cap;
  if (cap !== null) {
    wholeNumber('cap.amountMinor', cap.amountMinor);
    const currencies = plan?.overage
      ? [plan.overage.perMinute, plan.overage.perTextSegment, plan.overage.perTransfer].map((m) => m.currency)
      : [];
    if (currencies.some((currency) => currency !== cap.currency)) {
      throw new TypeError("the cap must be in the overage prices' currency");
    }
  }
  let pastDueSince =
    changes.pastDueSince === undefined ? account.pastDueSince : (changes.pastDueSince?.getTime() ?? null);
  if (pastDueSince !== null && Number.isNaN(pastDueSince)) throw new TypeError('pastDueSince must be a valid date');
  if (state === 'past_due' && pastDueSince === null) pastDueSince = now;
  if (state !== 'past_due') pastDueSince = null;
  // 14.5: a canceled plan keeps going until the period paid for ends: the date given, else the one
  // it already had, else the end of the cycle it was canceled in, as on a monthly plan (Q235).
  const givenPaidUntil =
    changes.paidUntil === undefined || changes.paidUntil === null ? null : changes.paidUntil.getTime();
  if (givenPaidUntil !== null && Number.isNaN(givenPaidUntil)) throw new TypeError('paidUntil must be a valid date');
  const paidUntil =
    state !== 'canceled'
      ? null
      : (givenPaidUntil ?? (account.state === 'canceled' ? account.paidUntil : account.cycleEnd));
  account.state = state;
  account.plan = plan === null ? null : structuredClone(plan);
  account.cap = cap === null ? null : { ...cap };
  account.pastDueSince = pastDueSince;
  account.paidUntil = paidUntil;
  account.overageAllowed = changes.overageAllowed ?? account.overageAllowed;
  account.suspended = changes.suspended ?? account.suspended;
}

function checkPlan(plan: BillingLimitsPlanSeed): void {
  if (plan.callLimitSeconds !== undefined) positiveWholeNumber('plan.callLimitSeconds', plan.callLimitSeconds);
  wholeNumber('plan.voiceMinutes', plan.voiceMinutes);
  wholeNumber('plan.textSegments', plan.textSegments);
  wholeNumber('plan.transfers', plan.transfers);
  if (plan.phoneNumbers !== undefined) wholeNumber('plan.phoneNumbers', plan.phoneNumbers);
  if (!['off', 'callbacks_and_reminders', 'all'].includes(plan.outbound)) {
    throw new TypeError(`unknown plan outbound: ${plan.outbound}`);
  }
  if (plan.overage !== null) {
    for (const [name, price] of Object.entries(plan.overage)) wholeNumber(`plan.overage.${name}`, price.amountMinor);
  }
}

/** Everything a call in progress holds out of the balance: deployment-paid calls only (BL-7). */
function balanceHeld(account: Account, except: CallId | null): number {
  let held = 0;
  for (const call of account.live.values()) {
    if (call.callId !== except && call.paidBy === 'deployment') held += holds(call);
  }
  return held;
}

/** Everything outbound calls in progress hold out of outbound's share, whoever pays (14.4). */
function outboundHeld(account: Account, except: CallId | null): number {
  let held = 0;
  for (const call of account.live.values()) {
    if (call.callId !== except && call.direction === 'outbound') held += holds(call);
  }
  return held;
}

/** A call's reservation, or what it used when more (BillingCycleCounters.heldOutboundSeconds). */
function holds(call: FakeBillingLimitsCall): number {
  return Math.max(call.reservedSeconds, call.connectedSeconds);
}

/** The instant whole months later, on the same day of the month or the month's last (BL-6). */
function addMonths(instant: number, months: number): number {
  const date = new Date(instant);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(
    year,
    month,
    Math.min(date.getUTCDate(), lastDay),
    date.getUTCHours(),
    date.getUTCMinutes(),
    date.getUTCSeconds(),
    date.getUTCMilliseconds(),
  );
}

function time(name: string, date: Date): number {
  const ms = date.getTime();
  if (Number.isNaN(ms)) throw new TypeError(`${name} must be a valid date`);
  return ms;
}

function wholeNumber(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) throw new TypeError(`${name} must be a whole number, 0 or more`);
}

function positiveWholeNumber(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) throw new TypeError(`${name} must be a whole number, 1 or more`);
}

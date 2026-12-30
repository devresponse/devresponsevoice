// BillingLimits in memory (docs/design/billing-design.md, sections 3 and 5), for the tests of its
// callers: call setup, the dialer, the runner's clock, texts, chats and email. Each organization's
// account is seeded with its state, tier, month and credits (seedAccount). It passes
// billingLimitsContract (suites/billing-limits.ts).
//
// Months: rollCycle opens the next one, which the module's own job runs. The fake also stands in for
// that job, so its callers' tests can run past a month's end: when the clock reaches it, the next
// month opens. A test can hold an organization's month instead (holdCycle), as before the job has run.
// An organization never seeded is on Free, its month starting when the fake first reads it.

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
  type CatalogPlanVersion,
  type CreditRate,
  creditPrice,
  FREE_PLAN_KEY,
  MILLI_PER_CREDIT,
  type PlanFeature,
  unitsFor,
} from '../domains/billing-catalog.ts';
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
  type CountableUse,
  type CountedCallUsage,
  type CountedUse,
  type InboundLimitCheck,
  type InboundLimitInput,
  type ManagedTerms,
  type ManagedTermsChanges,
  type MeteredUse,
  type MeteredUseKind,
  managedCreditsMilli,
  type OutboundReservation,
  type OutboundReservationInput,
  type OutboundReservationRefusal,
  USE_FEATURES,
} from '../domains/billing-limits.ts';
import { featureRequired, type PlanLimitName, type PlanOffer, roomRequired } from '../domains/entitlements.ts';
import { DomainError } from '../domains/errors.ts';
import type { BillingLimitsAccountSeed } from '../suites/billing-limits.ts';
import { BillingAccountStateSchema } from '../vendors/billing-provider.ts';
import { agreedTier, FAKE_BILLING_CATALOG, planOnSale, rateOf } from './billing-catalog.ts';
import { REFERENCE_MAY_CALL_SHORT_DELAYS_MS } from './rules.ts';

/** Where the fake's default clock stands still: 2026-01-01T00:00:00Z. */
const FAKE_LIMITS_EPOCH_MS = Date.UTC(2026, 0, 1);
const DAY_MS = 86_400_000;
const GRACE_MS = BILLING_LIMITS.PAST_DUE_GRACE_DAYS * DAY_MS;
const RESERVED_SECONDS = OUTBOUND_DIALING.RESERVED_SECONDS;
const PAID_STATES = ['trial', 'active', 'past_due', 'canceled'];

export interface FakeBillingLimitsOptions {
  /** The service's clock. Default: stopped at 2026-01-01T00:00:00Z, so that runs are deterministic. */
  now?: () => Date;
  /** The tiers and credit prices. Default FAKE_BILLING_CATALOG. */
  catalog?: BillingCatalog;
  /**
   * The account of an organization no test seeded. Default Free, as in the service. Tests of what only
   * a paid tier has pass `{ state: 'active' }`, which is Pro.
   */
  unseeded?: FakeBillingLimitsSeed;
}

/**
 * What FakeBillingLimits.seedAccount takes: everything but `state` may be left out. Defaults: the Pro
 * tier in a paid state, a month from now, paid until it ends, a trial of the catalog's days, no terms
 * but the zero ones on `managed`, all of the month's credits left, and nothing used.
 */
export type FakeBillingLimitsSeed = Pick<BillingLimitsAccountSeed, 'state'> & Partial<BillingLimitsAccountSeed>;

/** What FakeBillingLimits.updateAccount changes; the month, its counters and the calls in progress stay. */
export type FakeBillingLimitsAccountChanges = Partial<
  Omit<BillingLimitsAccountSeed, 'cycleStart' | 'cycleEnd' | 'usedMilli' | 'outboundMilli'>
>;

/** A call in progress as the fake keeps it. */
export interface FakeBillingLimitsCall {
  callId: CallId;
  direction: CallClockInput['direction'];
  paidBy: PaidBy;
  /** 300 s for an outbound call reserveOutbound took, else 0. */
  reservedSeconds: number;
  /** The latest connected seconds clock was given, rounded up to the second. */
  connectedSeconds: number;
  /** What it holds now, in thousandths of a credit. */
  heldMilli: number;
}

type Counts = Omit<
  BillingCycleCounters,
  | 'cycleStart'
  | 'cycleEnd'
  | 'includedMilli'
  | 'remainingMilli'
  | 'heldMilli'
  | 'includedSeconds'
  | 'outboundSeconds'
  | 'heldOutboundSeconds'
>;

/** Credits with one end; null: never. */
interface Lot {
  milli: number;
  endsAt: number | null;
  month: boolean;
}

interface Account {
  state: BillingAccountEffect['state'];
  plan: string;
  managed: ManagedTerms | null;
  pastDueSince: number | null;
  paidUntil: number | null;
  trialEndsAt: number | null;
  suspended: boolean;
  /** The seeded month's end: later months are whole months from it. */
  anchorEnd: number;
  cycleIndex: number;
  cycleStart: number;
  cycleEnd: number;
  /** Whether the month's credits have come. */
  credited: boolean;
  includedMilli: number;
  outboundMilli: number;
  counts: Counts;
  lots: Lot[];
  holds: Map<string, { milli: number; until: number }>;
  live: Map<CallId, Omit<FakeBillingLimitsCall, 'heldMilli'>>;
  reserved: Set<CallId>;
  counted: Map<CallId, CountedCallUsage>;
  uses: Map<string, CountableUse & CountedUse & { cycleIndex: number; at: number }>;
}

const PRICED = {
  text_sent: 'text_sent',
  text_received: 'text_received',
  ai_chat_reply: 'ai_chat_reply',
  ai_email_reply: 'ai_email_reply',
  ai_text_reply: 'ai_text_reply',
} as const;

/**
 * BillingLimits in memory. Test controls: `seedAccount`, `updateAccount`, `addCredits`, `holdCycle`,
 * `callsInProgress`, `heldKeys`.
 */
export class FakeBillingLimits implements BillingLimits {
  readonly #now: () => Date;
  readonly #catalog: BillingCatalog;
  readonly #unseeded: FakeBillingLimitsSeed;
  readonly #accounts = new Map<OrgId, Account>();
  readonly #held = new Set<OrgId>();

  constructor(options: FakeBillingLimitsOptions = {}) {
    this.#now = options.now ?? (() => new Date(FAKE_LIMITS_EPOCH_MS));
    this.#catalog = options.catalog ?? FAKE_BILLING_CATALOG;
    this.#unseeded = options.unseeded ?? { state: 'free' };
  }

  async hasFeature(tx: OrgTransaction, feature: PlanFeature): Promise<boolean> {
    return this.#hasFeature(this.#read(tx).account, feature);
  }

  async requireFeature(tx: OrgTransaction, feature: PlanFeature): Promise<void> {
    const { account } = this.#read(tx);
    if (this.#hasFeature(account, feature)) return;
    const offer = this.#offer((terms) => terms.features.includes(feature));
    throw featureRequired(feature, this.#tierName(account), offer);
  }

  async limitOf(tx: OrgTransaction, limit: PlanLimitName): Promise<number | null> {
    const { account } = this.#read(tx);
    if (account.managed !== null) return limit === 'phone_numbers' ? account.managed.allowances.phoneNumbers : null;
    return this.#terms(account).limits?.[limit] ?? null;
  }

  async requireRoom(tx: OrgTransaction, limit: PlanLimitName, wanted: number): Promise<void> {
    const allowed = await this.limitOf(tx, limit);
    if (allowed === null || wanted <= allowed) return;
    const { account } = this.#read(tx);
    const offer = account.managed !== null ? null : this.#offer((terms) => (terms.limits?.[limit] ?? 0) >= wanted);
    throw roomRequired(limit, allowed, this.#tierName(account), offer);
  }

  async numberKeepDays(tx: OrgTransaction): Promise<number | null> {
    return this.#read(tx).account.managed === null ? PHONE_NUMBER_RELEASE.KEEP_DAYS : null;
  }

  async effect(tx: OrgTransaction): Promise<BillingAccountEffect> {
    return this.#read(tx).effect;
  }

  async counters(tx: OrgTransaction): Promise<BillingCycleCounters> {
    const { account } = this.#read(tx);
    const remaining = this.#remaining(account);
    const out = rateOf(this.#catalog, 'voice_out');
    return {
      cycleStart: new Date(account.cycleStart),
      cycleEnd: new Date(account.cycleEnd),
      includedMilli: account.includedMilli,
      ...account.counts,
      remainingMilli: remaining,
      heldMilli: this.#heldMilli(account, null),
      includedSeconds: unitsFor(out, account.counts.usedMilli + remaining),
      outboundSeconds: secondsOf(out, account.outboundMilli),
      heldOutboundSeconds: secondsOf(out, this.#outboundHeld(account, null)),
    };
  }

  async checkInbound(tx: OrgTransaction, input: InboundLimitInput): Promise<InboundLimitCheck> {
    const { account, effect } = this.#read(tx);
    if (effect.suspended) return { allowed: false, reason: 'suspended' };
    const left = unitsFor(this.#callRate('inbound', input.paidBy), this.#available(account, null));
    return left > 0 ? { allowed: true, secondsLeft: left } : { allowed: false, reason: 'out_of_minutes' };
  }

  async reserveOutbound(tx: OrgTransaction, input: OutboundReservationInput): Promise<OutboundReservation> {
    const { account, effect, now } = this.#read(tx);
    if (account.reserved.has(input.callId) || account.counted.has(input.callId)) {
      return { reserved: true, seconds: RESERVED_SECONDS };
    }
    const back = account.cycleEnd > now ? account.cycleEnd : now + REFERENCE_MAY_CALL_SHORT_DELAYS_MS.CALLS_AT_ONCE;
    const refuse = (reason: OutboundReservationRefusal, untilBack: boolean): OutboundReservation => ({
      reserved: false,
      reason,
      nextAttemptAt: untilBack ? new Date(back) : null,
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
    const price = creditPrice(this.#callRate('outbound', input.paidBy), RESERVED_SECONDS);
    if (price > this.#shareLeft(account, null)) return refuse('outbound_minutes_cap', true);
    if (price > this.#available(account, null)) return refuse('no_minutes_left', true);
    account.live.set(input.callId, {
      callId: input.callId,
      direction: 'outbound',
      paidBy: input.paidBy,
      reservedSeconds: RESERVED_SECONDS,
      connectedSeconds: account.live.get(input.callId)?.connectedSeconds ?? 0,
    });
    account.reserved.add(input.callId);
    account.holds.set(callKey(input.callId), { milli: price, until: now + BILLING_CREDITS.HOLD_MS });
    return { reserved: true, seconds: RESERVED_SECONDS };
  }

  async clock(tx: OrgTransaction, input: CallClockInput): Promise<CallClockReading> {
    const { account, effect, now } = this.#read(tx);
    if (!Number.isFinite(input.connectedSeconds) || input.connectedSeconds < 0) {
      throw new TypeError('connectedSeconds must be a finite number of seconds, 0 or more');
    }
    if (account.counted.has(input.callId)) return { secondsLeft: 0 };
    const earlier = account.live.get(input.callId);
    const used = Math.max(earlier?.connectedSeconds ?? 0, Math.ceil(input.connectedSeconds));
    account.live.set(input.callId, {
      callId: input.callId,
      direction: input.direction,
      paidBy: input.paidBy,
      reservedSeconds: earlier?.reservedSeconds ?? 0,
      connectedSeconds: used,
    });
    const rate = this.#callRate(input.direction, input.paidBy);
    const key = callKey(input.callId);
    const available = this.#available(account, key);
    const wanted = Math.max(
      creditPrice(rate, used) + BILLING_CREDITS.CALL_HOLD_AHEAD_MILLI,
      creditPrice(rate, earlier?.reservedSeconds ?? 0),
    );
    account.holds.set(key, { milli: Math.min(wanted, available), until: now + BILLING_CREDITS.HOLD_MS });
    if (effect.suspended) return { secondsLeft: 0 };
    let left = unitsFor(rate, available);
    if (input.direction === 'outbound') {
      left = Math.min(left, unitsFor(rate, this.#shareLeft(account, input.callId)));
    }
    return { secondsLeft: Math.max(0, left - used) };
  }

  async countCall(tx: OrgTransaction, usage: CountableCallUsage): Promise<CountedCallUsage> {
    const { account } = this.#read(tx);
    const earlier = account.counted.get(usage.callId);
    if (earlier !== undefined) return { ...earlier };
    wholeNumber('billedSeconds', usage.billedSeconds);
    wholeNumber('transfersConnected', usage.transfersConnected);
    account.live.delete(usage.callId);
    account.holds.delete(callKey(usage.callId));
    const free: CountedCallUsage['free'] = usage.rejected
      ? 'rejected'
      : usage.direction === 'outbound' && !usage.answered
        ? 'unanswered'
        : usage.billedSeconds < BILLING_METERING.FREE_CALL_UNDER_SECONDS
          ? 'under_10_seconds'
          : null;
    const { counts } = account;
    let price = 0;
    if (free === null) {
      price = creditPrice(this.#callRate(usage.direction, usage.paidBy), usage.billedSeconds);
      if (usage.direction === 'outbound') account.outboundMilli += price;
      if (usage.paidBy === 'org') counts.ownKeySeconds += usage.billedSeconds;
      else counts.callSeconds += usage.billedSeconds;
    }
    counts.transfers += usage.transfersConnected;
    price += creditPrice(rateOf(this.#catalog, 'transfer'), usage.transfersConnected);
    const taken = this.#take(account, price);
    const result: CountedCallUsage = {
      callId: usage.callId,
      billedSeconds: usage.billedSeconds,
      transfers: usage.transfersConnected,
      ...taken,
      free,
    };
    account.counted.set(usage.callId, result);
    return { ...result };
  }

  async checkUse(tx: OrgTransaction, input: AllowanceUseInput): Promise<AllowanceUseCheck> {
    const { account, effect } = this.#read(tx);
    if (effect.suspended) return { allowed: false, reason: 'suspended' };
    if (input.kind === 'transfer') {
      const price = creditPrice(rateOf(this.#catalog, 'transfer'), 1);
      return price <= this.#remaining(account) ? { allowed: true } : { allowed: false, reason: 'allowance_used' };
    }
    if (!this.#mayUse(account, input.kind)) return { allowed: false, reason: 'plan_required' };
    return this.#useCheck(account, input.kind, input.quantity ?? 1, input.paidBy, null);
  }

  async usesLeft(tx: OrgTransaction, kind: MeteredUseKind): Promise<number | null> {
    const { account } = this.#read(tx);
    const price = this.#usePrice(kind, 1, 'deployment');
    return price === 0 ? null : Math.floor(this.#available(account, null) / price);
  }

  async holdUse(tx: OrgTransaction, use: MeteredUse): Promise<AllowanceUseCheck> {
    const { account, effect, now } = this.#read(tx);
    wholeNumber('quantity', use.quantity);
    if (effect.suspended) return { allowed: false, reason: 'suspended' };
    const key = useKey(use);
    if (account.uses.has(key)) return { allowed: true };
    if (!this.#mayUse(account, use.kind)) return { allowed: false, reason: 'plan_required' };
    const check = this.#useCheck(account, use.kind, use.quantity, use.paidBy, key);
    if (!check.allowed) return check;
    const milli = this.#usePrice(use.kind, use.quantity, use.paidBy);
    if (milli > 0) account.holds.set(key, { milli, until: now + BILLING_CREDITS.HOLD_MS });
    return { allowed: true };
  }

  async countUse(tx: OrgTransaction, use: CountableUse): Promise<CountedUse> {
    const { account, now } = this.#read(tx);
    wholeNumber('quantity', use.quantity);
    const key = useKey(use);
    account.holds.delete(key);
    const earlier = account.uses.get(key);
    const price = use.free === undefined ? this.#usePrice(use.kind, use.quantity, use.paidBy) : 0;
    const before = { chargedMilli: earlier?.chargedMilli ?? 0, absorbedMilli: earlier?.absorbedMilli ?? 0 };
    const change = price - before.chargedMilli - before.absorbedMilli;
    const current = earlier === undefined || earlier.cycleIndex === account.cycleIndex;
    const after = { ...before };
    if (change > 0) {
      const taken = this.#take(account, change);
      after.chargedMilli += taken.chargedMilli;
      after.absorbedMilli += taken.absorbedMilli;
    } else if (change < 0) {
      const absorbed = Math.min(before.absorbedMilli, -change);
      const back = -change - absorbed;
      after.absorbedMilli -= absorbed;
      after.chargedMilli -= back;
      const lot = account.lots.find((item) => item.month) ?? account.lots[0];
      if (lot !== undefined && current) lot.milli += back;
      if (current) {
        account.counts.usedMilli -= back;
        account.counts.absorbedMilli -= absorbed;
      }
    }
    if (current) {
      const counter = counterOf(use.kind, use.paidBy);
      if (counter !== null) account.counts[counter] += use.quantity - (earlier?.quantity ?? 0);
    }
    account.uses.set(key, {
      ...use,
      ...after,
      cycleIndex: earlier?.cycleIndex ?? account.cycleIndex,
      at: earlier?.at ?? now,
    });
    return after;
  }

  async releaseUse(tx: OrgTransaction, use: Pick<MeteredUse, 'kind' | 'source'>): Promise<void> {
    this.#read(tx).account.holds.delete(useKey(use));
  }

  async rollCycle(tx: OrgTransaction): Promise<BillingCycleCounters> {
    const now = this.#now().getTime();
    this.#roll(this.#account(tx.orgId, now), now);
    return this.counters(tx);
  }

  async managedTerms(tx: OrgTransaction): Promise<ManagedTerms | null> {
    const { account } = this.#read(tx);
    return account.state === 'managed' ? structuredClone(account.managed) : null;
  }

  async changeManagedTerms(tx: OrgTransaction, changes: ManagedTermsChanges): Promise<ManagedTerms> {
    const { account } = this.#read(tx);
    if (account.state !== 'managed' || account.managed === null) {
      throw new DomainError('conflict', "This organization isn't on a managed plan.");
    }
    const next: ManagedTerms = { ...structuredClone(account.managed), ...structuredClone(changes) };
    try {
      checkTerms(next);
    } catch (error) {
      throw new DomainError('invalid_input', error instanceof Error ? error.message : String(error));
    }
    account.managed = next;
    this.#setMonth(account, this.#managedMilli(next));
    return structuredClone(next);
  }

  /**
   * Test control: the organization's account, month and credits, replacing what it had, with no call in
   * progress. Throws a TypeError for an unknown state or tier, a month that doesn't end after it
   * starts, or a negative or fractional amount.
   */
  seedAccount(orgId: OrgId, seed: FakeBillingLimitsSeed): void {
    const now = this.#now().getTime();
    const cycleStart = time('cycleStart', seed.cycleStart ?? new Date(now));
    const cycleEnd = time('cycleEnd', seed.cycleEnd ?? new Date(addMonths(cycleStart, 1)));
    if (cycleEnd <= cycleStart) throw new TypeError('cycleEnd must come after cycleStart');
    const account: Account = {
      state: 'free',
      plan: 'pro',
      managed: null,
      pastDueSince: null,
      paidUntil: null,
      trialEndsAt: null,
      suspended: false,
      anchorEnd: cycleEnd,
      cycleIndex: 0,
      cycleStart,
      cycleEnd,
      credited: true,
      includedMilli: 0,
      outboundMilli: seed.outboundMilli ?? 0,
      counts: noCounts(),
      lots: [],
      holds: new Map(),
      live: new Map(),
      reserved: new Set(),
      counted: new Map(),
      uses: new Map(),
    };
    account.counts.usedMilli = seed.usedMilli ?? 0;
    wholeNumber('usedMilli', account.counts.usedMilli);
    wholeNumber('outboundMilli', account.outboundMilli);
    this.#change(account, seed, now);
    const included =
      account.state === 'trial'
        ? this.#catalog.trial.credits * MILLI_PER_CREDIT
        : this.#monthMilli(account, effectOf(account, now, this.#catalog));
    account.includedMilli = included;
    const remaining = seed.remainingMilli ?? Math.max(0, included - account.counts.usedMilli);
    wholeNumber('remainingMilli', remaining);
    account.lots = [this.#monthLot(account, remaining)];
    this.#accounts.set(orgId, account);
  }

  /**
   * Test control: changes the account as a payment, the operator or the kit would, keeping its month,
   * counters and calls in progress. Throws a TypeError as seedAccount does.
   */
  updateAccount(orgId: OrgId, changes: FakeBillingLimitsAccountChanges): void {
    const now = this.#now().getTime();
    const account = this.#account(orgId, now);
    this.#change(account, changes, now);
    if (changes.remainingMilli !== undefined) {
      wholeNumber('remainingMilli', changes.remainingMilli);
      account.lots = [this.#monthLot(account, changes.remainingMilli)];
    }
  }

  /** Test control: gives the organization more credits, as a pack or a gift does. */
  addCredits(orgId: OrgId, milli: number, endsAt: Date | null = null): void {
    wholeNumber('milli', milli);
    const account = this.#account(orgId, this.#now().getTime());
    account.lots.push({ milli, endsAt: endsAt?.getTime() ?? null, month: false });
  }

  /**
   * Test control: keeps the organization's month in place past its end, as it stays until the module's
   * job runs rollCycle; with `held` false, the fake opens the next one at its next read. Kept across
   * seedAccount and updateAccount.
   */
  holdCycle(orgId: OrgId, held = true): void {
    if (held) this.#held.add(orgId);
    else this.#held.delete(orgId);
  }

  /** Test control: the organization's calls in progress, with what each holds (copies). */
  callsInProgress(orgId: OrgId): FakeBillingLimitsCall[] {
    const account = this.#account(orgId, this.#now().getTime());
    return [...account.live.values()].map((call) => ({
      ...call,
      heldMilli: account.holds.get(callKey(call.callId))?.milli ?? 0,
    }));
  }

  /** Test control: what holds credits now: `call:<id>`, or `<kind>:<module>:<id>` of a text or reply. */
  heldKeys(orgId: OrgId): string[] {
    const now = this.#now().getTime();
    const account = this.#account(orgId, now);
    return [...account.holds].filter(([, hold]) => hold.until > now && hold.milli > 0).map(([key]) => key);
  }

  #read(tx: OrgTransaction): { account: Account; effect: BillingAccountEffect; now: number } {
    const now = this.#now().getTime();
    const account = this.#account(tx.orgId, now);
    return { account, effect: effectOf(account, now, this.#catalog), now };
  }

  #account(orgId: OrgId, now: number): Account {
    let account = this.#accounts.get(orgId);
    if (account === undefined) {
      this.seedAccount(orgId, { cycleStart: new Date(now), ...this.#unseeded });
      account = this.#accounts.get(orgId);
      if (account === undefined) throw new Error('unreachable: the account was just seeded');
    }
    if (!this.#held.has(orgId)) this.#roll(account, now);
    this.#bringCredits(account, now);
    return account;
  }

  /** Opens the month the instant falls in, with its counters at zero. */
  #roll(account: Account, now: number): void {
    if (now < account.cycleEnd) return;
    while (now >= account.cycleEnd) {
      account.cycleIndex += 1;
      account.cycleStart = account.cycleEnd;
      account.cycleEnd = addMonths(account.anchorEnd, account.cycleIndex);
    }
    account.credited = false;
    account.includedMilli = 0;
    account.outboundMilli = 0;
    account.counts = noCounts();
    this.#bringCredits(account, now);
  }

  /** The month's credits, once they are due: at once, or with the payment. */
  #bringCredits(account: Account, now: number): void {
    if (account.credited) return;
    const effect = effectOf(account, now, this.#catalog);
    if (effect.limits === 'plan' && account.state === 'trial') return;
    if (effect.limits === 'plan' && (account.paidUntil ?? 0) <= account.cycleStart) {
      // Its payment hasn't come: the last month's credits stay until then.
      const until = effect.graceEndsAt?.getTime() ?? account.cycleEnd + BILLING_CREDITS.LATE_PAYMENT_MS;
      for (const lot of account.lots) if (lot.month) lot.endsAt = until;
      return;
    }
    account.credited = true;
    account.includedMilli = this.#monthMilli(account, effect);
    account.lots = [...account.lots.filter((lot) => !lot.month), this.#monthLot(account, account.includedMilli)];
  }

  #monthMilli(account: Account, effect: BillingAccountEffect): number {
    if (effect.limits === 'managed' && account.managed !== null) return this.#managedMilli(account.managed);
    const key = effect.limits === 'plan' ? account.plan : FREE_PLAN_KEY;
    return (planOnSale(this.#catalog, key).credits ?? 0) * MILLI_PER_CREDIT;
  }

  #managedMilli(terms: ManagedTerms): number {
    return managedCreditsMilli(terms.allowances, (event) => rateOf(this.#catalog, event));
  }

  #monthLot(account: Account, milli: number): Lot {
    const endsAt =
      account.trialEndsAt !== null && account.trialEndsAt > this.#now().getTime()
        ? account.trialEndsAt
        : account.cycleEnd + BILLING_CREDITS.LATE_PAYMENT_MS;
    return { milli, endsAt, month: true };
  }

  /** Moves the month's credits to `milli`: more are added, fewer take unused ones away. */
  #setMonth(account: Account, milli: number): void {
    const lot = account.lots.find((item) => item.month);
    if (lot !== undefined) lot.milli = Math.max(0, lot.milli + milli - account.includedMilli);
    account.includedMilli = milli;
  }

  #lots(account: Account): Lot[] {
    const now = this.#now().getTime();
    return account.lots
      .filter((lot) => lot.endsAt === null || lot.endsAt > now)
      .sort((a, b) => (a.endsAt ?? Number.POSITIVE_INFINITY) - (b.endsAt ?? Number.POSITIVE_INFINITY));
  }

  #remaining(account: Account): number {
    return this.#lots(account).reduce((sum, lot) => sum + lot.milli, 0);
  }

  #heldMilli(account: Account, except: string | null): number {
    const now = this.#now().getTime();
    let held = 0;
    for (const [key, hold] of account.holds) if (key !== except && hold.until > now) held += hold.milli;
    return held;
  }

  #available(account: Account, except: string | null): number {
    return Math.max(0, this.#remaining(account) - this.#heldMilli(account, except));
  }

  #take(account: Account, milli: number): CountedUse {
    let left = milli;
    for (const lot of this.#lots(account)) {
      const taken = Math.min(left, lot.milli);
      lot.milli -= taken;
      left -= taken;
    }
    account.counts.usedMilli += milli - left;
    account.counts.absorbedMilli += left;
    return { chargedMilli: milli - left, absorbedMilli: left };
  }

  /** The terms that apply now: the account's own tier, Free, or the agreed one on a managed account. */
  #terms(account: Account): CatalogPlanVersion {
    const effect = effectOf(account, this.#now().getTime(), this.#catalog);
    if (effect.limits === 'managed') return agreedTier(this.#catalog);
    return planOnSale(this.#catalog, effect.limits === 'plan' ? account.plan : FREE_PLAN_KEY);
  }

  #tierName(account: Account): string {
    const terms = this.#terms(account);
    return this.#catalog.plans.find((plan) => plan.versions.includes(terms))?.name ?? 'current';
  }

  #hasFeature(account: Account, feature: PlanFeature): boolean {
    return this.#terms(account).features.includes(feature);
  }

  /** The lowest tier on sale whose terms are enough. */
  #offer(enough: (terms: CatalogPlanVersion) => boolean): PlanOffer | null {
    for (const plan of this.#catalog.plans) {
      if (plan.versions.some((version) => version.on_sale && enough(version)))
        return { key: plan.key, name: plan.name };
    }
    return null;
  }

  #callRate(direction: CallClockInput['direction'], paidBy: PaidBy): CreditRate {
    if (paidBy === 'org') return rateOf(this.#catalog, 'voice_own_keys');
    return rateOf(this.#catalog, direction === 'inbound' ? 'voice_in' : 'voice_out');
  }

  /** What outbound calls in progress hold of their half: the reservation, or the time used when more. */
  #outboundHeld(account: Account, except: CallId | null): number {
    let held = 0;
    for (const call of account.live.values()) {
      if (call.callId === except || call.direction !== 'outbound') continue;
      const rate = this.#callRate('outbound', call.paidBy);
      held += creditPrice(rate, Math.max(call.reservedSeconds, call.connectedSeconds));
    }
    return held;
  }

  #shareLeft(account: Account, except: CallId | null): number {
    const all = account.counts.usedMilli + this.#remaining(account);
    const share = Math.floor(all * OUTBOUND_CAPS.ORG_SHARE_OF_INCLUDED_MINUTES_RATIO);
    return share - account.outboundMilli - this.#outboundHeld(account, except);
  }

  #mayUse(account: Account, kind: MeteredUseKind): boolean {
    const feature = USE_FEATURES[kind];
    return feature === undefined || this.#hasFeature(account, feature);
  }

  #usePrice(kind: MeteredUseKind, quantity: number, paidBy: PaidBy): number {
    if (paidBy === 'org' || kind === 'email' || kind === 'email_received' || kind === 'instant_answer') return 0;
    return creditPrice(rateOf(this.#catalog, PRICED[kind]), quantity);
  }

  #useCheck(
    account: Account,
    kind: MeteredUseKind,
    quantity: number,
    paidBy: PaidBy,
    except: string | null,
  ): AllowanceUseCheck {
    if (kind === 'email') {
      const since = this.#now().getTime() - DAY_MS;
      const sent = [...account.uses.values()].filter(
        (use) => use.kind === 'email' && use.free === undefined && use.at > since,
      ).length;
      if (sent >= BILLING_CREDITS.FREE_EMAILS_PER_DAY) return { allowed: false, reason: 'fair_use' };
    }
    const price = this.#usePrice(kind, quantity, paidBy);
    if (price > 0 && price > this.#available(account, except)) return { allowed: false, reason: 'allowance_used' };
    return { allowed: true };
  }

  /** Applies a seed's or an update's account fields, checking the result. */
  #change(account: Account, changes: FakeBillingLimitsAccountChanges, now: number): void {
    const state = changes.state ?? account.state;
    if (!BillingAccountStateSchema.safeParse(state).success) throw new TypeError(`unknown account state: ${state}`);
    const plan = changes.plan ?? account.plan;
    if (PAID_STATES.includes(state)) planOnSale(this.#catalog, plan);
    const managed = changes.managed ?? account.managed ?? NO_TERMS;
    if (state === 'managed') checkTerms(managed);
    const at = (name: string, given: Date | null | undefined, kept: number | null, otherwise: number): number =>
      given instanceof Date ? time(name, given) : (kept ?? otherwise);
    account.pastDueSince =
      state === 'past_due' ? at('pastDueSince', changes.pastDueSince, account.pastDueSince, now) : null;
    account.paidUntil = ['active', 'past_due', 'canceled'].includes(state)
      ? at('paidUntil', changes.paidUntil, account.paidUntil, account.cycleEnd)
      : null;
    account.trialEndsAt =
      state === 'trial'
        ? at('trialEndsAt', changes.trialEndsAt, account.trialEndsAt, now + this.#catalog.trial.days * DAY_MS)
        : null;
    account.state = state;
    account.plan = plan;
    account.managed = state === 'managed' ? structuredClone(managed) : null;
    account.suspended = changes.suspended ?? account.suspended;
  }
}

const NO_TERMS: ManagedTerms = {
  allowances: { voiceMinutes: 0, textSegments: 0, transfers: 0, phoneNumbers: 0 },
  callLimitSeconds: null,
  outboundAllowed: true,
};

/** BillingAccountEffect's table for the account at the instant. */
function effectOf(account: Account, now: number, catalog: BillingCatalog): BillingAccountEffect {
  const graceEndsAt = account.pastDueSince === null ? null : account.pastDueSince + GRACE_MS;
  const onPlan =
    account.state === 'active' ||
    (account.state === 'trial' && now < (account.trialEndsAt ?? 0)) ||
    (account.state === 'past_due' && now < (graceEndsAt ?? 0)) ||
    (account.state === 'canceled' && now < (account.paidUntil ?? 0));
  const limits = account.state === 'managed' ? 'managed' : onPlan ? 'plan' : 'free';
  const terms = planOnSale(catalog, onPlan ? account.plan : FREE_PLAN_KEY);
  const callLimit = account.managed?.callLimitSeconds ?? terms.call_limit_seconds;
  return {
    state: account.state,
    suspended: account.suspended,
    limits,
    callLimitSeconds: callLimit,
    outbound:
      account.state === 'past_due'
        ? 'paused'
        : limits === 'managed'
          ? account.managed?.outboundAllowed === true
            ? 'all'
            : 'off'
          : outboundOf(terms),
    graceEndsAt: graceEndsAt === null ? null : new Date(graceEndsAt),
    trialEndsAt: account.trialEndsAt === null ? null : new Date(account.trialEndsAt),
    paidUntil: account.state === 'canceled' ? new Date(account.paidUntil ?? 0) : null,
    cycleStart: new Date(account.cycleStart),
    cycleEnd: new Date(account.cycleEnd),
  };
}

/** What a tier's features say of outbound (BillingOutboundAccess). */
function outboundOf(terms: CatalogPlanVersion): BillingAccountEffect['outbound'] {
  if (terms.features.includes('campaigns')) return 'all';
  return terms.features.includes('outbound') ? 'callbacks_and_reminders' : 'off';
}

function noCounts(): Counts {
  return {
    usedMilli: 0,
    absorbedMilli: 0,
    callSeconds: 0,
    ownKeySeconds: 0,
    textSegments: 0,
    ownKeyTextSegments: 0,
    textSegmentsReceived: 0,
    transfers: 0,
    aiChatReplies: 0,
    aiEmailReplies: 0,
    aiTextReplies: 0,
    emails: 0,
    emailsReceived: 0,
    instantAnswers: 0,
  };
}

function counterOf(kind: MeteredUseKind, paidBy: PaidBy): keyof Counts | null {
  switch (kind) {
    case 'text_sent':
      return paidBy === 'org' ? 'ownKeyTextSegments' : 'textSegments';
    case 'text_received':
      return 'textSegmentsReceived';
    case 'ai_chat_reply':
      return 'aiChatReplies';
    case 'ai_email_reply':
      return 'aiEmailReplies';
    case 'ai_text_reply':
      return 'aiTextReplies';
    case 'email':
      return 'emails';
    case 'email_received':
      return 'emailsReceived';
    case 'instant_answer':
      return 'instantAnswers';
  }
}

function callKey(callId: CallId): string {
  return `call:${callId}`;
}

function useKey(use: Pick<MeteredUse, 'kind' | 'source'>): string {
  return `${use.kind}:${use.source.module}:${use.source.id}`;
}

/** The whole seconds an amount stands for at `rate`, rounded up. */
function secondsOf(rate: CreditRate, milli: number): number {
  return rate.milli === 0 ? 0 : Math.ceil((milli * rate.per) / rate.milli);
}

function checkTerms(terms: ManagedTerms): void {
  const { aiCredits, ...counts } = terms.allowances;
  for (const [name, value] of Object.entries(counts)) wholeNumber(`allowances.${name}`, value);
  if (aiCredits != null) wholeNumber('allowances.aiCredits', aiCredits);
  if (terms.callLimitSeconds !== null && terms.callLimitSeconds < 1) {
    throw new TypeError('callLimitSeconds must be a whole number, 1 or more');
  }
  if (terms.callLimitSeconds !== null) wholeNumber('callLimitSeconds', terms.callLimitSeconds);
}

/** The instant whole months later, on the same day of the month or the month's last. */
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

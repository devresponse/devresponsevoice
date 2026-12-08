// referenceMayCall and FakeMayCall against the mayCall contract suite (11.2; W2-RULES), and the
// fake's own test controls: scripted refusals, in order, for a number of calls, each with a next time
// its reason can have and `expired` past the task's `notAfter` (MayCallResult), and reading back
// every call it answered.

import { describe, expect, it } from '@devresponse/voice-testing';
import {
  type MayCallContact,
  type MayCallCounters,
  type MayCallOrg,
  type MayCallReason,
  MayCallReasonSchema,
  MayCallStandingReasonSchema,
  type MayCallTask,
} from '../src/domains/rules.ts';
import { FakeMayCall, REFERENCE_MAY_CALL_SHORT_DELAYS_MS, referenceMayCall } from '../src/fakes/rules.ts';
import { mayCallContract } from '../src/suites/rules.ts';

mayCallContract('referenceMayCall', { create: () => ({ subject: referenceMayCall, driver: {} }) });

mayCallContract('FakeMayCall with no refusal scripted', {
  create: () => ({ subject: new FakeMayCall().mayCall, driver: {} }),
});

// The fake's own test controls -------------------------------------------------------------------------

const NOW = new Date('2026-01-14T15:00:00Z');

const TASK: MayCallTask = {
  id: 'task_1',
  contactId: 'con_1',
  phone: '+15145550101',
  purpose: 'reminder',
  subject: { kind: 'appointment', id: 'apt_1' },
  campaignId: null,
  attempts: 0,
  lastAttemptAt: null,
  lastAttemptOutcome: null,
  notBefore: new Date('2026-01-01T00:00:00Z'),
  notAfter: null,
  selling: false,
};

const CONTACT: MayCallContact = {
  id: 'con_1',
  phone: '+15145550101',
  timeZone: 'America/Toronto',
  blocked: false,
  doNotCall: false,
  optedOut: false,
  consent: 'granted',
  consentInWriting: false,
  dnclScrub: null,
};

const ORG: MayCallOrg = {
  id: 'org_a',
  outboundEnabled: true,
  outboundTermsAccepted: true,
  suspended: false,
  billingOutbound: 'all',
  callingWindow: null,
  openingHours: {
    timeZone: 'America/Toronto',
    weekly: (['mon', 'tue', 'wed', 'thu', 'fri'] as const).map((day) => ({ day, opens: '09:00', closes: '17:00' })),
    closures: [],
  },
  caps: { concurrentCalls: 2, callsPerDay: 50, monthlyMinutesPercent: 50 },
};

const COUNTERS: MayCallCounters = {
  orgCallsInProgress: 0,
  orgCallsToday: 0,
  orgOutboundSeconds: 0,
  includedSeconds: 9000,
  cycleEnd: new Date('2026-01-20T17:00:00Z'),
  recentCallsToNumber: [],
  trunkCallsLastSecond: 0,
  trunkCallsPerSecond: 1,
  deploymentCallsInProgress: 0,
  deploymentMaxCalls: 100,
  engineAccountOutboundCalls: 0,
  engineAccountCallLimit: 50,
};

function ask(fake: FakeMayCall, now: Date = NOW) {
  return fake.mayCall(TASK, CONTACT, ORG, now, COUNTERS);
}

/**
 * The reasons whose next time to try is always set (MayCall steps 6 and 7): the caps that free up by
 * themselves, the minutes, 3-in-30 and the retry gap.
 */
const ALWAYS_NEXT: readonly MayCallReason[] = [
  'org_concurrent_cap',
  'outbound_minutes_cap',
  'trunk_pacing',
  'us_3_in_30',
  'deployment_cap',
  'engine_account_cap',
  'retry_too_soon',
];

/** The reasons whose next time to try is null when the window never opens again (MayCallResult). */
const NULL_WHEN_THE_WINDOW_NEVER_OPENS: readonly MayCallReason[] = [
  'not_before',
  'outside_calling_hours',
  'org_closed',
  'org_daily_cap',
  'voicemail_same_window',
];

/**
 * The reasons whose next time to try is always null: the standing ones, `task_attempts_cap` and
 * `expired` (MayCallResult).
 */
const NEVER_NEXT: readonly MayCallReason[] = [...MayCallStandingReasonSchema.options, 'task_attempts_cap', 'expired'];

describe('referenceMayCall', () => {
  it('chooses short delays MayCall allows: more than zero and at most 15 minutes (11.2 step 6; QUESTIONS.md Q157)', () => {
    for (const delay of Object.values(REFERENCE_MAY_CALL_SHORT_DELAYS_MS)) {
      expect(delay).toBeGreaterThan(0);
      expect(delay).toBeLessThanOrEqual(15 * 60_000);
    }
    expect(referenceMayCall(TASK, CONTACT, ORG, NOW, { ...COUNTERS, orgCallsInProgress: 2 })).toEqual({
      allow: false,
      reason: 'org_concurrent_cap',
      nextAttemptAt: new Date(NOW.getTime() + REFERENCE_MAY_CALL_SHORT_DELAYS_MS.CALLS_AT_ONCE),
    });
    expect(referenceMayCall(TASK, CONTACT, ORG, NOW, { ...COUNTERS, trunkCallsLastSecond: 1 })).toEqual({
      allow: false,
      reason: 'trunk_pacing',
      nextAttemptAt: new Date(NOW.getTime() + REFERENCE_MAY_CALL_SHORT_DELAYS_MS.TRUNK_PACING),
    });
  });

  it('caps the minutes at the cycle end, or a short delay when the cycle end is not after now (14.4; QUESTIONS.md Q157)', () => {
    const ended = { ...COUNTERS, orgOutboundSeconds: 9000, cycleEnd: new Date('2026-01-14T14:00:00Z') };
    expect(referenceMayCall(TASK, CONTACT, ORG, NOW, ended)).toEqual({
      allow: false,
      reason: 'outbound_minutes_cap',
      nextAttemptAt: new Date(NOW.getTime() + REFERENCE_MAY_CALL_SHORT_DELAYS_MS.CALLS_AT_ONCE),
    });
    // A cycle that ends sooner than the short delay is still tried again at its end (MayCall step 6).
    const ending = { ...ended, cycleEnd: new Date(NOW.getTime() + 30_000) };
    expect(referenceMayCall(TASK, CONTACT, ORG, NOW, ending)).toEqual({
      allow: false,
      reason: 'outbound_minutes_cap',
      nextAttemptAt: new Date(NOW.getTime() + 30_000),
    });
  });

  it('finds the next opening after a closure longer than a year (11.2 step 5)', () => {
    const org: MayCallOrg = {
      ...ORG,
      openingHours: { ...ORG.openingHours, closures: [{ startDate: '2026-01-01', endDate: '2027-02-28', note: null }] },
    };
    expect(referenceMayCall(TASK, CONTACT, org, NOW, COUNTERS)).toEqual({
      allow: false,
      reason: 'org_closed',
      nextAttemptAt: new Date('2027-03-01T14:00:00Z'),
    });
  });
});

describe('FakeMayCall', () => {
  it('answers as referenceMayCall when no refusal is scripted', () => {
    const fake = new FakeMayCall();
    expect(ask(fake)).toEqual({ allow: true });
    const evening = new Date('2026-01-14T23:00:00Z');
    expect(ask(fake, evening)).toEqual(referenceMayCall(TASK, CONTACT, ORG, evening, COUNTERS));
  });

  it('refuses the next call with a scripted reason and next time, then answers by the rules again', () => {
    const fake = new FakeMayCall();
    const next = new Date('2026-01-14T15:01:00Z');
    fake.refuseNext('trunk_pacing', { nextAttemptAt: next });
    expect(ask(fake)).toEqual({ allow: false, reason: 'trunk_pacing', nextAttemptAt: next });
    expect(ask(fake)).toEqual({ allow: true });
  });

  it('defaults the next time to null and the number of calls to one', () => {
    const fake = new FakeMayCall();
    fake.refuseNext('do_not_call');
    expect(ask(fake)).toEqual({ allow: false, reason: 'do_not_call', nextAttemptAt: null });
    expect(ask(fake)).toEqual({ allow: true });
  });

  it('uses scripted refusals in the order they were scripted, each for its number of calls', () => {
    const fake = new FakeMayCall();
    fake.refuseNext('org_concurrent_cap', { nextAttemptAt: new Date('2026-01-14T15:01:00Z'), times: 2 });
    fake.refuseNext('opted_out');
    const reasons = [ask(fake), ask(fake), ask(fake), ask(fake)].map((result) =>
      result.allow ? 'allow' : result.reason,
    );
    expect(reasons).toEqual(['org_concurrent_cap', 'org_concurrent_cap', 'opted_out', 'allow']);
  });

  it('refuses until clearRefusals with times Infinity', () => {
    const fake = new FakeMayCall();
    fake.refuseNext('outbound_paused', { times: Number.POSITIVE_INFINITY });
    for (let call = 0; call < 5; call += 1)
      expect(ask(fake)).toEqual({ allow: false, reason: 'outbound_paused', nextAttemptAt: null });
    fake.clearRefusals();
    expect(ask(fake)).toEqual({ allow: true });
  });

  it('gives each refusal its own copy of the next time', () => {
    const fake = new FakeMayCall();
    const next = new Date('2026-01-14T15:01:00Z');
    fake.refuseNext('deployment_cap', { nextAttemptAt: next, times: 2 });
    next.setTime(0);
    const first = ask(fake);
    if (!first.allow && first.nextAttemptAt !== null) first.nextAttemptAt.setTime(0);
    expect(ask(fake)).toEqual({
      allow: false,
      reason: 'deployment_cap',
      nextAttemptAt: new Date('2026-01-14T15:01:00Z'),
    });
  });

  it('refuses to script an unknown reason, a bad number of calls, or a next time where the reason has none', () => {
    const fake = new FakeMayCall();
    // A valid next time, so only the number of calls is wrong.
    const nextAttemptAt = new Date('2026-01-14T15:00:01Z');
    expect(() => fake.refuseNext('busy' as never)).toThrow(TypeError);
    expect(() => fake.refuseNext('trunk_pacing', { nextAttemptAt, times: 0 })).toThrow(TypeError);
    expect(() => fake.refuseNext('trunk_pacing', { nextAttemptAt, times: 1.5 })).toThrow(TypeError);
    expect(() => fake.refuseNext('trunk_pacing', { nextAttemptAt, times: -1 })).toThrow(TypeError);
    expect(() => fake.refuseNext('trunk_pacing', { nextAttemptAt: new Date(Number.NaN) })).toThrow(TypeError);
    for (const reason of ['contact_blocked', 'task_attempts_cap', 'expired'] as const) {
      expect(() => fake.refuseNext(reason, { nextAttemptAt: NOW })).toThrow(TypeError);
    }
    expect(ask(fake)).toEqual({ allow: true });
  });

  it('refuses to script no next time for a reason that always has one, takes either where a window that never opens has none, and only none for a reason that never has one (MayCallResult; MayCall steps 6 and 7)', () => {
    // Every reason is in exactly one list, so a reason added to MayCallReasonSchema fails here until classified.
    const classified = [...ALWAYS_NEXT, ...NULL_WHEN_THE_WINDOW_NEVER_OPENS, ...NEVER_NEXT];
    expect(classified).toHaveLength(MayCallReasonSchema.options.length);
    for (const reason of MayCallReasonSchema.options) expect(classified).toContain(reason);
    const fake = new FakeMayCall();
    const soon = new Date('2026-01-14T15:01:00Z');
    for (const reason of ALWAYS_NEXT) {
      expect(() => fake.refuseNext(reason)).toThrow(TypeError);
      expect(() => fake.refuseNext(reason, { nextAttemptAt: null, times: 2 })).toThrow(TypeError);
    }
    expect(ask(fake)).toEqual({ allow: true });
    for (const reason of ALWAYS_NEXT) {
      fake.refuseNext(reason, { nextAttemptAt: soon });
      expect(ask(fake)).toEqual({ allow: false, reason, nextAttemptAt: soon });
    }
    for (const reason of NULL_WHEN_THE_WINDOW_NEVER_OPENS) {
      fake.refuseNext(reason);
      expect(ask(fake)).toEqual({ allow: false, reason, nextAttemptAt: null });
      fake.refuseNext(reason, { nextAttemptAt: soon });
      expect(ask(fake)).toEqual({ allow: false, reason, nextAttemptAt: soon });
    }
    for (const reason of NEVER_NEXT) {
      expect(() => fake.refuseNext(reason, { nextAttemptAt: soon })).toThrow(TypeError);
      fake.refuseNext(reason);
      expect(ask(fake)).toEqual({ allow: false, reason, nextAttemptAt: null });
    }
    expect(ask(fake)).toEqual({ allow: true });
  });

  it("answers a scripted next time after the task's `notAfter` as mayCall would: expired, with no next time (MayCallResult; QUESTIONS.md Q114)", () => {
    const fake = new FakeMayCall();
    const notAfter = new Date('2026-01-14T19:00:00Z');
    const task: MayCallTask = { ...TASK, notAfter };
    const later = new Date(notAfter.getTime() + 1_000);
    const reasons = [...ALWAYS_NEXT, ...NULL_WHEN_THE_WINDOW_NEVER_OPENS];
    for (const reason of reasons) {
      fake.refuseNext(reason, { nextAttemptAt: later, times: 2 });
      fake.refuseNext(reason, { nextAttemptAt: notAfter });
      expect(fake.mayCall(task, CONTACT, ORG, NOW, COUNTERS)).toEqual({
        allow: false,
        reason: 'expired',
        nextAttemptAt: null,
      });
      // Each call of a script is answered for its own task: one with no `notAfter` never expires, and
      // one can still be called at exactly its `notAfter` (Q114).
      expect(ask(fake)).toEqual({ allow: false, reason, nextAttemptAt: later });
      expect(fake.mayCall(task, CONTACT, ORG, NOW, COUNTERS)).toEqual({
        allow: false,
        reason,
        nextAttemptAt: notAfter,
      });
    }
    expect(ask(fake)).toEqual({ allow: true });
    const scripted = reasons.flatMap(() => [true, true, true]);
    expect(fake.calls().map((call) => call.scripted)).toEqual([...scripted, false]);
  });

  it('records every call with copies of its arguments and answer, and whether a script answered', () => {
    const fake = new FakeMayCall();
    fake.refuseNext('org_daily_cap', { nextAttemptAt: new Date('2026-01-15T14:00:00Z') });
    ask(fake);
    ask(fake);
    const calls = fake.calls();
    expect(calls.map((call) => [call.scripted, call.result.allow])).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(calls[0]?.task).toEqual(TASK);
    expect(calls[0]?.contact).toEqual(CONTACT);
    expect(calls[0]?.org).toEqual(ORG);
    expect(calls[0]?.now).toEqual(NOW);
    expect(calls[0]?.counters).toEqual(COUNTERS);
    expect(calls[0]?.result).toEqual({
      allow: false,
      reason: 'org_daily_cap',
      nextAttemptAt: new Date('2026-01-15T14:00:00Z'),
    });
    const first = calls[0];
    if (first !== undefined) first.task.attempts = 9;
    expect(fake.calls()[0]?.task.attempts).toBe(0);
  });

  it("keeps one fake's scripts and calls to itself", () => {
    const a = new FakeMayCall();
    const b = new FakeMayCall();
    a.refuseNext('org_suspended');
    expect(ask(b)).toEqual({ allow: true });
    expect(ask(a)).toEqual({ allow: false, reason: 'org_suspended', nextAttemptAt: null });
    expect(a.calls()).toHaveLength(1);
    expect(b.calls()).toHaveLength(1);
  });
});

// FakeDialerProgress against its own contract suite (W2-DIAL; 9.2; domains/dialer.ts), and the fake's
// own behaviour: the reports it keeps for the tests of the runner and call setup, its leg controls,
// and the copies it returns.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { LegProgressReport, LegRef } from '../src/domains/dialer.ts';
import { FakeDialerProgress } from '../src/fakes/dialer.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import { type DialerProgressDriver, dialerProgressContract } from '../src/suites/dialer.ts';

dialerProgressContract('FakeDialerProgress', {
  create: () => {
    const progress = new FakeDialerProgress();
    const driver: DialerProgressDriver = {
      inTransaction: (orgId, work) => work(fakeOrgTransaction(orgId)),
      addLeg: (orgId, callId, leg) => progress.addLeg(orgId, callId, leg),
      progressOf: (orgId, callId, leg) => progress.progressOf(orgId, callId, leg),
    };
    return { subject: progress, driver };
  },
});

// The fake's own behaviour and test controls ------------------------------------------------------------

const ORG = 'org_a';
const OTHER_ORG = 'org_b';
const CALL = 'call_1';
const ENGINE_LEG: LegRef = { engineCallId: 'rtc_1' };
const CARRIER_LEG: LegRef = { carrierCallId: 'CA1' };

function ringing(leg: LegRef, eventId: string): LegProgressReport {
  return { callId: CALL, leg, progress: { kind: 'ringing' }, at: new Date('2026-12-04T15:00:00Z'), eventId };
}

describe('FakeDialerProgress', () => {
  it("keeps every report made in the organization's transactions, oldest first, including those it ignored", async () => {
    const progress = new FakeDialerProgress();
    progress.addLeg(ORG, CALL, ENGINE_LEG);
    const applied = ringing(ENGINE_LEG, 'evt_1');
    const unknownLeg = ringing(CARRIER_LEG, 'evt_2');
    const repeated = ringing(ENGINE_LEG, 'evt_1');
    for (const report of [applied, unknownLeg, repeated]) await progress.report(fakeOrgTransaction(ORG), report);
    expect(progress.reportsOf(ORG)).toEqual([applied, unknownLeg, repeated]);
    expect(progress.reportsOf(OTHER_ORG)).toEqual([]);
  });

  it("keeps a report under the organization of the transaction it was made in, not the call's (12)", async () => {
    const progress = new FakeDialerProgress();
    progress.addLeg(ORG, CALL, ENGINE_LEG);
    const report = ringing(ENGINE_LEG, 'evt_1');
    await progress.report(fakeOrgTransaction(OTHER_ORG), report);
    expect(progress.reportsOf(OTHER_ORG)).toEqual([report]);
    expect(progress.reportsOf(ORG)).toEqual([]);
    expect(progress.progressOf(ORG, CALL, ENGINE_LEG)).toBeNull();
  });

  it('adds legs to a call one by one, and refuses a leg the call already has', () => {
    const progress = new FakeDialerProgress();
    progress.addLeg(ORG, CALL, ENGINE_LEG);
    progress.addLeg(ORG, CALL, CARRIER_LEG);
    progress.addLeg(ORG, 'call_2', ENGINE_LEG);
    expect(() => progress.addLeg(ORG, CALL, { engineCallId: 'rtc_1' })).toThrow(Error);
    expect(progress.progressOf(ORG, CALL, ENGINE_LEG)).toBeNull();
    expect(progress.progressOf(ORG, CALL, CARRIER_LEG)).toBeNull();
  });

  it('throws a TypeError for a LegRef that names no ID, an empty one, or both (LegRef)', () => {
    const progress = new FakeDialerProgress();
    // @ts-expect-error a LegRef names one ID, never both: this doesn't compile, and the fake refuses it at run time too.
    const both: LegRef = { engineCallId: 'rtc_1', carrierCallId: 'CA1' };
    const none = {} as LegRef;
    expect(() => progress.addLeg(ORG, CALL, both)).toThrow(TypeError);
    expect(() => progress.addLeg(ORG, CALL, none)).toThrow(TypeError);
    expect(() => progress.addLeg(ORG, CALL, { carrierCallId: '' })).toThrow(TypeError);
  });

  it('ignores a report whose LegRef names no leg, without an error', async () => {
    const progress = new FakeDialerProgress();
    progress.addLeg(ORG, CALL, ENGINE_LEG);
    await progress.report(fakeOrgTransaction(ORG), ringing({} as LegRef, 'evt_1'));
    expect(progress.progressOf(ORG, CALL, ENGINE_LEG)).toBeNull();
  });

  it('returns copies, so a test changing what it read changes nothing stored', async () => {
    const progress = new FakeDialerProgress();
    progress.addLeg(ORG, CALL, ENGINE_LEG);
    const report: LegProgressReport = {
      callId: CALL,
      leg: ENGINE_LEG,
      progress: { kind: 'failed', phase: 'ringing', sipCode: 486, failure: null },
      at: new Date('2026-12-04T15:00:00Z'),
      eventId: 'evt_1',
    };
    await progress.report(fakeOrgTransaction(ORG), report);
    report.progress = { kind: 'answered' };
    const read = progress.progressOf(ORG, CALL, ENGINE_LEG);
    if (read?.kind === 'failed') read.sipCode = 480;
    const [kept] = progress.reportsOf(ORG);
    if (kept !== undefined) kept.eventId = 'evt_changed';
    expect(progress.progressOf(ORG, CALL, ENGINE_LEG)).toEqual({
      kind: 'failed',
      phase: 'ringing',
      sipCode: 486,
      failure: null,
    });
    expect(progress.reportsOf(ORG).map((stored) => [stored.eventId, stored.progress.kind])).toEqual([
      ['evt_1', 'failed'],
    ]);
  });
});

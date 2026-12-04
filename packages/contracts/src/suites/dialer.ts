// The DialerProgress contract (W2-DIAL; 9.2 "Failover rules", OUT-7; 10.1; 12). W2-DIAL's
// implementation passes it against its test database, and so does FakeDialerProgress. The runner and
// call setup report how far the legs the dialer placed got (domains/dialer.ts); the driver adds the
// legs, as the dialer records them once `place` answers (8 `call_attempt_legs`), and reads back the
// progress each reached. Every report runs in a transaction the driver opens as the organization
// (TransactionDriver). Every rule is tested for a leg named by its engine call ID (Out-A) and for one
// named by its carrier call ID (Out-B). DialerProgress has no optional features: every implementation
// keeps its legs and their progress, which the dialer waits on.
//
// domains/dialer.ts states the conservative readings the suite tests: a failure is final, so nothing
// moves a failed leg, not even a failure in a later phase; an event ID is the organization's, so a
// repeat changes nothing whichever leg or call it names, while another organization's report with the
// same ID is another event (12); a leg belongs to its call, so a report never moves a leg of another
// call with the same vendor ID; reports for one leg that arrive at once still only move it forward, in
// transactions the driver runs at the same time (expectConcurrentTransactions); and a report that
// arrives before the dialer records its leg is kept and applied when it does, in the order the reports
// came, so a leg that rang is never dialed again on the next route. The dialer writes the call before
// it places a leg (DialTask.callId), so the suite keeps reports only for a call that has a leg
// already.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { CallId, OrgId } from '../common.ts';
import type { DialerProgress, LegProgress, LegRef } from '../domains/dialer.ts';
import {
  type CreateInstance,
  expectConcurrentTransactions,
  type SuiteInstance,
  type TransactionDriver,
} from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/** What dialerProgressContract needs beyond DialerProgress, bound to the subject. */
export interface DialerProgressDriver extends TransactionDriver {
  /**
   * Records a leg the dialer placed for the organization's outbound call, named by the vendor's ID for
   * it, as the dialer does once `place` answers `ok` (8 `call_attempt_legs`; OutboundRoute.place).
   * Makes the call first when it doesn't exist yet (8 `calls`), and keeps the call's other legs. The
   * leg starts with no progress, apart from the reports the subject kept for it (domains/dialer.ts).
   * The suite never adds a leg twice.
   */
  addLeg(orgId: OrgId, callId: CallId, leg: LegRef): unknown;
  /** The progress the leg reached, as stored; null when it has none yet, or the call has no such leg. */
  progressOf(orgId: OrgId, callId: CallId, leg: LegRef): Awaitable<LegProgress | null>;
}

/** How dialerProgressContract reaches the implementation under test. */
export interface DialerProgressContractOptions {
  /** A fresh implementation with no calls, and its driver, for each test; `dispose` runs after the test. */
  create: CreateInstance<DialerProgress, DialerProgressDriver>;
}

type Instance = SuiteInstance<DialerProgress, DialerProgressDriver>;

// Fixtures -----------------------------------------------------------------------------------------

const ORG_A = 'org_dialer_contract_a';
const ORG_B = 'org_dialer_contract_b';
const CALL_1 = 'call_dialer_contract_1';
const CALL_2 = 'call_dialer_contract_2';
/** A call no organization has. */
const CALL_MISSING = 'call_dialer_contract_missing';
/** Organization B's call, for the tenant isolation tests. */
const CALL_B = 'call_dialer_contract_b';

/** When the first report of a test was seen; each later one is a second later. */
const FIRST_SEEN = Date.parse('2026-12-07T15:00:00Z');

const RINGING: LegProgress = { kind: 'ringing' };
const ANSWERED: LegProgress = { kind: 'answered' };
/** Creation failed with a 503 before it rang: the dialer tries the next route, and the breaker counts it (9.2, 7.3). */
const UNREACHABLE: LegProgress = { kind: 'failed', phase: 'pre_ring', sipCode: 503, failure: 'unavailable' };
/** Busy once it rang (486): the retry policy decides (9.2). */
const BUSY: LegProgress = { kind: 'failed', phase: 'ringing', sipCode: 486, failure: null };
/** Rang with no answer (480): the retry policy decides (9.2). */
const NO_ANSWER: LegProgress = { kind: 'failed', phase: 'ringing', sipCode: 480, failure: null };
/** Dropped after the answer: no automatic redial (9.2). */
const DROPPED: LegProgress = { kind: 'failed', phase: 'after_answer', sipCode: null, failure: null };

/** One way a LegRef names a leg (domains/dialer.ts): the engine's ID for Out-A, the carrier's for Out-B. */
interface LegForm {
  /** How the form reads in test names. */
  label: string;
  /** The leg whose vendor ID is `vendor_call_dialer_contract_<n>`, in this form. */
  leg(n: number): LegRef;
  /** The same ID in the other form: another leg. */
  otherForm(n: number): LegRef;
}

function vendorCallId(n: number): string {
  return `vendor_call_dialer_contract_${n}`;
}

const LEG_FORMS: readonly LegForm[] = [
  {
    label: 'its engine call ID (Out-A)',
    leg: (n) => ({ engineCallId: vendorCallId(n) }),
    otherForm: (n) => ({ carrierCallId: vendorCallId(n) }),
  },
  {
    label: 'its carrier call ID (Out-B)',
    leg: (n) => ({ carrierCallId: vendorCallId(n) }),
    otherForm: (n) => ({ engineCallId: vendorCallId(n) }),
  },
];

/** One test's view of the subject, for legs named in one form; each report in its own transaction. */
class DialerSuiteCase {
  readonly form: LegForm;
  readonly #instance: Instance;
  #reports = 0;

  constructor(instance: Instance, form: LegForm) {
    this.#instance = instance;
    this.form = form;
  }

  /** Adds leg `n` (in the test's form) to the organization's call, and returns it. */
  async addLeg(callId: CallId, n: number, orgId: OrgId = ORG_A): Promise<LegRef> {
    const leg = this.form.leg(n);
    await this.#instance.driver.addLeg(orgId, callId, leg);
    return leg;
  }

  /**
   * Reports the leg's progress in the organization's transaction, seen a second after the previous
   * report unless `at` is given, with a new event ID unless one is given.
   */
  async report(
    callId: CallId,
    leg: LegRef,
    progress: LegProgress,
    { eventId, orgId = ORG_A, at }: { eventId?: string; orgId?: OrgId; at?: Date } = {},
  ): Promise<void> {
    this.#reports += 1;
    const report = {
      callId,
      leg,
      progress,
      at: at ?? new Date(FIRST_SEEN + this.#reports * 1000),
      eventId: eventId ?? `evt_dialer_contract_${this.#reports}`,
    };
    await this.#instance.driver.inTransaction(orgId, (tx) => this.#instance.subject.report(tx, report));
  }

  async progress(callId: CallId, leg: LegRef, orgId: OrgId = ORG_A): Promise<LegProgress | null> {
    return this.#instance.driver.progressOf(orgId, callId, leg);
  }

  /** Fails unless the driver runs calls made at the same time at the same time (TransactionDriver). */
  async driverRunsCallsAtOnce(orgId: OrgId = ORG_A): Promise<void> {
    await expectConcurrentTransactions(this.#instance.driver, orgId);
  }
}

export function dialerProgressContract(subject: string, options: DialerProgressContractOptions): void {
  /** One test with a fresh instance, for legs named in `form`, disposed of after it. */
  const test = (title: string, form: LegForm, body: (c: DialerSuiteCase) => Promise<void>): void => {
    it(title, async () => {
      const instance = await options.create();
      try {
        await body(new DialerSuiteCase(instance, form));
      } finally {
        await instance.dispose?.();
      }
    });
  };

  describe(`DialerProgress contract: ${subject}`, () => {
    for (const form of LEG_FORMS) {
      describe(`a leg named by ${form.label}`, () => {
        test(
          'starts with no progress, then moves forward: ringing, answered, then dropped after the answer (9.2)',
          form,
          async (c) => {
            const leg = await c.addLeg(CALL_1, 1);
            expect(await c.progress(CALL_1, leg)).toBeNull();
            await c.report(CALL_1, leg, RINGING);
            expect(await c.progress(CALL_1, leg)).toEqual(RINGING);
            await c.report(CALL_1, leg, ANSWERED);
            expect(await c.progress(CALL_1, leg)).toEqual(ANSWERED);
            await c.report(CALL_1, leg, DROPPED);
            expect(await c.progress(CALL_1, leg)).toEqual(DROPPED);
          },
        );

        test(
          'a failure in the phase the leg reached moves it forward: busy or no answer once it rang (9.2: the retry policy decides)',
          form,
          async (c) => {
            const busy = await c.addLeg(CALL_1, 1);
            const unanswered = await c.addLeg(CALL_1, 2);
            await c.report(CALL_1, busy, RINGING);
            await c.report(CALL_1, unanswered, RINGING);
            await c.report(CALL_1, busy, BUSY);
            expect(await c.progress(CALL_1, busy)).toEqual(BUSY);
            expect(await c.progress(CALL_1, unanswered)).toEqual(RINGING);
            await c.report(CALL_1, unanswered, NO_ANSWER);
            expect(await c.progress(CALL_1, unanswered)).toEqual(NO_ANSWER);
            expect(await c.progress(CALL_1, busy)).toEqual(BUSY);
          },
        );

        test(
          'a leg can move ahead with nothing before it: an answer, or a failure in any phase (a ringing reported late or never)',
          form,
          async (c) => {
            const cases: Array<[number, LegProgress]> = [
              [1, ANSWERED],
              [2, UNREACHABLE],
              [3, NO_ANSWER],
              [4, DROPPED],
            ];
            for (const [n, progress] of cases) {
              const leg = await c.addLeg(CALL_1, n);
              await c.report(CALL_1, leg, progress);
              expect(await c.progress(CALL_1, leg)).toEqual(progress);
            }
          },
        );

        test('a late ringing or answer after a failure changes nothing (domains/dialer.ts)', form, async (c) => {
          const unreachable = await c.addLeg(CALL_1, 1);
          await c.report(CALL_1, unreachable, UNREACHABLE);
          await c.report(CALL_1, unreachable, RINGING);
          expect(await c.progress(CALL_1, unreachable)).toEqual(UNREACHABLE);
          await c.report(CALL_1, unreachable, ANSWERED);
          expect(await c.progress(CALL_1, unreachable)).toEqual(UNREACHABLE);

          const busy = await c.addLeg(CALL_1, 2);
          await c.report(CALL_1, busy, BUSY);
          await c.report(CALL_1, busy, ANSWERED);
          await c.report(CALL_1, busy, RINGING);
          expect(await c.progress(CALL_1, busy)).toEqual(BUSY);
        });

        test('a late ringing after the answer changes nothing (domains/dialer.ts)', form, async (c) => {
          const leg = await c.addLeg(CALL_1, 1);
          await c.report(CALL_1, leg, ANSWERED);
          await c.report(CALL_1, leg, RINGING);
          expect(await c.progress(CALL_1, leg)).toEqual(ANSWERED);
        });

        test(
          'a failure in an earlier phase than the leg reached changes nothing (domains/dialer.ts)',
          form,
          async (c) => {
            const rang = await c.addLeg(CALL_1, 1);
            await c.report(CALL_1, rang, RINGING);
            await c.report(CALL_1, rang, UNREACHABLE);
            expect(await c.progress(CALL_1, rang)).toEqual(RINGING);

            const answered = await c.addLeg(CALL_1, 2);
            await c.report(CALL_1, answered, ANSWERED);
            await c.report(CALL_1, answered, BUSY);
            expect(await c.progress(CALL_1, answered)).toEqual(ANSWERED);
            await c.report(CALL_1, answered, UNREACHABLE);
            expect(await c.progress(CALL_1, answered)).toEqual(ANSWERED);
          },
        );

        test(
          'a failed leg stays as it failed: a later failure, even in a later phase, changes nothing (domains/dialer.ts, read as: a failure is final)',
          form,
          async (c) => {
            const unreachable = await c.addLeg(CALL_1, 1);
            await c.report(CALL_1, unreachable, UNREACHABLE);
            await c.report(CALL_1, unreachable, BUSY);
            expect(await c.progress(CALL_1, unreachable)).toEqual(UNREACHABLE);
            await c.report(CALL_1, unreachable, DROPPED);
            expect(await c.progress(CALL_1, unreachable)).toEqual(UNREACHABLE);

            const unanswered = await c.addLeg(CALL_1, 2);
            await c.report(CALL_1, unanswered, NO_ANSWER);
            await c.report(CALL_1, unanswered, BUSY);
            expect(await c.progress(CALL_1, unanswered)).toEqual(NO_ANSWER);
          },
        );

        test(
          "an event reported again changes nothing, whatever the second report says (10.1: idempotent on the provider's event ID)",
          form,
          async (c) => {
            const rang = await c.addLeg(CALL_1, 1);
            await c.report(CALL_1, rang, RINGING, { eventId: 'evt_dialer_contract_repeated_1' });
            await c.report(CALL_1, rang, RINGING, { eventId: 'evt_dialer_contract_repeated_1' });
            await c.report(CALL_1, rang, ANSWERED, { eventId: 'evt_dialer_contract_repeated_1' });
            expect(await c.progress(CALL_1, rang)).toEqual(RINGING);
            await c.report(CALL_1, rang, ANSWERED, { eventId: 'evt_dialer_contract_repeated_2' });
            expect(await c.progress(CALL_1, rang)).toEqual(ANSWERED);

            const answered = await c.addLeg(CALL_1, 2);
            await c.report(CALL_1, answered, ANSWERED, { eventId: 'evt_dialer_contract_repeated_3' });
            await c.report(CALL_1, answered, DROPPED, { eventId: 'evt_dialer_contract_repeated_3' });
            expect(await c.progress(CALL_1, answered)).toEqual(ANSWERED);
          },
        );

        test(
          'an event the organization already reported changes nothing, whichever leg or call the repeat names (10.1; 12: idempotent on the event ID within the organization)',
          form,
          async (c) => {
            const first = await c.addLeg(CALL_1, 1);
            const second = await c.addLeg(CALL_1, 2);
            const onCall2 = await c.addLeg(CALL_2, 3);
            await c.report(CALL_1, first, RINGING, { eventId: 'evt_dialer_contract_org_1' });
            await c.report(CALL_1, second, RINGING, { eventId: 'evt_dialer_contract_org_1' });
            await c.report(CALL_2, onCall2, ANSWERED, { eventId: 'evt_dialer_contract_org_1' });
            expect(await c.progress(CALL_1, first)).toEqual(RINGING);
            expect(await c.progress(CALL_1, second)).toBeNull();
            expect(await c.progress(CALL_2, onCall2)).toBeNull();

            // An event first reported for a leg the dialer hadn't recorded is a repeat for any other leg.
            await c.report(CALL_1, c.form.leg(4), ANSWERED, { eventId: 'evt_dialer_contract_org_2' });
            await c.report(CALL_1, second, ANSWERED, { eventId: 'evt_dialer_contract_org_2' });
            expect(await c.progress(CALL_1, second)).toBeNull();

            // New events still move them.
            await c.report(CALL_1, second, RINGING);
            await c.report(CALL_2, onCall2, ANSWERED);
            expect(await c.progress(CALL_1, second)).toEqual(RINGING);
            expect(await c.progress(CALL_2, onCall2)).toEqual(ANSWERED);
          },
        );

        test('reports that arrive at once still only move the leg forward (domains/dialer.ts)', form, async (c) => {
          const leg = await c.addLeg(CALL_1, 1);
          await c.driverRunsCallsAtOnce();
          await Promise.all([
            c.report(CALL_1, leg, DROPPED),
            c.report(CALL_1, leg, ANSWERED),
            c.report(CALL_1, leg, RINGING),
          ]);
          expect(await c.progress(CALL_1, leg)).toEqual(DROPPED);
        });

        test(
          "a report for a leg the call doesn't have moves no other leg, without an error (domains/dialer.ts)",
          form,
          async (c) => {
            const first = await c.addLeg(CALL_1, 1);
            const ofCall2 = await c.addLeg(CALL_2, 2);
            // Another call's leg, a leg no call has, a call the organization doesn't have, and the
            // first leg's ID in the other form, which names another leg.
            await c.report(CALL_1, ofCall2, ANSWERED);
            await c.report(CALL_1, c.form.leg(9), ANSWERED);
            await c.report(CALL_MISSING, first, ANSWERED);
            await c.report(CALL_1, c.form.otherForm(1), ANSWERED);
            expect(await c.progress(CALL_1, first)).toBeNull();
            expect(await c.progress(CALL_2, ofCall2)).toBeNull();
            expect(await c.progress(CALL_1, ofCall2)).toBeNull();
            expect(await c.progress(CALL_1, c.form.leg(9))).toBeNull();
            expect(await c.progress(CALL_1, c.form.otherForm(1))).toBeNull();
            await c.report(CALL_1, first, RINGING);
            expect(await c.progress(CALL_1, first)).toEqual(RINGING);
            expect(await c.progress(CALL_2, ofCall2)).toBeNull();
          },
        );

        test(
          'a report that arrives before the dialer records its leg moves the leg once recorded, so a leg that rang is never dialed again (domains/dialer.ts; 20.5 W2-DIAL: no phone rung twice)',
          form,
          async (c) => {
            const first = await c.addLeg(CALL_1, 1);
            await c.report(CALL_1, first, UNREACHABLE);
            // The next route's carrier says the leg rings before `place` has answered with its ID.
            const next = c.form.leg(2);
            await c.report(CALL_1, next, RINGING);
            expect(await c.progress(CALL_1, next)).toBeNull();
            expect(await c.progress(CALL_1, first)).toEqual(UNREACHABLE);
            await c.addLeg(CALL_1, 2);
            expect(await c.progress(CALL_1, next)).toEqual(RINGING);
            await c.report(CALL_1, next, ANSWERED);
            expect(await c.progress(CALL_1, next)).toEqual(ANSWERED);
            expect(await c.progress(CALL_1, first)).toEqual(UNREACHABLE);
          },
        );

        test(
          'reports kept for a leg apply in the order they came, once per event, and only forward (domains/dialer.ts; 10.1)',
          form,
          async (c) => {
            // The dialer writes the call before it places a leg (DialTask.callId; 9.2): an earlier route's leg.
            await c.addLeg(CALL_1, 4);

            // A failure that came first is final: the answer after it changes nothing.
            const unanswered = c.form.leg(1);
            await c.report(CALL_1, unanswered, NO_ANSWER);
            await c.report(CALL_1, unanswered, ANSWERED);
            await c.addLeg(CALL_1, 1);
            expect(await c.progress(CALL_1, unanswered)).toEqual(NO_ANSWER);

            // An answer that came first holds against the late ringing and the earlier-phase failure.
            const answered = c.form.leg(2);
            await c.report(CALL_1, answered, ANSWERED);
            await c.report(CALL_1, answered, RINGING);
            await c.report(CALL_1, answered, NO_ANSWER);
            await c.addLeg(CALL_1, 2);
            expect(await c.progress(CALL_1, answered)).toEqual(ANSWERED);

            // The same event kept twice counts once, and is still a repeat after the leg is recorded.
            const repeated = c.form.leg(3);
            await c.report(CALL_1, repeated, RINGING, { eventId: 'evt_dialer_contract_kept_1' });
            await c.report(CALL_1, repeated, ANSWERED, { eventId: 'evt_dialer_contract_kept_1' });
            await c.addLeg(CALL_1, 3);
            expect(await c.progress(CALL_1, repeated)).toEqual(RINGING);
            await c.report(CALL_1, repeated, ANSWERED, { eventId: 'evt_dialer_contract_kept_1' });
            expect(await c.progress(CALL_1, repeated)).toEqual(RINGING);
          },
        );

        test(
          'reports kept for a leg apply in the order they came, not by when the reporter saw them (domains/dialer.ts)',
          form,
          async (c) => {
            await c.addLeg(CALL_1, 4);
            // The failure came first, though the reporter saw the answer earlier: the failure is final.
            const unanswered = c.form.leg(1);
            await c.report(CALL_1, unanswered, NO_ANSWER, { at: new Date(FIRST_SEEN + 60_000) });
            await c.report(CALL_1, unanswered, ANSWERED, { at: new Date(FIRST_SEEN + 30_000) });
            await c.addLeg(CALL_1, 1);
            expect(await c.progress(CALL_1, unanswered)).toEqual(NO_ANSWER);

            // The answer came first, though the reporter saw the failure before ringing earlier.
            const answered = c.form.leg(2);
            await c.report(CALL_1, answered, ANSWERED, { at: new Date(FIRST_SEEN + 60_000) });
            await c.report(CALL_1, answered, UNREACHABLE, { at: new Date(FIRST_SEEN + 30_000) });
            await c.addLeg(CALL_1, 2);
            expect(await c.progress(CALL_1, answered)).toEqual(ANSWERED);
          },
        );

        test(
          'a report kept for a leg reaches only that leg: not another leg of the call, the same leg on another call, or another organization\'s (12; AGENTS.md "Tenant isolation")',
          form,
          async (c) => {
            // Both calls exist before their legs are placed (DialTask.callId; 9.2): an earlier route's leg on each.
            await c.addLeg(CALL_1, 5);
            await c.addLeg(CALL_2, 6);
            await c.report(CALL_1, c.form.leg(3), ANSWERED);
            const another = await c.addLeg(CALL_1, 4);
            expect(await c.progress(CALL_1, another)).toBeNull();
            await c.report(CALL_2, c.form.leg(1), ANSWERED);
            await c.report(CALL_1, c.form.leg(2), ANSWERED, { orgId: ORG_B });
            const onCall1 = await c.addLeg(CALL_1, 1);
            const ofA = await c.addLeg(CALL_1, 2, ORG_A);
            expect(await c.progress(CALL_1, onCall1)).toBeNull();
            expect(await c.progress(CALL_1, ofA, ORG_A)).toBeNull();
            await c.report(CALL_1, ofA, RINGING);
            expect(await c.progress(CALL_1, ofA, ORG_A)).toEqual(RINGING);
            const kept = await c.addLeg(CALL_1, 3);
            expect(await c.progress(CALL_1, kept)).toEqual(ANSWERED);
            expect(await c.progress(CALL_1, another)).toBeNull();
          },
        );

        test(
          'one organization can\'t move another\'s leg, even naming its call and leg (12; AGENTS.md "Tenant isolation")',
          form,
          async (c) => {
            const ofA = await c.addLeg(CALL_1, 1, ORG_A);
            const ofB = await c.addLeg(CALL_B, 2, ORG_B);
            await c.report(CALL_1, ofA, ANSWERED, { orgId: ORG_B });
            await c.report(CALL_B, ofB, ANSWERED, { orgId: ORG_A });
            expect(await c.progress(CALL_1, ofA, ORG_A)).toBeNull();
            expect(await c.progress(CALL_B, ofB, ORG_B)).toBeNull();
            await c.report(CALL_1, ofA, RINGING, { orgId: ORG_A });
            expect(await c.progress(CALL_1, ofA, ORG_A)).toEqual(RINGING);
            expect(await c.progress(CALL_1, ofA, ORG_B)).toBeNull();
            expect(await c.progress(CALL_B, ofB, ORG_B)).toBeNull();
          },
        );

        test("an event ID one organization reported doesn't hold back another's report (12; 10.1)", form, async (c) => {
          const ofA = await c.addLeg(CALL_1, 1, ORG_A);
          const ofB = await c.addLeg(CALL_B, 2, ORG_B);
          await c.report(CALL_B, ofB, RINGING, { orgId: ORG_B, eventId: 'evt_dialer_contract_shared' });
          await c.report(CALL_1, ofA, RINGING, { orgId: ORG_A, eventId: 'evt_dialer_contract_shared' });
          expect(await c.progress(CALL_B, ofB, ORG_B)).toEqual(RINGING);
          expect(await c.progress(CALL_1, ofA, ORG_A)).toEqual(RINGING);
        });
      });
    }
  });
}

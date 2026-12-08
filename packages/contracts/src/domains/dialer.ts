// What the dialer learns about the legs it placed (9.2, OUT-7). A route's `place` resolves once the
// leg exists (vendors/outbound-route.ts); whether the leg then rings reaches the dialer from whoever
// sees the call: the runner, which follows an Out-A leg's engine events (VoiceEngine.follow, and the
// events parseEvents read from webhooks), and call setup, which receives an Out-B leg's carrier
// statuses (10.1 `call-status`). W2-DIAL implements it; W1-RUN and W1-SETUP call it.

import type { CallId, OrgTransaction } from '../common.ts';
import type { VendorFailureKind } from '../vendors/errors.ts';

/** How far a leg got (VoiceEvent `ringing`, `answered`, `failed`; CarrierEvent `call.status`). */
export type LegProgress =
  | {
      /** It rang, or the SIP signalling progressed (18x): the 10 s rule is met (9.2). */
      kind: 'ringing';
    }
  | { kind: 'answered' }
  | {
      kind: 'failed';
      /**
       * Before ringing, the dialer moves the attempt to the next route, unless it failed as a busy or
       * no answer (`sipCode`); after ringing, and for a busy or no answer before it, the retry policy
       * decides (9.2; QUESTIONS.md Q12).
       */
      phase: 'pre_ring' | 'ringing' | 'after_answer';
      /** The final SIP response where known: 486, 600 and 603 are busy; 408, 480 and 487 are no answer. */
      sipCode: number | null;
      /** For a failure before ringing, what the route's breaker counts (7.3); null when it isn't a vendor failure. */
      failure: VendorFailureKind | null;
    };

/**
 * A leg of a call, named by the vendor's own ID for it: the engine's for Out-A, the carrier's for
 * Out-B (PlaceResult). Exactly one of the two: the kind of ID is part of the name, and so is the call
 * (8 `call_attempt_legs.call_id`): the same ID under another call names another leg.
 */
export type LegRef = { engineCallId: string; carrierCallId?: never } | { carrierCallId: string; engineCallId?: never };

export interface LegProgressReport {
  callId: CallId;
  leg: LegRef;
  progress: LegProgress;
  /** When the reporter saw it. */
  at: Date;
  /** The provider's event ID (10.1): reporting the same event twice changes nothing. */
  eventId: string;
}

/** Where leg progress goes (W2-DIAL). */
export interface DialerProgress {
  /**
   * Records a leg's progress, in the organization's transaction. Refuses nothing.
   * - Idempotent on `eventId` within the organization (10.1; 12): a report of an event already
   *   reported changes nothing, whatever it says and whichever leg or call it names, whether the first
   *   report moved a leg, was kept or changed nothing; another organization's event with the same ID
   *   is another event.
   * - Progress only moves forward: ringing, then answered, then a failure in the phase the leg reached
   *   or a later one. A late `ringing` after the answer, or a failure in an earlier phase, changes
   *   nothing, and a failure is final: nothing changes a failed leg. Reports for one leg that arrive at
   *   once still only move it forward (the implementation locks the leg or updates it conditionally).
   * - A report for a leg the dialer hasn't recorded yet (an Out-B status callback can arrive before
   *   `place` has answered) is kept for the call and applied, in the order the reports came (not by
   *   `at`), when the dialer records that leg, so a leg that rang is never taken for a silent one and
   *   dialed again on the next route (20.5 W2-DIAL: no phone rung twice). It moves no other leg: a
   *   report names its leg by `callId` and `leg` together, so it never moves a leg of another call,
   *   even one with the same vendor ID.
   * - A report made in another organization's transaction never moves this organization's legs.
   * - The reporter checks the credential first. Call setup reports a carrier status only when the
   *   webhook's credential (`VerifiedHook.credential`) is the one the dialer placed that call's legs
   *   with, and drops it otherwise, before it opens the call's organization transaction: the `call`
   *   parameter of a status URL names the call, and a default credential serves every organization,
   *   so nothing else stops one account's webhook from moving another organization's leg
   *   (DialAndBridgeInput.statusUrl; QUESTIONS.md Q174). `report` can't check it, because it never
   *   sees the webhook; the test is W1-SETUP's.
   * The dialer, which waits for its leg, then moves on as OutboundRoute.place describes.
   */
  report(tx: OrgTransaction, report: LegProgressReport): Promise<void>;
}

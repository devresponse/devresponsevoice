// An outbound route: one way to place a call (10.6, 9.2). Out-A: the engine dials through the
// carrier's termination. Out-B: the carrier dials, detects a machine and bridges to the engine.
// Routes are interchangeable and ordered by configuration (OUT-7). Built by W2-DIAL (Out-A on GPT-Live
// and Out-B), W3-UV (`A-uv-*`) and W3-EL (`A-el-*`), on either carrier (4.2).

import type { CallId, CallTaskId, E164, OrgId } from '../common.ts';
import type { OutboundPurpose } from '../tools.ts';
import type { CarrierId } from './carrier.ts';
import type { Credential } from './credentials.ts';
import type { VendorFailureKind } from './errors.ts';
import type { EngineId, SessionPlan, TerminationRef } from './voice-engine.ts';

/** One attempt the dialer hands to a route, after `mayCall` allowed it and minutes were reserved (9.2). */
export interface DialTask {
  orgId: OrgId;
  taskId: CallTaskId;
  /** The call row the dialer wrote before placing (9.2). */
  callId: CallId;
  to: E164;
  /** The caller ID shown (11.3). */
  from: E164;
  purpose: OutboundPurpose;
  /** 1 for the task's first attempt. */
  attempt: number;
  /**
   * The credentials this attempt runs on, resolved once by the dialer before it writes the call row
   * (7.5 "Per call"): the engine's, which `calls.credential_id` keeps, and the carrier's, which the
   * leg keeps for hanging up. The route binds its engine and carrier to them.
   */
  credentials: { engine: Credential; carrier: Credential };
  /**
   * For engine-dials routes (Out-A): the termination of the trunk held in the account of
   * `credentials.carrier` (8 `trunks.credential_id`), with its SIP username and password, which the
   * dialer reads back from where W1-CRED keeps them (QUESTIONS.md Q9). Null for carrier-dials routes,
   * or when that account's trunk has no termination: an engine-dials route then answers `config`
   * (`invalid_request`) without dialling.
   */
  termination: TerminationRef | null;
  /**
   * For carrier-dials routes (Out-B): a signed URL of the organization's voicemail recording (11.3
   * "Voicemail"), which W2-VM stores with BlobStore (QUESTIONS.md Q12), in audio the carrier plays (WAV
   * or MP3) and still fetchable when the dial's AMD result comes. The route passes it as
   * DialAndBridgeInput.voicemailAudioUrl, which the carrier plays on a machine (9.2 "Out-B bridge"
   * step 4). Null for engine-dials routes; a carrier-dials route given null answers `config`
   * (`invalid_request`) without dialling.
   */
  voicemailAudioUrl: string | null;
}

/**
 * What `place` itself saw go wrong (9.2 "Failover rules"), and what the dialer does:
 * - `pre_ring`: creation refused, 5xx, or the create request timing out: try the next route.
 * - `config`: the route can't work as configured (no trunk, no termination, no voicemail recording):
 *   try the next route within the same attempt (a carrier-dials route needs no termination, and an
 *   engine-dials route no voicemail recording).
 * - `auth`: the credential was refused: try the next route within the same attempt (9.2 "auth
 *   error": yes); when the credential `PlaceResult.credential` names is an organization's, also
 *   report it with CredentialResolver.reportFailure(id, 'auth', …) (7.5).
 * - `rate_limited`: a capacity limit: shed, don't count toward the breaker (7.3; QUESTIONS.md Q108).
 * "No ringing or SIP progress within 10 s" is the dialer's to apply once the leg exists (`place`).
 */
export type PlaceFailureClass = 'pre_ring' | 'config' | 'auth' | 'rate_limited';

export type PlaceResult =
  | {
      ok: true;
      /** The leg the dialer records (8, `call_attempt_legs`). */
      legId: string;
      engineCallId?: string;
      carrierCallId?: string;
    }
  | {
      ok: false;
      failureClass: PlaceFailureClass;
      /**
       * What the route's breaker counts (7.3 "breakers per route"; `countsTowardBreaker`):
       * `unavailable`, `timeout` (the create request timed out) and `quota` (an account that can't be
       * used; QUESTIONS.md Q108) count; a refused creation is `invalid_request` and doesn't.
       */
      kind: VendorFailureKind;
      /**
       * Which of the task's credentials the failure is about (DialTask.credentials). For `auth`, the
       * one the vendor refused, which the dialer reports with CredentialResolver.reportFailure(id,
       * 'auth', …) when it is an organization's (7.5 "On failure"). For kind `quota`, whatever its
       * class, the one whose account can't be used: the dialer records the route's health sample on
       * that account (HealthSampleBase.account; `healthAccountOf`), which opens an organization
       * account's breaker at once, and reports an organization's with reportFailure(id, 'quota', …)
       * (7.3 "Breakers per account", 7.5; QUESTIONS.md Q6, Q70, Q108). Null for the other failures,
       * which are about neither: `config`, `rate_limited`, and a `pre_ring` of another kind.
       */
      credential: 'engine' | 'carrier' | null;
      detail: string;
    };

export interface OutboundRoute {
  /** For example `A-oa-tw` (engine GPT-Live, carrier Twilio) or `B-tw-oa`. */
  readonly id: string;
  readonly method: 'engine-dials' | 'carrier-dials';
  readonly engine: EngineId;
  readonly carrier: CarrierId;
  /**
   * Places the call, and resolves as soon as the leg exists (`ok: true` with its IDs), without waiting
   * for it to ring. Failures it sees itself are results, not exceptions, so the dialer can fail over
   * within the same attempt; only a failure before ringing moves to the next route (9.2). A failure
   * result leaves no leg up: a failed result carries no leg ID the dialer could hang up, so a leg the
   * vendor may have created before a create request timed out is hung up by the route before it
   * answers (9.2: a phone is never rung twice).
   *
   * Whether the leg then rings reaches the dialer through DialerProgress (domains/dialer.ts): the
   * runner reports an Out-A leg's engine events, and call setup an Out-B leg's carrier statuses. The
   * dialer waits OUTBOUND_DIALING.NO_PROGRESS_NEXT_ROUTE_MS from `ok` for ringing or SIP progress. On
   * none, or a `failed` before ringing that isn't a busy or no answer, it hangs the leg up
   * (VoiceEngine.hangUp bound to `credentials.engine`, or Carrier.hangUp bound to
   * `credentials.carrier`), records a `pre_ring` sample for the route, and tries the next route (9.2;
   * QUESTIONS.md Q12). The sample is a `timeout` failure when nothing came; for a `failed` report it is
   * the report's `failure`, or `ok` when that is null (LegProgress), so a number that doesn't exist
   * never opens a route's breaker. A busy or no answer on the leg it is waiting on (`sipCode` 486, 600
   * or 603; 408, 480 or 487), before ringing as after, is the callee's answer, not the route's: the
   * dialer tries no other route, records no failure for this one, and finishes the attempt
   * (TaskService.finishAttempt) as `called`, with `observed` `busy` or `no_answer`, for the retry
   * policy (9.2, OUT-4).
   */
  place(task: DialTask, plan: SessionPlan): Promise<PlaceResult>;
}

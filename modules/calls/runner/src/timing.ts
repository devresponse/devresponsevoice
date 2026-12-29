// Every interval the runner keeps. The design's numbers come from the contracts' constants
// (CALL_TIMING, CALLER_VERIFICATION); the rest are this package's own choices, each recorded in
// QUESTIONS.md, and tests pass shorter ones.

import { CALL_TIMING } from '@devresponse/voice-contracts';

export interface RunnerTimings {
  /**
   * How long a lease runs from its last renewal. The design's lapse (9.3: "a crashed runner's leases
   * lapse after 10 s") less two sweeps, so a crashed copy's calls are taken within
   * CALL_TIMING.LEASE_LAPSE_MS of its crash (QUESTIONS.md Q4).
   */
  leaseMs: number;
  /** How often a copy renews the leases it holds: well inside `leaseMs`. */
  renewMs: number;
  /** How often the sweeper looks for calls with no holder or a lapsed lease. */
  sweepMs: number;
  /** How often each call's timers are checked: nudge, silence, limits, commands, keypad. */
  tickMs: number;
  /** How often each call's commands, keypad check and webhook events are read (a NOTIFY only hints). */
  pollMs: number;
  /** The agent has stopped speaking once it has been quiet this long (QUESTIONS.md Q6). */
  agentQuietMs: number;
  /** A speaker's partial transcript becomes a turn once they have been quiet this long (QUESTIONS.md Q5). */
  turnGapMs: number;
  /** An audio level at or above this RMS (0 to 1) is speech (QUESTIONS.md Q6). */
  speechRms: number;
  /** How long the keypad waits for the first key of a PIN, then for each next one (QUESTIONS.md Q8). */
  keypadFirstKeyMs: number;
  keypadNextKeyMs: number;
  /** How long before the plan's call limit the caller is warned (IN-6; QUESTIONS.md Q7). */
  limitWarningMs: number;
  /** A transfer with no outcome after this long counts as failed (QUESTIONS.md Q9). */
  transferTimeoutMs: number;
  /** The wait before following a call again after its channel was lost (9.3). */
  refollowMs: number;
  /**
   * How long an outbound call may go unanswered, from its start, before the runner ends it as
   * `no_answer` (review item 36). The carrier rings for CARRIER_DIAL_TIMEOUT_SECONDS (30 s) and the
   * dialer may first move a leg that makes no progress to the next route (10 s each), so the runner's
   * deadline sits well past both: it is the backstop for a leg whose end nobody reported.
   */
  ringTimeoutMs: number;
  /**
   * The longest the runner waits on one engine request (follow, hang-up, transfer, instruction),
   * shorter than the lease, so a vendor that hangs can't hold the call's work queue (review item 15).
   */
  vendorTimeoutMs: number;
  /** The longest a delegated question may take to answer; it runs beside the call's work queue. */
  delegationTimeoutMs: number;
  /** The first wait before a failed finish or hang-up is tried again; it doubles up to `retryMaxMs`. */
  retryMinMs: number;
  retryMaxMs: number;
  /**
   * How long a call this copy couldn't start (a database or vendor error while reading it) waits
   * before a sweep takes it again (review item 3).
   */
  startRetryMs: number;
}

/** Tries of a finish that fails before the copy gives the call back for another sweep (review item 2). */
export const FINISH_ATTEMPTS = 5;
/**
 * Tries of a hang-up the engine refuses before the call's record is finished anyway (review item 2):
 * the engine's own limit (SessionPlan.maxDurationSeconds) ends the call there.
 */
export const HANGUP_ATTEMPTS = 6;

/** The wait before try `attempt` (1 for the first retry), doubling from `min` up to `max`. */
export function backoffMs(timings: Pick<RunnerTimings, 'retryMinMs' | 'retryMaxMs'>, attempt: number): number {
  return Math.min(timings.retryMaxMs, timings.retryMinMs * 2 ** Math.max(0, Math.min(attempt - 1, 20)));
}

export const DEFAULT_TIMINGS: Readonly<RunnerTimings> = Object.freeze({
  leaseMs: CALL_TIMING.LEASE_LAPSE_MS - 2_000,
  renewMs: 2_000,
  sweepMs: 1_000,
  tickMs: 250,
  pollMs: 1_000,
  agentQuietMs: 800,
  turnGapMs: 2_000,
  speechRms: 0.02,
  keypadFirstKeyMs: 15_000,
  keypadNextKeyMs: 5_000,
  limitWarningMs: 60_000,
  transferTimeoutMs: 60_000,
  refollowMs: 1_000,
  ringTimeoutMs: 90_000,
  vendorTimeoutMs: 5_000,
  delegationTimeoutMs: 20_000,
  retryMinMs: 1_000,
  retryMaxMs: 30_000,
  startRetryMs: 5_000,
});

// The wrap-up when nothing is left (design 14.5 "During a call": "When nothing is left, the runner
// warns and wraps up within 60 s"). BillingLimits.clock answers how many seconds a call may still run;
// this turns a reading into what the runner does next. The runner (W1-RUN) owns the warning's words
// and the hang-up; it calls `wrapUpFor` with each reading and acts on the answer (QUESTIONS.md Q10).

import { CALL_TIMING, type CallClockReading } from '@devresponse/voice-contracts';

/**
 * What the runner does after a clock reading:
 * - `continue`: time is left (or nothing limits the call). `checkAgainInMs` is when the reading will
 *   reach 0 if nothing else changes, or null when nothing limits the call; the next usage update
 *   reads the clock again anyway.
 * - `wrap_up`: nothing is left. Warn the caller now, then end the call by `hangUpBy`, at most
 *   CALL_TIMING.NO_MINUTES_WRAP_UP_MS (60 s) later. A runner already wrapping up keeps its first
 *   `hangUpBy`: pass it as `wrappingUpSince` and the answer keeps that deadline.
 */
export type WrapUp =
  | { action: 'continue'; checkAgainInMs: number | null }
  | { action: 'wrap_up'; warn: boolean; hangUpBy: Date };

export function wrapUpFor(reading: CallClockReading, now: Date, wrappingUpSince: Date | null = null): WrapUp {
  if (wrappingUpSince !== null) {
    return {
      action: 'wrap_up',
      warn: false,
      hangUpBy: new Date(wrappingUpSince.getTime() + CALL_TIMING.NO_MINUTES_WRAP_UP_MS),
    };
  }
  if (reading.secondsLeft === null) return { action: 'continue', checkAgainInMs: null };
  if (reading.secondsLeft > 0) return { action: 'continue', checkAgainInMs: reading.secondsLeft * 1_000 };
  return { action: 'wrap_up', warn: true, hangUpBy: new Date(now.getTime() + CALL_TIMING.NO_MINUTES_WRAP_UP_MS) };
}

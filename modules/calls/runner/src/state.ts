// The runner's own state for a call (`call_state.state`, jsonb): what a copy that takes the call over
// needs to carry on where the last holder stopped (9.3). Saved with every fenced write (leases.ts).
// It holds no caller data: no words, numbers or digits (12).

import { PLAN_CALL_LIMIT_SECONDS } from '@devresponse/voice-contracts';
import { z } from 'zod';

/** Event IDs kept to de-duplicate a re-attach's replay (engine-gptlive Q19: about 3 s of events). */
export const RECENT_IDS_KEPT = 512;

export const CallRunStateSchema = z.object({
  /** The plan's call limit, read once when the call was first taken (IN-6; contracts Q196). */
  initialized: z.boolean().default(false),
  limitSeconds: z.number().int().positive().default(PLAN_CALL_LIMIT_SECONDS),
  /** The next turn's `seq` (8 `call_turns`). */
  turnSeq: z.number().int().nonnegative().default(0),
  /** Greeting nudges sent (9.1, up to GREETING_MAX_NUDGES). */
  nudges: z.number().int().nonnegative().default(0),
  agentSpoke: z.boolean().default(false),
  /**
   * When the engine first reported the agent's audio (epoch ms), null until then: saved before
   * `voice.call.first_agent_audio` is recorded, so a copy that takes the call over records it no
   * second time (13.4; QUESTIONS.md Q16).
   */
  firstAgentAudioAt: z.number().nullable().default(null),
  /** Connected seconds, the engine's latest usage reading (14.5). */
  connectedSeconds: z.number().int().nonnegative().default(0),
  limitWarned: z.boolean().default(false),
  /** When the call must end because no minutes are left (14.5), epoch ms; null until then. */
  wrapUpAt: z.number().nullable().default(null),
  /** The outcome the runner chose, the first reason it ended the call (IN-8); null until one. */
  outcome: z.string().nullable().default(null),
  transfersConnected: z.number().int().nonnegative().default(0),
  /** The transfer sent to the engine and waiting for its outcome. */
  runningTransfer: z.object({ commandId: z.string(), target: z.string(), since: z.number() }).nullable().default(null),
  /** The last `call_engine_events.seq` fed to the handler, as a decimal string. */
  webhookSeq: z.string().regex(/^\d+$/).default('0'),
  /** The most recent event IDs handled, oldest first. */
  recentIds: z.array(z.string()).default([]),
});
export type CallRunState = z.infer<typeof CallRunStateSchema>;

/**
 * The state a holder left. A state that doesn't parse as a whole (written by another build, say) keeps
 * every field that parses on its own and starts the others fresh (review item 38): a fresh `turnSeq`
 * or `webhookSeq` would repeat turn numbers the call already has, or replay its webhook events. The
 * runner also raises `turnSeq` past the call's last turn when it takes the call (call.ts, `#start`).
 */
export function readState(stored: Record<string, unknown>): CallRunState {
  const parsed = CallRunStateSchema.safeParse(stored);
  if (parsed.success) return parsed.data;
  const kept: Record<string, unknown> = {};
  if (stored !== null && typeof stored === 'object') {
    for (const [key, field] of Object.entries(CallRunStateSchema.shape)) {
      if (!(key in stored)) continue;
      const one = (field as z.ZodType).safeParse((stored as Record<string, unknown>)[key]);
      if (one.success) kept[key] = one.data;
    }
  }
  return CallRunStateSchema.parse(kept);
}

/** Keeps an event ID, dropping the oldest past RECENT_IDS_KEPT. */
export function rememberId(state: CallRunState, id: string): void {
  state.recentIds.push(id);
  if (state.recentIds.length > RECENT_IDS_KEPT) state.recentIds.splice(0, state.recentIds.length - RECENT_IDS_KEPT);
}

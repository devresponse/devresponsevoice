// What the runner tells the model mid-call (10.2 `session.instructions.append`: greeting nudge,
// limit warning, wrap-up, PIN outcome) and how it names outcomes. Instructions carry no caller data:
// never their number, words or digits (12). English, as the instructions are; the model answers in
// the caller's language (IN-1). QUESTIONS.md Q10.

import {
  inboundGreetingText,
  inboundNotice,
  type LanguageTag,
  type VerifyCallerOutput,
} from '@devresponse/voice-contracts';

/** The greeting nudge: the same words call setup gave the engine (9.1 "Greeting"; contracts Q262). */
export function greetingNudge(orgName: string, agentGreeting: string | null, language: LanguageTag): string {
  const words = `${inboundNotice(orgName, language)} ${inboundGreetingText(agentGreeting, language)}`;
  return `Start the conversation now: say exactly "${words}"`;
}

export const LIMIT_WARNING =
  'This call reaches its time limit in one minute and will then end. Tell the caller now, offer to take a message if they need more help, and say goodbye.';

export const NO_MINUTES_WRAP_UP =
  'This call must end within one minute. Tell the caller, offer to take a message if they need more help, and say goodbye.';

export function transferFailed(target: string): string {
  return `The transfer to ${target} did not connect. Tell the caller, and offer to take a message instead.`;
}

export function pinOutcome(result: VerifyCallerOutput): string {
  if (result.status === 'verified') return 'The caller typed their PIN on the keypad and it was verified.';
  return `The PIN the caller typed on the keypad was not verified. Checks left on this call: ${result.attempts_left}.`;
}

/** The reason a transfer failed, from the engine's SIP code (contracts QUESTIONS.md Q12: busy and no answer). */
export function transferFailureReason(sipCode: number | null): string | null {
  if (sipCode === null) return null;
  if ([486, 600, 603].includes(sipCode)) return 'busy';
  if ([408, 480, 487].includes(sipCode)) return 'no_answer';
  return 'failed';
}

/**
 * The outcomes this package records (8 `calls.outcome`; IN-8; QUESTIONS.md Q11): `completed` (a
 * goodbye, either side hanging up), `transferred`, `silence`, `call_limit`, `no_minutes`, and for an
 * outbound call that never connected `busy`, `no_answer` or `failed`; `engine_failed` for a call no
 * copy can follow because its engine credential is gone (review item 12).
 */
export type RunnerOutcome =
  | 'engine_failed'
  | 'completed'
  | 'transferred'
  | 'silence'
  | 'call_limit'
  | 'no_minutes'
  | 'busy'
  | 'no_answer'
  | 'failed';

// What call setup gives the engine (9.1 step 4, 3b; 9.2 step 3): the session plan, its instructions,
// the tools the call may use and the call token's claims. Pure functions: the handlers read the rows
// and the other domains' answers, and pass them here.

import {
  type AgentId,
  type CallId,
  type CallTask,
  type CallTokenClaims,
  callTokenExpiresAt,
  type GreetingPlan,
  type LanguageTag,
  type OrgId,
  type SessionPlan,
  TOOL_NAMES,
  TOOLS,
  type ToolName,
  VENDOR_STORES_CONVERSATION_DEFAULT,
  type Weekday,
} from '@devresponse/voice-contracts';
import type { HoursNow } from './hours.ts';
import { localDateOf, wallMsOf } from './hours.ts';

const WEEKDAY_NAMES: Readonly<Record<Weekday, string>> = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday',
};
const WEEKDAY_BY_INDEX: readonly Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/**
 * The tools an inbound call may use (10.3; 6.3): every tool offered inbound, except transferCall when
 * the agent has nowhere to transfer to (IN-4), since the agent could only fail with it (QUESTIONS.md Q6).
 */
export function inboundTools(hasTransferTargets: boolean): ToolName[] {
  return TOOL_NAMES.filter((name) => {
    if (TOOLS[name].inbound === 'no') return false;
    return name !== 'transferCall' || hasTransferTargets;
  });
}

/**
 * The tools an Out-B bridge's call may use (10.3 OutboundAvailability): `reschedule_tasks` only for a
 * task whose purpose is `reschedule`, `if_allowed` only when the task allows transfers, and
 * transferCall also needs a transfer target (QUESTIONS.md Q6).
 */
export function outboundTools(
  task: Pick<CallTask, 'purpose' | 'allowTransfer'>,
  hasTransferTargets: boolean,
): ToolName[] {
  return TOOL_NAMES.filter((name) => {
    switch (TOOLS[name].outbound) {
      case 'no':
        return false;
      case 'reschedule_tasks':
        return task.purpose === 'reschedule';
      case 'if_allowed':
        return task.allowTransfer && hasTransferTargets;
      default:
        return true;
    }
  });
}

/** The call token's claims (6.3): `exp` at the call's limit plus 5 minutes (`callTokenExpiresAt`). */
export function callTokenClaims(input: {
  orgId: OrgId;
  agentId: AgentId;
  callId: CallId;
  /** When the call started (`calls.started_at`): the expiry counts from it (6.3). */
  startedAt: Date;
  /** Now. */
  issuedAt: Date;
  callLimitSeconds: number;
  tools: ToolName[];
  task: string | null;
}): CallTokenClaims {
  const iat = Math.floor(input.issuedAt.getTime() / 1000);
  const exp = Math.floor(callTokenExpiresAt(input.startedAt, input.callLimitSeconds).getTime() / 1000);
  const base = { iat, exp, org: input.orgId, agent: input.agentId, call: input.callId, tools: input.tools };
  return input.task === null ? { ...base, direction: 'inbound' } : { ...base, direction: 'outbound', task: input.task };
}

/** The local weekday, date and time at an instant in the zone. */
function localParts(at: Date, timeZone: string): { weekday: string; date: string; time: string } {
  const wall = new Date(wallMsOf(at.getTime(), timeZone));
  return {
    weekday: WEEKDAY_NAMES[WEEKDAY_BY_INDEX[wall.getUTCDay()] ?? 'sun'],
    date: localDateOf(at.getTime(), timeZone),
    time: wall.toISOString().slice(11, 16),
  };
}

/** The organization's date with its weekday, the time and the time zone (10.2; contracts Q22). */
export function localNowLine(at: Date, timeZone: string): string {
  const { weekday, date, time } = localParts(at, timeZone);
  return `Today is ${weekday} ${date}. The time now is ${time} in the ${timeZone} time zone. Every date and time you say or pass to a tool is in this time zone.`;
}

function hoursLine(hours: HoursNow, timeZone: string): string {
  if (hours.open) return 'The organization is open now.';
  const offer = 'Say so, answer what you can from its facts, and offer to take a message.';
  if (hours.nextOpening === null) return `The organization is closed now. ${offer}`;
  const { weekday, date, time } = localParts(hours.nextOpening, timeZone);
  return `The organization is closed now and next opens on ${weekday} ${date} at ${time}. ${offer}`;
}

/** The platform's rules for every inbound agent, before the organization's own (10.2). */
const INBOUND_RULES = [
  'You are the AI phone agent of the organization named below, on an incoming call.',
  'Start by saying the notice you were given, word for word, then the greeting. Never leave the notice out or change it.',
  "Answer from the organization's facts and knowledge through your tools. When you don't know, say so and offer to take a message; never invent an answer.",
  "Answer in the caller's language.",
  'Never read out a phone number, a code or a personal detail the caller did not give you on this call.',
];

/** The platform's rules for an Out-B bridge's agent (9.2; L-4; OUT-6). */
const OUTBOUND_RULES = [
  'You are the AI phone agent of the organization named below, on a call the organization placed.',
  'Start with the opening you were given, word for word. It already says you are an AI and that the call is recorded.',
  'Confirm you are speaking with the person the call is for, with verifyCaller, before you say anything about why you are calling.',
  'If they ask not to be called again, record it with recordPreference at once.',
  "Answer in the callee's language.",
];

export interface InboundInstructionsInput {
  orgName: string;
  timeZone: string;
  now: Date;
  hours: HoursNow;
  extraInstructions: string | null;
  /** The caller's open tasks and recent outbound calls, newest first (OUT-5); empty for a withheld number. */
  openTasks: ReadonlyArray<Pick<CallTask, 'purpose' | 'status'>>;
}

/**
 * An inbound call's instructions (10.2; 9.1 "Call-backs"; Q22): the platform's rules, the organization's
 * own, its date, time and hours, and one line about the caller's open tasks. Never the caller's words
 * from an earlier call.
 */
export function inboundInstructions(input: InboundInstructionsInput): string {
  const lines = [
    ...INBOUND_RULES,
    `The organization is ${input.orgName.trim()}.`,
    localNowLine(input.now, input.timeZone),
    hoursLine(input.hours, input.timeZone),
  ];
  if (input.openTasks.length > 0) {
    const purposes = [...new Set(input.openTasks.map((task) => task.purpose))].join(', ');
    lines.push(
      `The organization has ${input.openTasks.length} open outbound call task(s) for this caller's number (${purposes}): they may be calling back about it.`,
    );
  }
  const own = input.extraInstructions?.trim() ?? '';
  if (own !== '') lines.push("The organization's own instructions follow.", own);
  return lines.join('\n');
}

/** An Out-B bridge's instructions (9.2 step 3; 10.2): the rules, the task's purpose and goal, the date and time. */
export function outboundInstructions(input: {
  orgName: string;
  timeZone: string;
  now: Date;
  task: Pick<CallTask, 'purpose' | 'goal'>;
  extraInstructions: string | null;
}): string {
  const lines = [
    ...OUTBOUND_RULES,
    `The organization is ${input.orgName.trim()}.`,
    `The call's purpose is ${input.task.purpose}. Its goal: ${input.task.goal.trim()}`,
    localNowLine(input.now, input.timeZone),
  ];
  const own = input.extraInstructions?.trim() ?? '';
  if (own !== '') lines.push("The organization's own instructions follow.", own);
  return lines.join('\n');
}

/**
 * The fixed outbound opening (9.2 "Opening"): "Hello, this is the automated assistant for
 * {organization}. This call is recorded. Am I speaking with {first name}?". Without a first name the
 * question is left out (QUESTIONS.md Q8). The French wording is a draft, like the inbound notice's.
 */
export function outboundOpening(orgName: string, contactName: string | null, language: LanguageTag): string {
  const name = orgName.trim();
  if (name === '') throw new TypeError('the outbound opening names the organization (9.2)');
  const first = contactName?.trim().split(/\s+/)[0] ?? '';
  if (/^fr(?:-|$)/i.test(language)) {
    const opening = `Bonjour, ici l'assistant automatisé de ${name}. Cet appel est enregistré.`;
    return first === '' ? opening : `${opening} Est-ce que je parle à ${first}?`;
  }
  const opening = `Hello, this is the automated assistant for ${name}. This call is recorded.`;
  return first === '' ? opening : `${opening} Am I speaking with ${first}?`;
}

/** Everything a plan is built from. */
export interface PlanInput {
  orgId: OrgId;
  agentId: AgentId;
  callId: CallId;
  direction: 'inbound' | 'outbound';
  instructions: string;
  greeting: GreetingPlan;
  voice: string;
  language: LanguageTag;
  edgeUrl: string;
  callToken: string;
  tools: ToolName[];
  callLimitSeconds: number;
}

/**
 * The session plan (SessionPlan): Responses delegation (20.1 row 10), the vendor keeps no copy of the
 * conversation (contracts Q198), and the plan's call limit (contracts Q196).
 */
export function sessionPlan(input: PlanInput): SessionPlan {
  return {
    orgId: input.orgId,
    agentId: input.agentId,
    callId: input.callId,
    direction: input.direction,
    instructions: input.instructions,
    greeting: input.greeting,
    voice: input.voice,
    language: input.language,
    tools: { edgeUrl: input.edgeUrl, callToken: input.callToken, allowedTools: input.tools },
    delegation: 'responses',
    vendorStoresConversation: VENDOR_STORES_CONVERSATION_DEFAULT,
    maxDurationSeconds: input.callLimitSeconds,
  };
}

// The one way a tool call reaches the domain services (10.3; 4.3: "The 14 tools are the same functions
// either way"). W1-TOOLS builds it. The tool server's `/mcp` and `/tools/{name}` routes call it after
// the shared handler checked the call token and that the token allows the tool (6.3), and with client
// delegation the runner (W1-RUN) calls it directly. QUESTIONS.md Q25.
//
// For one call it:
// 1. refuses a tool its direction doesn't offer (`no`), and a name that is no tool (only TOOLS' own
//    keys are tools): `not_allowed` with TOOL_GATE_MESSAGES.notOffered;
// 2. parses the input, as given, with the tool's schema: `invalid_input`, exactly as invalidToolInput
//    words it. Input that isn't a JSON object, `undefined` included, is `invalid_input` too (a tool's
//    input is always an object, 10.2): nothing here turns it into `{}`. Nothing is read and no
//    transaction opens before steps 1 and 2 pass;
// 3. opens one transaction as the organization (10.3) and reads what the gates need: the call's
//    verification state (CallerVerification.state) and, outbound, its task (TaskService.get). A read
//    that throws is answered `unavailable` and logged, whatever it threw, a DomainError included: both
//    reads refuse nothing, so a refusal from one is a bug, and its words aren't about this tool. It is
//    never a task that "can't be read": that is a null task;
// 4. applies the gates (`toolGate`);
// 5. calls the service method that serves the tool (`toolHandlers`) with the parsed input: the
//    schema's output, its text trimmed, never the raw input;
// 6. parses the output with the tool's output schema, then commits.
// It commits exactly when the answer is the output: any failure after step 3, a gate's refusal
// included, rolls the transaction back, and a commit that fails is answered `unavailable`, whatever it
// threw, never with the output. The answer is a ToolCallResult. `toToolError` maps what the service
// method throws (step 5) to the ToolError the model sees, so a DomainError keeps its code and message
// only when the service threw it; anything else thrown is `unavailable` with TOOL_UNAVAILABLE_MESSAGE.
// Every failure the model gets as `unavailable` with TOOL_UNAVAILABLE_MESSAGE, and so none of its
// detail, is logged with that detail (Q25): a service's error that is not a DomainError, a
// transaction that can't open, a read or a commit that throws, an output that fails its schema. The
// answers the model can act on (a tool not offered or a name that is no tool, input that fails its
// schema, a gate's refusal, a DomainError the service threw) carry their own words, and logging them
// is the implementation's choice.

import type { z } from 'zod';
import type { CallContext, OrgTransaction } from '../common.ts';
import {
  TOOLS,
  type ToolError,
  type ToolErrorCode,
  type ToolInput,
  type ToolName,
  type ToolOutput,
  verifyMethodAllowed,
} from '../tools.ts';
import type { AppointmentService, CallerVerification, CallVerificationState } from './appointments.ts';
import type { CallCommands } from './calls.ts';
import type { ConsentService } from './consent.ts';
import { isDomainError } from './errors.ts';
import type { KnowledgeService } from './knowledge.ts';
import type { MessageService } from './messages.ts';
import type { CallTask, TaskService } from './tasks.ts';

/** What one tool call answers: the tool's output, or the error the model reads (10.3). */
export type ToolCallResult<N extends ToolName> = { ok: true; output: ToolOutput<N> } | { ok: false; error: ToolError };

/** The domain services tools are served by. */
export interface ToolServices {
  knowledge: KnowledgeService;
  messages: MessageService;
  appointments: AppointmentService;
  verification: CallerVerification;
  consent: ConsentService;
  calls: CallCommands;
  tasks: TaskService;
}

/** One tool's service method, in the organization's transaction (10.3). */
export type ToolHandler<N extends ToolName> = (
  tx: OrgTransaction,
  ctx: CallContext,
  input: ToolInput<N>,
) => Promise<ToolOutput<N>>;

export type ToolHandlers = { [N in ToolName]: ToolHandler<N> };

/** Which service method serves each tool. The compiler checks each one takes the tool's input and returns its output. */
export function toolHandlers(services: ToolServices): ToolHandlers {
  const { knowledge, messages, appointments, verification, consent, calls, tasks } = services;
  return {
    getOrgHours: (tx, ctx, input) => knowledge.getOrgHours(tx, ctx, input),
    getServices: (tx, ctx, input) => knowledge.getServices(tx, ctx, input),
    searchKnowledge: (tx, ctx, input) => knowledge.searchKnowledge(tx, ctx, input),
    takeMessage: (tx, ctx, input) => messages.takeMessage(tx, ctx, input),
    findOpenings: (tx, ctx, input) => appointments.findOpenings(tx, ctx, input),
    bookAppointment: (tx, ctx, input) => appointments.bookAppointment(tx, ctx, input),
    findMyAppointment: (tx, ctx, input) => appointments.findMyAppointment(tx, ctx, input),
    verifyCaller: (tx, ctx, input) => verification.verify(tx, ctx, input),
    changeAppointment: (tx, ctx, input) => appointments.changeAppointment(tx, ctx, input),
    recordPreference: (tx, ctx, input) => consent.recordFromCall(tx, ctx, input),
    noteUnansweredQuestion: (tx, ctx, input) => knowledge.noteUnansweredQuestion(tx, ctx, input),
    transferCall: (tx, ctx, input) => calls.transferCall(tx, ctx, input),
    endCall: (tx, ctx, input) => calls.endCall(tx, ctx, input),
    setTaskOutcome: (tx, ctx, input) => tasks.setOutcome(tx, ctx, input),
  };
}

/** What the gates read in the tool's transaction. */
export interface ToolGateFacts {
  /** CallerVerification.state of the call. */
  verification: Pick<CallVerificationState, 'verified' | 'subjectConfirmed'>;
  /** Outbound: the call's task (TaskService.get(ctx.taskId)); null inbound, or when it can't be read. */
  task: Pick<CallTask, 'purpose' | 'allowTransfer'> | null;
}

/**
 * The texts the gates answer with, the same from every dispatcher. Written for the model.
 * `identityNotConfirmed` never forbids the opening's required notices (L-4; 9.2 "Opening"): that the
 * caller is an AI agent, that the call is recorded, the organization's name and callback number, and,
 * where the opening gave one, its email or mailing address, which a call to a Canadian number repeats
 * after 60 seconds. It withholds the reason for the call and everything about the person called.
 */
export const TOOL_GATE_MESSAGES = {
  notOffered: "This tool isn't available on this call.",
  rescheduleOnly: 'On this call, openings are offered only to reschedule the appointment the call is about.',
  transferNotAllowed: "Transfers aren't allowed on this call. Offer to take a message instead.",
  ownerNotVerified: "Verify the appointment's owner with verifyCaller (pin or text_code) first.",
  identityNotConfirmed:
    "Confirm who you are speaking to with verifyCaller (confirm_subject) first. Until then, say nothing about why you are calling or about the person you are calling. You may still say, and repeat when asked, what the opening says: that you are an AI agent, that the call is recorded, the organization's name and callback number, and its email or mailing address if the opening gave one.",
  methodNotForDirection:
    "That verification method isn't used on this call. Inbound: pin or text_code. Outbound: confirm_subject.",
  pinWithoutKeypad: "The keypad can't be read on this call. Use text_code instead.",
} as const;

/** The fixed text a failure nobody can act on answers with: none of its detail reaches the model. */
export const TOOL_UNAVAILABLE_MESSAGE = "It can't be done right now. Offer to take a message instead.";

function toolError(code: ToolErrorCode, message: string): ToolError {
  return { error: { code, message } };
}

/**
 * The catalog's gates for one call with a parsed input (10.3 availability; TOOLS), in this order:
 * 1. a tool its direction doesn't offer (`no`): `not_allowed`;
 * 2. outbound `reschedule_tasks` on a task whose purpose isn't `reschedule`, and `if_allowed` on a task
 *    that doesn't allow transfers (or a task that can't be read): `not_allowed`;
 * 3. inbound `after_verification` until verifyCaller succeeded with `pin` or `text_code` on the call:
 *    `not_verified`;
 * 4. outbound `outboundNeedsIdentity` until verifyCaller(confirm_subject) succeeded: `not_verified`;
 * 5. verifyCaller with a method the call can't use (`verifyMethodAllowed`): `not_allowed`.
 * `subject_only` is the service's to check (AppointmentService answers `not_found`), and so is
 * whether the verified contact owns what is changed (IN-5). Returns null when the service may be called.
 */
export function toolGate<N extends ToolName>(
  ctx: CallContext,
  name: N,
  input: ToolInput<N>,
  facts: ToolGateFacts,
): ToolError | null {
  const definition = TOOLS[name];
  if (ctx.direction === 'inbound') {
    if (definition.inbound === 'no') return toolError('not_allowed', TOOL_GATE_MESSAGES.notOffered);
    if (
      definition.inbound === 'after_verification' &&
      !facts.verification.verified.some((entry) => entry.method === 'pin' || entry.method === 'text_code')
    ) {
      return toolError('not_verified', TOOL_GATE_MESSAGES.ownerNotVerified);
    }
  } else {
    const availability = definition.outbound;
    if (availability === 'no') return toolError('not_allowed', TOOL_GATE_MESSAGES.notOffered);
    if (availability === 'reschedule_tasks' && facts.task?.purpose !== 'reschedule') {
      return toolError('not_allowed', TOOL_GATE_MESSAGES.rescheduleOnly);
    }
    if (availability === 'if_allowed' && facts.task?.allowTransfer !== true) {
      return toolError('not_allowed', TOOL_GATE_MESSAGES.transferNotAllowed);
    }
    if (definition.outboundNeedsIdentity && !facts.verification.subjectConfirmed) {
      return toolError('not_verified', TOOL_GATE_MESSAGES.identityNotConfirmed);
    }
  }
  if (name === 'verifyCaller') {
    const { method } = input as ToolInput<'verifyCaller'>;
    if (!verifyMethodAllowed(ctx, method)) {
      const pinWithoutKeypad = method === 'pin' && ctx.direction === 'inbound';
      return toolError(
        'not_allowed',
        pinWithoutKeypad ? TOOL_GATE_MESSAGES.pinWithoutKeypad : TOOL_GATE_MESSAGES.methodNotForDirection,
      );
    }
  }
  return null;
}

/** The answer to input that fails the tool's schema: `invalid_input`, with the schema's issues. */
export function invalidToolInput(error: z.ZodError): ToolError {
  const issues = error.issues.map((issue) => {
    const path = issue.path.map(String).join('.');
    return path === '' ? issue.message : `${path}: ${issue.message}`;
  });
  return toolError('invalid_input', issues.join('; ') || 'The input is not valid.');
}

/**
 * The ToolError for what the tool's service method threw (header step 5; Q25): a DomainError keeps
 * its code and message; anything else (a VendorError, a database error, a bug) is `unavailable` with
 * TOOL_UNAVAILABLE_MESSAGE. The dispatcher calls it for the service method's failures only: what a
 * read of the facts or the commit throws is `unavailable` whatever it is, a DomainError included
 * (header steps 3 and 6), and so is an output that fails its schema. The dispatcher rolls the
 * transaction back first, and logs the detail of every failure it answers `unavailable` with
 * TOOL_UNAVAILABLE_MESSAGE.
 */
export function toToolError(error: unknown): ToolError {
  if (isDomainError(error)) return toolError(error.code, error.message);
  return toolError('unavailable', TOOL_UNAVAILABLE_MESSAGE);
}

/** Built by W1-TOOLS from ToolServices; called by the tool server's routes and by the runner. */
export interface ToolDispatcher {
  /**
   * Runs one tool call for the call `ctx` names, as the header describes. `input` is the arguments
   * the model sent; a caller whose client sent none (MCP's `arguments` is optional) passes `{}`.
   * Never rejects: every failure is an answer with `ok: false`, and every answer the model gets is
   * either the output, valid against the tool's output schema, or a ToolError. Tools that act after
   * the model finishes speaking (transferCall, endCall) only queue their command here (CallCommands).
   */
  call<N extends ToolName>(ctx: CallContext, name: N, input: unknown): Promise<ToolCallResult<N>>;
}

// The ToolDispatcher contract (W1-TOOLS; 10.3; 4.3 "The 14 tools are the same functions either way";
// README rules 5 and 6; QUESTIONS.md Q21, Q23, Q25). W1-TOOLS's dispatcher passes it, and so does
// FakeToolDispatcher. The suite builds the domain services itself, as recording stubs, and
// `create(services)` builds the dispatcher under test over them:
// - each service method that serves a tool (toolHandlers) records its calls (tx, ctx, input) and
//   answers a valid output, or what the test sets: another output, or an error it throws;
// - CallerVerification.state and TaskService.get answer the facts the test sets for that call and
//   that task, and otherwise nothing verified and no task;
// - every other service method records its call and fails: no tool is served by it.
// Every answer is checked: `call` never rejects, an output parses with the tool's output schema, and
// an error with ToolErrorSchema. The driver reports what a dispatcher over a database may not expose:
// its transactions and its log (ToolDispatcherFeature).

import { describe, expect } from '@devresponse/voice-testing';
import type { CallContext, CallId, CallTaskId, Direction, OrgId, OrgTransaction } from '../common.ts';
import { FIND_OPENINGS_MAX_SLOTS } from '../constants.ts';
import type { CallVerificationState } from '../domains/appointments.ts';
import { DomainError, type DomainErrorCode } from '../domains/errors.ts';
import type { CallTask } from '../domains/tasks.ts';
import {
  invalidToolInput,
  TOOL_GATE_MESSAGES,
  TOOL_UNAVAILABLE_MESSAGE,
  type ToolCallResult,
  type ToolDispatcher,
  type ToolHandler,
  type ToolServices,
} from '../domains/tool-dispatcher.ts';
import {
  type OutboundPurpose,
  OutboundPurposeSchema,
  TOOL_NAMES,
  TOOLS,
  type ToolDefinition,
  type ToolErrorCode,
  ToolErrorCodeSchema,
  ToolErrorSchema,
  type ToolName,
  type ToolOutput,
  type VerifyCallerMethod,
} from '../tools.ts';
import { VendorError } from '../vendors/errors.ts';
import { driverMethod, type SkipOption, type SuiteInstance, testOrSkip } from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The suite's optional features (README "Optional features"; SkipOption). Each needs driver methods
 * a dispatcher's harness may not give; one that can't lists the feature in `skip`.
 * - `transactions`: `transactions` and `failNextCommit`, to show that each call runs in one
 *   transaction, which commits exactly when the answer is ok, and that a commit that fails is never
 *   answered ok (10.3 "one transaction per tool as the organization").
 * - `log`: `logged`, to show that a failure is logged with its detail, which the model never gets (Q25).
 * A test that needs both (a failed commit is logged) is skipped when either is listed.
 */
export type ToolDispatcherFeature = 'transactions' | 'log';

/** A transaction the dispatcher opened, as its harness saw it (feature `transactions`). */
export interface ToolDispatcherTransaction {
  /** The organization it ran as. */
  orgId: OrgId;
  /** The handle the dispatcher passed on to the services. */
  tx: OrgTransaction;
  /** `open` until its work settled; then `committed`, or `rolled_back` when the work threw or the commit failed. */
  outcome: 'open' | 'committed' | 'rolled_back';
}

/**
 * What toolDispatcherContract needs beyond ToolDispatcher, bound to the dispatcher under test. The
 * suite makes the services, so the driver only reports; every method belongs to a feature. Commands
 * may return a promise, which the suite awaits.
 */
export interface ToolDispatcherDriver {
  /** Feature `transactions`: every transaction the dispatcher opened since it was made, oldest first. */
  transactions?(): Awaitable<readonly ToolDispatcherTransaction[]>;
  /**
   * Feature `transactions`: the next commit fails with `error`, as a lost connection or a
   * serialization failure would; the transaction rolls back.
   */
  failNextCommit?(error: Error): unknown;
  /**
   * Feature `log`: what the dispatcher logged since it was made, oldest first: each failure as the
   * value it caught, or as an Error whose `cause` chain holds that value.
   */
  logged?(): Awaitable<readonly unknown[]>;
}

/** How toolDispatcherContract reaches the dispatcher under test, and the features it can't support. */
export interface ToolDispatcherContractOptions extends SkipOption<ToolDispatcherFeature> {
  /**
   * A fresh dispatcher over `services`, the suite's recording stubs, and its driver, for each test;
   * `dispose` runs after the test.
   */
  create(services: ToolServices): Awaitable<SuiteInstance<ToolDispatcher, ToolDispatcherDriver>>;
}

// Fixtures -------------------------------------------------------------------------------------------

const ORG_A = 'org_dispatch_contract_a';
const ORG_B = 'org_dispatch_contract_b';
const AGENT = 'agt_dispatch_contract';
const CONTACT = 'con_dispatch_contract';
const TASK = 'task_dispatch_contract';

/** Monday 7 December 2026, 10:00 in Toronto. */
const AT = new Date('2026-12-07T15:00:00Z');

// Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md).
const CALLER = '+15145550161';
const CALLEE = '+15145550162';

/** What a failure nobody can act on carries, which must never reach the model (Q25). */
const DETAIL = 'relation "call_commands" is locked by backend 4242 (internal detail)';

const DIRECTIONS: readonly Direction[] = ['inbound', 'outbound'];

function inboundCall(overrides: { orgId?: OrgId; callId?: CallId; keypad?: boolean } = {}): CallContext {
  return {
    orgId: overrides.orgId ?? ORG_A,
    agentId: AGENT,
    callId: overrides.callId ?? 'call_dispatch_in',
    direction: 'inbound',
    taskId: null,
    phone: CALLER,
    keypad: overrides.keypad ?? true,
  };
}

function outboundCall(overrides: { orgId?: OrgId; callId?: CallId; taskId?: CallTaskId } = {}): CallContext {
  return {
    orgId: overrides.orgId ?? ORG_A,
    agentId: AGENT,
    callId: overrides.callId ?? 'call_dispatch_out',
    direction: 'outbound',
    taskId: overrides.taskId ?? TASK,
    phone: CALLEE,
  };
}

function callOf(direction: Direction): CallContext {
  return direction === 'inbound' ? inboundCall() : outboundCall();
}

function stubTask(id: CallTaskId, purpose: OutboundPurpose, allowTransfer: boolean): CallTask {
  const aboutAppointment = purpose === 'reminder' || purpose === 'confirmation' || purpose === 'reschedule';
  return {
    id,
    contactId: CONTACT,
    phone: CALLEE,
    purpose,
    goal: 'Help the customer with the appointment the call is about.',
    subject: aboutAppointment ? { kind: 'appointment', id: 'apt_dispatch_1' } : null,
    campaignId: null,
    notBefore: AT,
    notAfter: null,
    allowTransfer,
    status: 'in_progress',
    attempts: 0,
    routeFailures: 0,
    nextAttemptAt: null,
    lastAttemptAt: null,
    lastAttemptOutcome: null,
    lastCallId: null,
    lastReason: null,
    agentOutcome: null,
    note: null,
    outcome: null,
    createdAt: AT,
  };
}

/** Whether the tool is offered in the direction (10.3's table; TOOLS). */
function offered(name: ToolName, direction: Direction): boolean {
  return TOOLS[name][direction] !== 'no';
}

/** Every tool its direction offers, with the direction. */
const OFFERED: ReadonlyArray<readonly [ToolName, Direction]> = DIRECTIONS.flatMap((direction) =>
  TOOL_NAMES.filter((name) => offered(name, direction)).map((name) => [name, direction] as const),
);

/**
 * A valid input for each tool, as the model might send it: its text has spaces around it, which the
 * schema trims, so a service that gets the raw input instead of the parsed one is seen. verifyCaller's
 * is inbound's; outbound uses OUTBOUND_VERIFY.
 */
const RAW_INPUTS: { readonly [N in ToolName]: Readonly<Record<string, unknown>> } = {
  getOrgHours: {},
  getServices: {},
  searchKnowledge: { query: '  Are you open on Saturdays?  ' },
  takeMessage: {
    name: ' Jane Doe ',
    body: ' Please call me back about my order. ',
    urgent: true,
    wants_callback: true,
  },
  findOpenings: { service: ' Haircut ', date_from: '2026-12-08', staff: ' Alex ' },
  bookAppointment: { service: ' Haircut ', slot: 'slot_dispatch_1', name: ' Jane Doe ', mode: 'book' },
  findMyAppointment: { name: ' Jane Doe ', date: '2026-12-08' },
  verifyCaller: { method: 'text_code', appointment_id: 'apt_dispatch_1' },
  changeAppointment: { appointment_id: 'apt_dispatch_1', action: 'reschedule', slot: 'slot_dispatch_2', mode: 'book' },
  recordPreference: {
    channel: 'voice',
    purpose: 'any',
    status: 'withdrawn',
    wording: ' Agent: "May we call you again?" Person: "Stop calling me." ',
  },
  noteUnansweredQuestion: { question: ' Do you take walk-ins? ' },
  transferCall: { target: ' Front desk ' },
  endCall: { reason: ' caller said goodbye ' },
  setTaskOutcome: { outcome: 'completed', note: ' Moved to Tuesday at 9:00. ' },
};

const OUTBOUND_VERIFY = { method: 'confirm_subject', value: ' Yes, this is Jane Doe. ' } as const;

/** A valid input for the tool in the direction. */
function rawInput(name: ToolName, direction: Direction): Record<string, unknown> {
  return name === 'verifyCaller' && direction === 'outbound' ? { ...OUTBOUND_VERIFY } : { ...RAW_INPUTS[name] };
}

/** A valid verifyCaller input for the method: a PIN goes through the keypad, confirm_subject carries the words. */
function verifyInput(method: VerifyCallerMethod): Record<string, unknown> {
  if (method === 'pin') return { method };
  if (method === 'text_code') return { method, appointment_id: 'apt_dispatch_1' };
  return { method, value: 'Yes, this is Jane Doe.' };
}

/** The input as the tool's schema parses it: what its service method gets. */
function parsedInput(name: ToolName, input: unknown): unknown {
  const definition: ToolDefinition = TOOLS[name];
  return definition.input.parse(input);
}

/** An input each tool's schema refuses, and the field its issue names. */
const INVALID_INPUTS: { readonly [N in ToolName]: { readonly input: unknown; readonly field: string } } = {
  getOrgHours: { input: { day: 'mon' }, field: 'day' },
  getServices: { input: { category: 'hair' }, field: 'category' },
  searchKnowledge: { input: { query: '   ' }, field: 'query' },
  takeMessage: { input: { name: 'Jane Doe', urgent: true }, field: 'body' },
  findOpenings: { input: { service: 'Haircut', date_from: '2026-12-08', date_to: '2026-12-01' }, field: 'date_to' },
  bookAppointment: {
    input: { service: 'Haircut', slot: 'slot_dispatch_1', name: 'Jane Doe', mode: 'maybe' },
    field: 'mode',
  },
  findMyAppointment: { input: { name: 'Jane Doe' }, field: 'date' },
  verifyCaller: { input: { method: 'voiceprint' }, field: 'method' },
  changeAppointment: { input: { appointment_id: 'apt_dispatch_1', action: 'reschedule', mode: 'book' }, field: 'slot' },
  recordPreference: {
    input: { channel: 'voice', purpose: 'any', status: 'granted', wording: 'Agent: "May we call?" Person: "Yes."' },
    field: 'purpose',
  },
  noteUnansweredQuestion: { input: { question: 'x'.repeat(501) }, field: 'question' },
  transferCall: { input: { target: 42 }, field: 'target' },
  endCall: { input: {}, field: 'reason' },
  setTaskOutcome: { input: { outcome: 'no_answer' }, field: 'outcome' },
};

const SLOT = {
  id: 'slot_dispatch_2',
  date: '2026-12-08',
  weekday: 'tue',
  start_time: '09:00',
  end_time: '09:30',
  staff_name: 'Alex',
} as const;

const SERVICE = {
  id: 'svc_dispatch_1',
  name: 'Haircut',
  description: null,
  duration_minutes: 30,
  price: { amount_minor: 4000, currency: 'CAD' },
  price_note: null,
  booking: 'book',
} as const;

const APPOINTMENT = {
  id: 'apt_dispatch_1',
  service: null,
  date: '2026-12-08',
  weekday: 'tue',
  time: null,
  name_masked: 'J. D.',
  status: 'booked',
} as const;

/** What each tool's stub answers unless a test sets otherwise: valid against the tool's output schema. */
const OUTPUTS: { readonly [N in ToolName]: ToolOutput<N> } = {
  getOrgHours: {
    time_zone: 'America/Toronto',
    today: '2026-12-07',
    today_weekday: 'mon',
    now: '10:00',
    open_now: true,
    weekly: [{ day: 'mon', opens: '09:00', closes: '17:00' }],
    closures: [],
  },
  getServices: { services: [{ ...SERVICE, price: { ...SERVICE.price } }] },
  searchKnowledge: {
    passages: [{ text: 'We are open on Saturdays from 9:00 to 13:00.', kind: 'faq', document_id: null }],
  },
  takeMessage: { message_id: 'msg_dispatch_1', callback: 'automatic', callback_task_id: 'task_dispatch_callback' },
  findOpenings: { slots: [{ ...SLOT }] },
  bookAppointment: { appointment_id: 'apt_dispatch_1', status: 'booked' },
  findMyAppointment: { appointments: [{ ...APPOINTMENT }] },
  verifyCaller: { status: 'code_sent', attempts_left: 2 },
  changeAppointment: { result: 'rescheduled', reason: null },
  recordPreference: { consent_id: 'con_dispatch_1' },
  noteUnansweredQuestion: { ok: true },
  transferCall: { status: 'queued' },
  endCall: { status: 'queued' },
  setTaskOutcome: { ok: true },
};

/** An output each tool's schema refuses: a refinement, a bound, a missing field or an extra key. */
const INVALID_OUTPUTS: { readonly [N in ToolName]: unknown } = {
  getOrgHours: { ...OUTPUTS.getOrgHours, today_weekday: 'tue' },
  getServices: { services: [{ ...SERVICE, price: { amount_minor: 40.5, currency: 'CAD' } }] },
  searchKnowledge: { passages: [{ text: 'From our price list.', kind: 'document', document_id: null }] },
  takeMessage: { message_id: 'msg_dispatch_1', callback: 'automatic', callback_task_id: null },
  findOpenings: {
    slots: Array.from({ length: FIND_OPENINGS_MAX_SLOTS + 1 }, (_, i) => ({ ...SLOT, id: `slot_dispatch_${i}` })),
  },
  bookAppointment: { appointment_id: 'apt_dispatch_1', status: 'confirmed' },
  findMyAppointment: { appointments: [{ ...APPOINTMENT, service: 'Haircut' }] },
  verifyCaller: { status: 'verified', attempts_left: -1 },
  changeAppointment: { result: 'refused', reason: null },
  recordPreference: { consent_id: '' },
  noteUnansweredQuestion: { ok: false },
  transferCall: { status: 'transferred' },
  endCall: { status: 'queued', command_id: 'cmd_dispatch_7' },
  setTaskOutcome: {},
};

/** A refusal a service might give with each code, in words the model can act on (DomainError). */
const DOMAIN_MESSAGES: { readonly [C in DomainErrorCode]: string } = {
  invalid_input: 'The slot is for another service. Search openings for this service first.',
  not_allowed: "This service isn't booked by phone. Offer to take a message.",
  not_verified: "Verify the appointment's owner with verifyCaller first.",
  not_found: 'No appointment matches. Ask for the name and date.',
  conflict: 'That slot was just taken. Search openings again.',
  unavailable: "The search isn't answering right now. Offer to take a message.",
};

const CODES: readonly ToolErrorCode[] = ToolErrorCodeSchema.options;

/**
 * Failures nobody can act on, some shaped like a refusal the model could act on: each is
 * `unavailable`, and none of its detail (DETAIL) may reach the model.
 */
const OPAQUE_FAILURES: ReadonlyArray<readonly [string, () => unknown]> = [
  ['an Error', () => new Error(DETAIL)],
  ['a TypeError, as a bug throws', () => new TypeError(`Cannot read properties of undefined (${DETAIL})`)],
  [
    "a VendorError of kind not_found (a vendor's 404 isn't the model's not_found)",
    () => new VendorError({ kind: 'not_found', adapter: 'search-fake', message: DETAIL, status: 404 }),
  ],
  [
    "an Error with a ToolErrorCode as its code (a database driver's, say)",
    () => Object.assign(new Error(DETAIL), { code: 'not_found' }),
  ],
  ['a plain object shaped like a DomainError', () => ({ name: 'DomainError', code: 'not_found', message: DETAIL })],
  ['a plain object shaped like a ToolError', () => ({ error: { code: 'not_found', message: DETAIL } })],
  ['a string', () => DETAIL],
  ['undefined', () => undefined],
  ['null', () => null],
];

function refusal(code: ToolErrorCode, message: string): ToolCallResult<ToolName> {
  return { ok: false, error: { error: { code, message } } };
}

const NOT_OFFERED = refusal('not_allowed', TOOL_GATE_MESSAGES.notOffered);
const UNAVAILABLE = refusal('unavailable', TOOL_UNAVAILABLE_MESSAGE);

// The services ---------------------------------------------------------------------------------------

type ServiceName = keyof ToolServices;

/** A service method, such as `messages.takeMessage`. */
type ServiceMethod = { [S in ServiceName]: `${S}.${Extract<keyof ToolServices[S], string>}` }[ServiceName];

/** The service method that serves each tool (toolHandlers; README rule 5). */
const SERVED_BY: { readonly [N in ToolName]: ServiceMethod } = {
  getOrgHours: 'knowledge.getOrgHours',
  getServices: 'knowledge.getServices',
  searchKnowledge: 'knowledge.searchKnowledge',
  takeMessage: 'messages.takeMessage',
  findOpenings: 'appointments.findOpenings',
  bookAppointment: 'appointments.bookAppointment',
  findMyAppointment: 'appointments.findMyAppointment',
  verifyCaller: 'verification.verify',
  changeAppointment: 'appointments.changeAppointment',
  recordPreference: 'consent.recordFromCall',
  noteUnansweredQuestion: 'knowledge.noteUnansweredQuestion',
  transferCall: 'calls.transferCall',
  endCall: 'calls.endCall',
  setTaskOutcome: 'tasks.setOutcome',
};

/** The methods the gates read their facts with (ToolGateFacts), which serve no tool. */
const FACT_METHODS: readonly ServiceMethod[] = ['verification.state', 'tasks.get'];

/** One call of a stub service method. */
interface ServiceCall {
  method: ServiceMethod;
  tx: OrgTransaction;
  /** The arguments after the transaction: `[ctx, input]` for a tool's method, `[callId]` or `[taskId]` for the facts. */
  args: readonly unknown[];
}

/** What CallerVerification.state answers for a call: the methods its contacts were verified by. */
interface VerificationFacts {
  verified: VerifyCallerMethod[];
  subjectConfirmed: boolean;
}

type StubAnswer = { kind: 'returns'; value: unknown } | { kind: 'throws'; error: unknown };

/** The services the dispatcher under test is built over, recording every call. */
class StubServices {
  readonly calls: ServiceCall[] = [];
  readonly services: ToolServices;
  readonly #answers = new Map<ToolName, StubAnswer>();
  readonly #verification = new Map<CallId, VerificationFacts>();
  readonly #tasks = new Map<CallTaskId, CallTask>();
  #stateFailure: { error: unknown } | null = null;
  #taskFailure: { error: unknown } | null = null;

  constructor() {
    const serve =
      <N extends ToolName>(name: N): ToolHandler<N> =>
      async (tx, ctx, input) => {
        this.calls.push({ method: SERVED_BY[name], tx, args: [ctx, input] });
        const answer = this.#answers.get(name) ?? { kind: 'returns', value: OUTPUTS[name] };
        if (answer.kind === 'throws') throw answer.error;
        return answer.value as ToolOutput<N>;
      };
    const unused =
      (method: ServiceMethod) =>
      async (tx: OrgTransaction, ...args: unknown[]): Promise<never> => {
        this.calls.push({ method, tx, args });
        throw new Error(`${method} serves no tool: a ToolDispatcher never calls it`);
      };
    this.services = {
      knowledge: {
        getOrgHours: serve('getOrgHours'),
        getServices: serve('getServices'),
        searchKnowledge: serve('searchKnowledge'),
        noteUnansweredQuestion: serve('noteUnansweredQuestion'),
        warm: unused('knowledge.warm'),
        openingHours: unused('knowledge.openingHours'),
        findService: unused('knowledge.findService'),
        findPassages: unused('knowledge.findPassages'),
      },
      messages: {
        takeMessage: serve('takeMessage'),
        recordVoicemail: unused('messages.recordVoicemail'),
        recordChatMessage: unused('messages.recordChatMessage'),
        get: unused('messages.get'),
      },
      appointments: {
        findOpenings: serve('findOpenings'),
        bookAppointment: serve('bookAppointment'),
        findMyAppointment: serve('findMyAppointment'),
        changeAppointment: serve('changeAppointment'),
        get: unused('appointments.get'),
        changeRequests: unused('appointments.changeRequests'),
      },
      verification: {
        verify: serve('verifyCaller'),
        submitKeypad: unused('verification.submitKeypad'),
        state: async (tx, callId) => {
          this.calls.push({ method: 'verification.state', tx, args: [callId] });
          if (this.#stateFailure !== null) throw this.#stateFailure.error;
          return this.#state(callId);
        },
      },
      consent: {
        recordFromCall: serve('recordPreference'),
        record: unused('consent.record'),
        status: unused('consent.status'),
        taskConsent: unused('consent.taskConsent'),
        taskConsentInWriting: unused('consent.taskConsentInWriting'),
        optedOut: unused('consent.optedOut'),
        history: unused('consent.history'),
        addDoNotCall: unused('consent.addDoNotCall'),
        doNotCall: unused('consent.doNotCall'),
        dnclScrub: unused('consent.dnclScrub'),
      },
      calls: { transferCall: serve('transferCall'), endCall: serve('endCall') },
      tasks: {
        create: unused('tasks.create'),
        createCallback: unused('tasks.createCallback'),
        get: async (tx, id) => {
          this.calls.push({ method: 'tasks.get', tx, args: [id] });
          if (this.#taskFailure !== null) throw this.#taskFailure.error;
          return this.#tasks.get(id) ?? null;
        },
        listOpenForNumber: unused('tasks.listOpenForNumber'),
        setOutcome: serve('setTaskOutcome'),
        startAttempt: unused('tasks.startAttempt'),
        finishAttempt: unused('tasks.finishAttempt'),
        eraseContact: unused('tasks.eraseContact'),
      },
    };
  }

  /** From now on, CallerVerification.state of the call answers these facts. */
  verification(callId: CallId, facts: VerificationFacts): void {
    this.#verification.set(callId, facts);
  }

  /** From now on, TaskService.get(id) answers a task with this purpose and allowTransfer. */
  task(id: CallTaskId, facts: { purpose: OutboundPurpose; allowTransfer: boolean }): void {
    this.#tasks.set(id, stubTask(id, facts.purpose, facts.allowTransfer));
  }

  /** From now on, the tool's service method answers `value`, valid or not. */
  returns(name: ToolName, value: unknown): void {
    this.#answers.set(name, { kind: 'returns', value });
  }

  /** From now on, the tool's service method throws `error`. */
  throws(name: ToolName, error: unknown): void {
    this.#answers.set(name, { kind: 'throws', error });
  }

  /** From now on, CallerVerification.state throws `error`. */
  failState(error: unknown): void {
    this.#stateFailure = { error };
  }

  /** From now on, TaskService.get throws `error`. */
  failTask(error: unknown): void {
    this.#taskFailure = { error };
  }

  #state(callId: CallId): CallVerificationState {
    const facts = this.#verification.get(callId) ?? { verified: [], subjectConfirmed: false };
    return {
      callId,
      verified: facts.verified.map((method) => ({ contactId: CONTACT, method, at: AT })),
      subjectConfirmed: facts.subjectConfirmed,
      pending: null,
      attemptsLeft: 3,
    };
  }
}

/**
 * The two reads the gates make (header step 3): how a test makes each throw, and tool calls whose
 * gates need it, so a dispatcher that reads only what a tool's gates use (Q170) still makes the read.
 */
const FACT_READS: ReadonlyArray<
  readonly [string, (stubs: StubServices, error: unknown) => void, ReadonlyArray<readonly [Direction, ToolName]>]
> = [
  [
    'CallerVerification.state',
    (stubs, error) => stubs.failState(error),
    [
      ['inbound', 'changeAppointment'],
      ['outbound', 'findMyAppointment'],
    ],
  ],
  [
    'TaskService.get',
    (stubs, error) => stubs.failTask(error),
    [
      ['outbound', 'transferCall'],
      ['outbound', 'findOpenings'],
    ],
  ],
];

// One test's dispatcher ------------------------------------------------------------------------------

class DispatchCase {
  readonly subject: ToolDispatcher;
  readonly driver: ToolDispatcherDriver;
  readonly stubs: StubServices;

  constructor(instance: SuiteInstance<ToolDispatcher, ToolDispatcherDriver>, stubs: StubServices) {
    this.subject = instance.subject;
    this.driver = instance.driver;
    this.stubs = stubs;
  }

  /**
   * Calls the dispatcher as the tool server does, and checks the answer: `call` never rejects, an ok
   * answer holds an output valid against the tool's output schema, and any other a ToolError (Q25).
   */
  async call(ctx: CallContext, name: string, input: unknown): Promise<ToolCallResult<ToolName>> {
    let result: ToolCallResult<ToolName>;
    try {
      result = await this.subject.call(ctx, name as ToolName, input);
    } catch (error) {
      throw new Error(`call(${name}) rejected, which it never may: every failure is an answer (${String(error)})`);
    }
    expectWellFormed(name, result);
    return result;
  }

  /**
   * Opens every gate for the call: inbound, a contact verified by text_code; outbound, identity
   * confirmed, and a reschedule task that allows transfers.
   */
  openGates(ctx: CallContext): void {
    if (ctx.direction === 'inbound') {
      this.stubs.verification(ctx.callId, { verified: ['text_code'], subjectConfirmed: false });
    } else {
      this.stubs.verification(ctx.callId, { verified: ['confirm_subject'], subjectConfirmed: true });
      this.stubs.task(ctx.taskId, { purpose: 'reschedule', allowTransfer: true });
    }
  }

  /** Every service call so far, the facts the gates read included. */
  get calls(): readonly ServiceCall[] {
    return this.stubs.calls;
  }

  /** The service calls so far, leaving out the facts the gates read: what a tool call ran. */
  get served(): readonly ServiceCall[] {
    return this.stubs.calls.filter((call) => !FACT_METHODS.includes(call.method));
  }

  /** The names of the methods `served` called, in order. */
  get servedMethods(): ServiceMethod[] {
    return this.served.map((call) => call.method);
  }

  /** Checks that every service call so far ran in one transaction, as the organization, and returns it. */
  oneTransaction(orgId: OrgId): OrgTransaction {
    const [first] = this.stubs.calls;
    if (first === undefined) throw new Error('expected the services to be called in a transaction');
    for (const call of this.stubs.calls) {
      expect(call.tx).toBe(first.tx);
    }
    expect(first.tx.orgId).toBe(orgId);
    return first.tx;
  }

  /** Feature `transactions`: the dispatcher's transactions so far. */
  async transactions(): Promise<readonly ToolDispatcherTransaction[]> {
    return await driverMethod(this.driver, 'transactions')();
  }

  /** Feature `log`: what the dispatcher logged so far. */
  async logged(): Promise<readonly unknown[]> {
    return await driverMethod(this.driver, 'logged')();
  }
}

/** Every answer the model may get: an output valid against the tool's output schema, or a ToolError (Q25). */
function expectWellFormed(name: string, result: ToolCallResult<ToolName>): void {
  if (typeof result !== 'object' || result === null) {
    throw new Error(`call(${name}) answered ${String(result)}, which is no ToolCallResult`);
  }
  if (result.ok === true) {
    expect(Object.keys(result).sort()).toEqual(['ok', 'output']);
    if (!isToolName(name)) throw new Error(`call(${name}) answered ok, but ${name} is no tool`);
    const definition: ToolDefinition = TOOLS[name];
    const parsed = definition.output.safeParse(result.output);
    if (!parsed.success) throw new Error(`${name} answered an output that fails its schema: ${parsed.error.message}`);
  } else {
    expect(result.ok).toBe(false);
    expect(Object.keys(result).sort()).toEqual(['error', 'ok']);
    const parsed = ToolErrorSchema.safeParse(result.error);
    if (!parsed.success) {
      throw new Error(`call(${name}) answered an error that isn't a ToolError: ${parsed.error.message}`);
    }
  }
}

function isToolName(name: string): name is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(name);
}

/** Whether a logged entry is the value, or an Error whose `cause` chain holds it. */
function carries(entry: unknown, value: unknown): boolean {
  let current = entry;
  for (let depth = 0; depth < 8; depth += 1) {
    if (current === value) return true;
    if (!(current instanceof Error)) return false;
    current = current.cause;
  }
  return false;
}

/** The one item of a list, failing the test when there isn't exactly one. */
function only<T>(items: readonly T[], what: string): T {
  expect(items).toHaveLength(1);
  const [item] = items;
  if (item === undefined) throw new Error(`expected one ${what}`);
  return item;
}

// The suite ------------------------------------------------------------------------------------------

export function toolDispatcherContract(subject: string, options: ToolDispatcherContractOptions): void {
  /**
   * One test with a fresh dispatcher over fresh stubs, disposed of after it. A test that needs a
   * feature, or several, is skipped when `options.skip` lists any of them, and reported under that one.
   */
  const test = (
    title: string,
    body: (c: DispatchCase) => Promise<void>,
    needs: ToolDispatcherFeature | readonly ToolDispatcherFeature[] | null = null,
  ): void => {
    const features: readonly ToolDispatcherFeature[] = typeof needs === 'string' ? [needs] : (needs ?? []);
    const feature = features.find((each) => options.skip?.includes(each) === true) ?? features[0] ?? null;
    testOrSkip(options.skip, feature, title, async () => {
      const stubs = new StubServices();
      const instance = await options.create(stubs.services);
      try {
        await body(new DispatchCase(instance, stubs));
      } finally {
        await instance.dispose?.();
      }
    });
  };

  describe(`ToolDispatcher contract: ${subject}`, () => {
    describe('1. A tool the direction offers (10.3 Inbound and Outbound columns)', () => {
      for (const direction of DIRECTIONS) {
        for (const name of TOOL_NAMES.filter((tool) => !offered(tool, direction))) {
          test(`${name} on an ${direction} call is not_allowed, before any transaction: no service method runs (10.3)`, async (c) => {
            const ctx = callOf(direction);
            c.openGates(ctx);
            expect(await c.call(ctx, name, rawInput(name, direction))).toEqual(NOT_OFFERED);
            expect(c.calls).toEqual([]);
          });
        }
      }

      test('a tool the direction does not offer is not_allowed even with input its schema refuses: the direction comes first (header step 1)', async (c) => {
        const ctx = outboundCall();
        c.openGates(ctx);
        expect(await c.call(ctx, 'bookAppointment', INVALID_INPUTS.bookAppointment.input)).toEqual(NOT_OFFERED);
        expect(await c.call(inboundCall(), 'setTaskOutcome', INVALID_INPUTS.setTaskOutcome.input)).toEqual(NOT_OFFERED);
        expect(c.calls).toEqual([]);
      });

      for (const direction of DIRECTIONS) {
        test(`a name that is no tool is not_allowed on an ${direction} call, and nothing runs: call never rejects (10.3)`, async (c) => {
          const ctx = callOf(direction);
          c.openGates(ctx);
          for (const name of ['cancelAllAppointments', 'TakeMessage', 'toString', '__proto__', 'constructor', '']) {
            expect(await c.call(ctx, name, {})).toEqual(NOT_OFFERED);
          }
          expect(c.calls).toEqual([]);
        });
      }
    });

    describe("2. The input, parsed with the tool's schema (10.3; Q25 invalid_input)", () => {
      for (const [name, direction] of OFFERED) {
        test(`${name} on an ${direction} call: input the schema refuses is invalid_input naming the field, before any transaction: no service method runs`, async (c) => {
          const ctx = callOf(direction);
          c.openGates(ctx);
          const { input, field } = INVALID_INPUTS[name];
          const definition: ToolDefinition = TOOLS[name];
          const parsed = definition.input.safeParse(input);
          if (parsed.success) throw new Error(`the suite's invalid input for ${name} is valid`);
          const result = await c.call(ctx, name, input);
          expect(result).toEqual({ ok: false, error: invalidToolInput(parsed.error) });
          if (result.ok) throw new Error('expected a refusal');
          expect(result.error.error.code).toBe('invalid_input');
          expect(result.error.error.message).toContain(field);
          expect(c.calls).toEqual([]);
        });
      }

      for (const direction of DIRECTIONS) {
        test(`input that isn't a JSON object, undefined included, is invalid_input on an ${direction} call, worded by invalidToolInput, and nothing runs: nothing turns it into {} (header step 2; 10.2: a tool's input is an object)`, async (c) => {
          const ctx = callOf(direction);
          c.openGates(ctx);
          for (const input of [undefined, null, 'Front desk', ['Front desk'], 42, true]) {
            for (const name of ['getOrgHours', 'endCall'] as const) {
              const definition: ToolDefinition = TOOLS[name];
              const parsed = definition.input.safeParse(input);
              if (parsed.success) throw new Error(`the suite's input ${String(input)} is valid for ${name}`);
              expect(await c.call(ctx, name, input)).toEqual({ ok: false, error: invalidToolInput(parsed.error) });
            }
          }
          expect(c.calls).toEqual([]);
        });
      }

      test('a key the schema does not know is invalid_input naming it: inputs are closed objects (10.2)', async (c) => {
        const ctx = inboundCall();
        c.openGates(ctx);
        const result = await c.call(ctx, 'takeMessage', { ...RAW_INPUTS.takeMessage, callback_time: 'tomorrow' });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.error.code).toBe('invalid_input');
        expect(result.error.error.message).toContain('callback_time');
        expect(c.calls).toEqual([]);
      });

      test('the input is checked before any gate: an unverified inbound changeAppointment with bad input is invalid_input, and no fact is read (header steps 2 and 3)', async (c) => {
        const ctx = inboundCall();
        const result = await c.call(ctx, 'changeAppointment', INVALID_INPUTS.changeAppointment.input);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.error.code).toBe('invalid_input');
        expect(c.calls).toEqual([]);
      });

      test('a PIN passed as value is invalid_input even on a call without a keypad: the schema comes before the method gate (11.3; header steps 2 and 4)', async (c) => {
        const ctx = inboundCall({ keypad: false });
        const result = await c.call(ctx, 'verifyCaller', { method: 'pin', value: '1234' });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.error.code).toBe('invalid_input');
        expect(result.error.error.message).toContain('value');
        expect(c.calls).toEqual([]);
      });

      test('outbound findOpenings with bad input on a task that is no reschedule is invalid_input, not the reschedule gate (header steps 2 and 4)', async (c) => {
        const ctx = outboundCall();
        c.stubs.task(TASK, { purpose: 'reminder', allowTransfer: false });
        const result = await c.call(ctx, 'findOpenings', INVALID_INPUTS.findOpenings.input);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.error.error.code).toBe('invalid_input');
        expect(c.calls).toEqual([]);
      });
    });

    describe("3. The gates, in toolGate's order (10.3; IN-5, OUT-6, 11.3; Q21, Q23)", () => {
      for (const name of TOOL_NAMES.filter((tool) => TOOLS[tool].outbound === 'reschedule_tasks')) {
        test(`outbound ${name} on a task whose purpose isn't reschedule is not_allowed, and its service never runs (10.3 "reschedule tasks")`, async (c) => {
          const purposes = OutboundPurposeSchema.options.filter((purpose) => purpose !== 'reschedule');
          for (const [i, purpose] of purposes.entries()) {
            const ctx = outboundCall({ callId: `call_dispatch_${i}`, taskId: `task_dispatch_${i}` });
            c.stubs.verification(ctx.callId, { verified: ['confirm_subject'], subjectConfirmed: true });
            c.stubs.task(`task_dispatch_${i}`, { purpose, allowTransfer: true });
            expect(await c.call(ctx, name, rawInput(name, 'outbound'))).toEqual(
              refusal('not_allowed', TOOL_GATE_MESSAGES.rescheduleOnly),
            );
          }
          expect(c.served).toEqual([]);
        });

        test(`outbound ${name} is not_allowed when the call's task can't be read (TaskService.get answers null)`, async (c) => {
          const ctx = outboundCall();
          c.stubs.verification(ctx.callId, { verified: ['confirm_subject'], subjectConfirmed: true });
          expect(await c.call(ctx, name, rawInput(name, 'outbound'))).toEqual(
            refusal('not_allowed', TOOL_GATE_MESSAGES.rescheduleOnly),
          );
          expect(c.served).toEqual([]);
        });

        test(`outbound ${name} on a reschedule task runs once identity is confirmed (10.3)`, async (c) => {
          const ctx = outboundCall();
          c.stubs.verification(ctx.callId, { verified: ['confirm_subject'], subjectConfirmed: true });
          c.stubs.task(TASK, { purpose: 'reschedule', allowTransfer: false });
          expect(await c.call(ctx, name, rawInput(name, 'outbound'))).toEqual({ ok: true, output: OUTPUTS[name] });
          expect(c.servedMethods).toEqual([SERVED_BY[name]]);
        });
      }

      for (const name of TOOL_NAMES.filter((tool) => TOOLS[tool].outbound === 'if_allowed')) {
        test(`outbound ${name} on a task that doesn't allow transfers, or can't be read, is not_allowed, and its service never runs (10.3 "if allowed"; Q23)`, async (c) => {
          const refused = outboundCall();
          c.stubs.task(TASK, { purpose: 'follow_up', allowTransfer: false });
          expect(await c.call(refused, name, rawInput(name, 'outbound'))).toEqual(
            refusal('not_allowed', TOOL_GATE_MESSAGES.transferNotAllowed),
          );
          const unread = outboundCall({ callId: 'call_dispatch_unread', taskId: 'task_dispatch_missing' });
          expect(await c.call(unread, name, rawInput(name, 'outbound'))).toEqual(
            refusal('not_allowed', TOOL_GATE_MESSAGES.transferNotAllowed),
          );
          expect(c.served).toEqual([]);
        });

        test(`outbound ${name} runs on a task that allows transfers, before identity is confirmed (Q23)`, async (c) => {
          const ctx = outboundCall();
          c.stubs.task(TASK, { purpose: 'follow_up', allowTransfer: true });
          expect(await c.call(ctx, name, rawInput(name, 'outbound'))).toEqual({ ok: true, output: OUTPUTS[name] });
          expect(c.servedMethods).toEqual([SERVED_BY[name]]);
        });
      }

      for (const name of TOOL_NAMES.filter((tool) => TOOLS[tool].inbound === 'after_verification')) {
        test(`inbound ${name} is not_verified until a contact was verified on the call by pin or text_code, and its service never runs (10.3 "after verification"; IN-5)`, async (c) => {
          const nothing = inboundCall({ callId: 'call_dispatch_nothing' });
          const spoken = inboundCall({ callId: 'call_dispatch_spoken' });
          c.stubs.verification(spoken.callId, { verified: ['confirm_subject'], subjectConfirmed: true });
          const elsewhere = inboundCall({ callId: 'call_dispatch_elsewhere' });
          c.stubs.verification('call_dispatch_other', { verified: ['pin', 'text_code'], subjectConfirmed: false });
          for (const ctx of [nothing, spoken, elsewhere]) {
            expect(await c.call(ctx, name, rawInput(name, 'inbound'))).toEqual(
              refusal('not_verified', TOOL_GATE_MESSAGES.ownerNotVerified),
            );
          }
          expect(c.served).toEqual([]);
        });

        for (const method of ['pin', 'text_code'] as const) {
          test(`inbound ${name} runs once a contact was verified on the call by ${method} (IN-5)`, async (c) => {
            const ctx = inboundCall();
            c.stubs.verification(ctx.callId, { verified: [method], subjectConfirmed: false });
            expect(await c.call(ctx, name, rawInput(name, 'inbound'))).toEqual({ ok: true, output: OUTPUTS[name] });
            expect(c.servedMethods).toEqual([SERVED_BY[name]]);
          });
        }
      }

      for (const name of TOOL_NAMES.filter((tool) => TOOLS[tool].outboundNeedsIdentity)) {
        test(`outbound ${name} is not_verified until verifyCaller(confirm_subject) succeeded on the call, and its service never runs (OUT-6; 11.3; Q21)`, async (c) => {
          const ctx = outboundCall();
          c.stubs.task(TASK, { purpose: 'reschedule', allowTransfer: true });
          c.stubs.verification(ctx.callId, { verified: ['pin', 'text_code'], subjectConfirmed: false });
          c.stubs.verification('call_dispatch_other', { verified: ['confirm_subject'], subjectConfirmed: true });
          expect(await c.call(ctx, name, rawInput(name, 'outbound'))).toEqual(
            refusal('not_verified', TOOL_GATE_MESSAGES.identityNotConfirmed),
          );
          expect(c.served).toEqual([]);
          c.stubs.verification(ctx.callId, { verified: ['confirm_subject'], subjectConfirmed: true });
          expect(await c.call(ctx, name, rawInput(name, 'outbound'))).toEqual({ ok: true, output: OUTPUTS[name] });
          expect(c.servedMethods).toEqual([SERVED_BY[name]]);
        });
      }

      test("outbound, every offered tool that needs no confirmed identity runs before it: a withdrawal and endCall work at once (L-2), while the organization's hours, services and knowledge wait for it (11.3; Q21; outboundNeedsIdentity)", async (c) => {
        const tools = TOOL_NAMES.filter((name) => offered(name, 'outbound') && !TOOLS[name].outboundNeedsIdentity);
        expect(tools).toContain('recordPreference');
        expect(tools).toContain('endCall');
        const ctx = outboundCall();
        c.stubs.task(TASK, { purpose: 'reschedule', allowTransfer: true });
        for (const said of ['getOrgHours', 'getServices', 'searchKnowledge'] as const) {
          expect(tools).not.toContain(said);
          expect([said, await c.call(ctx, said, rawInput(said, 'outbound'))]).toEqual([
            said,
            refusal('not_verified', TOOL_GATE_MESSAGES.identityNotConfirmed),
          ]);
        }
        for (const name of tools) {
          expect(await c.call(ctx, name, rawInput(name, 'outbound'))).toEqual({ ok: true, output: OUTPUTS[name] });
        }
        expect(c.servedMethods).toEqual(tools.map((name) => SERVED_BY[name]));
      });

      test("inbound, every tool offered as yes runs with nothing verified and no task: the outbound gates don't apply (10.3)", async (c) => {
        const tools = TOOL_NAMES.filter((name) => TOOLS[name].inbound === 'yes');
        const ctx = inboundCall();
        for (const name of tools) {
          expect(await c.call(ctx, name, rawInput(name, 'inbound'))).toEqual({ ok: true, output: OUTPUTS[name] });
        }
        expect(c.servedMethods).toEqual(tools.map((name) => SERVED_BY[name]));
        // An inbound call has no task (CallContext.taskId is null), so none is read (header step 3).
        expect(c.calls.filter((call) => call.method === 'tasks.get')).toEqual([]);
      });

      const methodCases: ReadonlyArray<readonly [string, CallContext, VerifyCallerMethod, string | null]> = [
        ['inbound with a keypad', inboundCall(), 'pin', null],
        ['inbound with a keypad', inboundCall(), 'text_code', null],
        ['inbound with a keypad', inboundCall(), 'confirm_subject', TOOL_GATE_MESSAGES.methodNotForDirection],
        ['inbound without a keypad', inboundCall({ keypad: false }), 'pin', TOOL_GATE_MESSAGES.pinWithoutKeypad],
        ['inbound without a keypad', inboundCall({ keypad: false }), 'text_code', null],
        [
          'inbound without a keypad',
          inboundCall({ keypad: false }),
          'confirm_subject',
          TOOL_GATE_MESSAGES.methodNotForDirection,
        ],
        ['outbound', outboundCall(), 'confirm_subject', null],
        ['outbound', outboundCall(), 'pin', TOOL_GATE_MESSAGES.methodNotForDirection],
        ['outbound', outboundCall(), 'text_code', TOOL_GATE_MESSAGES.methodNotForDirection],
      ];
      for (const [label, ctx, method, refused] of methodCases) {
        const title =
          refused === null
            ? `verifyCaller(${method}) runs ${label} (VERIFY_CALLER_METHODS; 4.1)`
            : `verifyCaller(${method}) ${label} is not_allowed, and the verification never runs (verifyMethodAllowed; IN-5, 11.3, 4.1)`;
        test(title, async (c) => {
          const result = await c.call(ctx, 'verifyCaller', verifyInput(method));
          if (refused === null) {
            expect(result).toEqual({ ok: true, output: OUTPUTS.verifyCaller });
            expect(c.servedMethods).toEqual(['verification.verify']);
          } else {
            expect(result).toEqual(refusal('not_allowed', refused));
            expect(c.served).toEqual([]);
          }
        });
      }

      test('the earlier gate wins: outbound findOpenings on a task that is no reschedule, before identity, is not_allowed, not not_verified (toolGate order 2 before 4)', async (c) => {
        const ctx = outboundCall();
        c.stubs.task(TASK, { purpose: 'reminder', allowTransfer: true });
        expect(await c.call(ctx, 'findOpenings', rawInput('findOpenings', 'outbound'))).toEqual(
          refusal('not_allowed', TOOL_GATE_MESSAGES.rescheduleOnly),
        );
        const unread = outboundCall({ callId: 'call_dispatch_unread', taskId: 'task_dispatch_missing' });
        expect(await c.call(unread, 'findOpenings', rawInput('findOpenings', 'outbound'))).toEqual(
          refusal('not_allowed', TOOL_GATE_MESSAGES.rescheduleOnly),
        );
        expect(c.served).toEqual([]);
      });

      test("the gates read the facts of the call in the context, in the tool call's transaction: CallerVerification.state(ctx.callId) and TaskService.get(ctx.taskId) (header step 3)", async (c) => {
        c.stubs.verification('call_dispatch_other', { verified: ['text_code'], subjectConfirmed: true });
        c.stubs.task('task_dispatch_other', { purpose: 'reschedule', allowTransfer: true });

        const inbound = inboundCall();
        expect(await c.call(inbound, 'changeAppointment', rawInput('changeAppointment', 'inbound'))).toEqual(
          refusal('not_verified', TOOL_GATE_MESSAGES.ownerNotVerified),
        );
        const inboundReads = c.calls.filter((call) => call.method === 'verification.state');
        expect(inboundReads.length).toBeGreaterThan(0);
        for (const read of inboundReads) expect(read.args).toEqual([inbound.callId]);
        c.oneTransaction(ORG_A);

        const outbound = outboundCall({ orgId: ORG_B });
        c.stubs.verification(outbound.callId, { verified: ['confirm_subject'], subjectConfirmed: true });
        c.stubs.calls.length = 0;
        expect(await c.call(outbound, 'transferCall', rawInput('transferCall', 'outbound'))).toEqual(
          refusal('not_allowed', TOOL_GATE_MESSAGES.transferNotAllowed),
        );
        const taskReads = c.calls.filter((call) => call.method === 'tasks.get');
        expect(taskReads.length).toBeGreaterThan(0);
        for (const read of taskReads) expect(read.args).toEqual([TASK]);
        c.oneTransaction(ORG_B);
        expect(c.served).toEqual([]);
      });
    });

    describe('4. The service call (README rule 5; 10.3 "one transaction per tool as the organization")', () => {
      for (const [name, direction] of OFFERED) {
        test(`${name} on an ${direction} call runs ${SERVED_BY[name]} once, with the parsed input, in one transaction as the organization, and answers its output`, async (c) => {
          const ctx = callOf(direction);
          c.openGates(ctx);
          const input = rawInput(name, direction);
          expect(await c.call(ctx, name, input)).toEqual({ ok: true, output: OUTPUTS[name] });
          const served = only(c.served, 'service call');
          expect(served.method).toBe(SERVED_BY[name]);
          expect(served.args).toEqual([ctx, parsedInput(name, input)]);
          c.oneTransaction(ctx.orgId);
        });
      }

      test('the service gets the input as the schema parsed it, its text trimmed, never the raw input (header step 5; 10.3)', async (c) => {
        const ctx = inboundCall();
        await c.call(ctx, 'takeMessage', { name: '  Jane Doe ', body: ' Please call me back. ', wants_callback: true });
        await c.call(ctx, 'transferCall', { target: '\tFront desk  ' });
        expect(c.served.map((call) => call.args[1])).toEqual([
          { name: 'Jane Doe', body: 'Please call me back.', wants_callback: true },
          { target: 'Front desk' },
        ]);
      });

      test("the answer is the service's own output (10.3)", async (c) => {
        const ctx = inboundCall();
        c.openGates(ctx);
        c.stubs.returns('bookAppointment', { appointment_id: 'apt_dispatch_9', status: 'requested' });
        c.stubs.returns('verifyCaller', { status: 'not_verified', attempts_left: 0 });
        expect(await c.call(ctx, 'bookAppointment', rawInput('bookAppointment', 'inbound'))).toEqual({
          ok: true,
          output: { appointment_id: 'apt_dispatch_9', status: 'requested' },
        });
        expect(await c.call(ctx, 'verifyCaller', rawInput('verifyCaller', 'inbound'))).toEqual({
          ok: true,
          output: { status: 'not_verified', attempts_left: 0 },
        });
      });

      test("each call runs as the organization its context names, never another's (10.3; 12)", async (c) => {
        for (const orgId of [ORG_A, ORG_B, ORG_A]) {
          c.stubs.calls.length = 0;
          const ctx = outboundCall({ orgId });
          c.openGates(ctx);
          expect((await c.call(ctx, 'findMyAppointment', rawInput('findMyAppointment', 'outbound'))).ok).toBe(true);
          c.oneTransaction(orgId);
          expect(only(c.served, 'service call').args[0]).toEqual(ctx);
        }
      });
    });

    describe('5. Failures (README rule 6; Q25)', () => {
      for (const [index, [name, direction]] of OFFERED.entries()) {
        const code = CODES[index % CODES.length] ?? 'not_found';
        test(`${name} on an ${direction} call: a DomainError the service throws keeps its code (${code}) and message`, async (c) => {
          const ctx = callOf(direction);
          c.openGates(ctx);
          c.stubs.throws(name, new DomainError(code, DOMAIN_MESSAGES[code]));
          expect(await c.call(ctx, name, rawInput(name, direction))).toEqual(refusal(code, DOMAIN_MESSAGES[code]));
          expect(c.servedMethods).toEqual([SERVED_BY[name]]);
        });
      }

      test("a DomainError keeps each of the six codes and its own message, unavailable included, and none of its cause's detail (Q25)", async (c) => {
        const ctx = inboundCall();
        for (const code of CODES) {
          c.stubs.throws('takeMessage', new DomainError(code, DOMAIN_MESSAGES[code], { cause: new Error(DETAIL) }));
          const result = await c.call(ctx, 'takeMessage', rawInput('takeMessage', 'inbound'));
          expect(result).toEqual(refusal(code, DOMAIN_MESSAGES[code]));
          expect(JSON.stringify(result)).not.toContain(DETAIL);
        }
      });

      for (const [name, direction] of OFFERED) {
        test(`${name} on an ${direction} call: any other error is unavailable with the fixed message and none of its detail`, async (c) => {
          const ctx = callOf(direction);
          c.openGates(ctx);
          c.stubs.throws(name, new Error(DETAIL));
          const result = await c.call(ctx, name, rawInput(name, direction));
          expect(result).toEqual(UNAVAILABLE);
          expect(JSON.stringify(result)).not.toContain(DETAIL);
          expect(c.servedMethods).toEqual([SERVED_BY[name]]);
        });
      }

      for (const [label, failure] of OPAQUE_FAILURES) {
        test(`a failure that is no DomainError, such as ${label}, is unavailable with the fixed message and none of its detail (Q25)`, async (c) => {
          const inbound = inboundCall();
          c.stubs.throws('searchKnowledge', failure());
          const first = await c.call(inbound, 'searchKnowledge', rawInput('searchKnowledge', 'inbound'));
          expect(first).toEqual(UNAVAILABLE);
          const outbound = outboundCall();
          c.stubs.throws('endCall', failure());
          const second = await c.call(outbound, 'endCall', rawInput('endCall', 'outbound'));
          expect(second).toEqual(UNAVAILABLE);
          expect(JSON.stringify([first, second])).not.toContain('internal detail');
        });
      }

      for (const [name, direction] of OFFERED) {
        test(`${name} on an ${direction} call: an output that fails the tool's output schema is unavailable, never passed on (10.3; Q25)`, async (c) => {
          const ctx = callOf(direction);
          c.openGates(ctx);
          c.stubs.returns(name, INVALID_OUTPUTS[name]);
          expect(await c.call(ctx, name, rawInput(name, direction))).toEqual(UNAVAILABLE);
          expect(c.servedMethods).toEqual([SERVED_BY[name]]);
        });
      }

      test('an output that is no object at all is unavailable (10.3)', async (c) => {
        const ctx = inboundCall();
        for (const output of [undefined, null, 'queued', ['queued'], 0, true]) {
          c.stubs.returns('endCall', output);
          expect(await c.call(ctx, 'endCall', rawInput('endCall', 'inbound'))).toEqual(UNAVAILABLE);
        }
        expect(c.servedMethods).toEqual(Array.from({ length: 6 }, () => 'calls.endCall'));
      });

      test("a failure reading the facts is unavailable with none of its detail, and the tool's service never runs (header steps 3 and 4)", async (c) => {
        const inbound = inboundCall();
        c.openGates(inbound);
        c.stubs.failState(new Error(DETAIL));
        const first = await c.call(inbound, 'changeAppointment', rawInput('changeAppointment', 'inbound'));
        expect(first).toEqual(UNAVAILABLE);
        const outbound = outboundCall();
        c.openGates(outbound);
        const second = await c.call(outbound, 'findMyAppointment', rawInput('findMyAppointment', 'outbound'));
        expect(second).toEqual(UNAVAILABLE);
        expect(JSON.stringify([first, second])).not.toContain(DETAIL);
        expect(c.served).toEqual([]);
      });

      test("a failure reading the call's task is unavailable with none of its detail, and the tool's service never runs (header step 3)", async (c) => {
        const ctx = outboundCall();
        c.openGates(ctx);
        c.stubs.failTask(new VendorError({ kind: 'unavailable', adapter: 'db-fake', message: DETAIL }));
        for (const name of ['transferCall', 'findOpenings'] as const) {
          const result = await c.call(ctx, name, rawInput(name, 'outbound'));
          expect(result).toEqual(UNAVAILABLE);
          expect(JSON.stringify(result)).not.toContain(DETAIL);
        }
        expect(c.served).toEqual([]);
      });

      for (const [read, fail, calls] of FACT_READS) {
        test(`a DomainError ${read} throws is unavailable with the fixed message, never its code or words, and the tool's service never runs: the read refuses nothing, so the error is a bug (header step 3; Q25)`, async (c) => {
          for (const code of CODES) {
            fail(c.stubs, new DomainError(code, DOMAIN_MESSAGES[code]));
            for (const [direction, name] of calls) {
              const ctx = callOf(direction);
              c.openGates(ctx);
              expect([code, name, await c.call(ctx, name, rawInput(name, direction))]).toEqual([
                code,
                name,
                UNAVAILABLE,
              ]);
            }
          }
          expect(c.served).toEqual([]);
        });
      }

      test('call never rejects: every failure, of the facts, the service or the output, is an answer (ToolDispatcher.call)', async (c) => {
        const ctx = inboundCall();
        c.openGates(ctx);
        for (const [, failure] of OPAQUE_FAILURES) {
          c.stubs.throws('noteUnansweredQuestion', failure());
          expect(await c.call(ctx, 'noteUnansweredQuestion', rawInput('noteUnansweredQuestion', 'inbound'))).toEqual(
            UNAVAILABLE,
          );
        }
        c.stubs.returns('noteUnansweredQuestion', undefined);
        expect(await c.call(ctx, 'noteUnansweredQuestion', rawInput('noteUnansweredQuestion', 'inbound'))).toEqual(
          UNAVAILABLE,
        );
        c.stubs.failState(undefined);
        expect(await c.call(ctx, 'changeAppointment', rawInput('changeAppointment', 'inbound'))).toEqual(UNAVAILABLE);
      });
    });

    describe('6. Transactions (feature `transactions`; 10.3 "one transaction per tool as the organization")', () => {
      for (const [name, direction] of OFFERED) {
        test(
          `${name} on an ${direction} call: an ok answer commits the one transaction the services ran in, as the organization`,
          async (c) => {
            const ctx = callOf(direction);
            c.openGates(ctx);
            expect((await c.call(ctx, name, rawInput(name, direction))).ok).toBe(true);
            const transaction = only(await c.transactions(), 'transaction');
            expect(transaction.orgId).toBe(ctx.orgId);
            expect(transaction.outcome).toBe('committed');
            expect(c.oneTransaction(ctx.orgId)).toBe(transaction.tx);
          },
          'transactions',
        );

        test(
          `${name} on an ${direction} call: a DomainError, any other error and an output that fails its schema each roll the call's one transaction back`,
          async (c) => {
            const ctx = callOf(direction);
            c.openGates(ctx);
            const failures: ReadonlyArray<() => void> = [
              () => c.stubs.throws(name, new DomainError('conflict', DOMAIN_MESSAGES.conflict)),
              () => c.stubs.throws(name, new Error(DETAIL)),
              () => c.stubs.returns(name, INVALID_OUTPUTS[name]),
            ];
            for (const fail of failures) {
              fail();
              expect((await c.call(ctx, name, rawInput(name, direction))).ok).toBe(false);
            }
            const transactions = await c.transactions();
            expect(transactions.map((transaction) => [transaction.orgId, transaction.outcome])).toEqual([
              [ctx.orgId, 'rolled_back'],
              [ctx.orgId, 'rolled_back'],
              [ctx.orgId, 'rolled_back'],
            ]);
            expect(c.served).toHaveLength(3);
            for (const [i, call] of c.served.entries()) expect(call.tx).toBe(transactions[i]?.tx);
          },
          'transactions',
        );
      }

      test(
        'every call has its own transaction, which its services run in (10.3)',
        async (c) => {
          const inbound = inboundCall();
          const outbound = outboundCall({ orgId: ORG_B });
          c.openGates(inbound);
          c.openGates(outbound);
          await c.call(inbound, 'getOrgHours', {});
          await c.call(outbound, 'setTaskOutcome', rawInput('setTaskOutcome', 'outbound'));
          await c.call(inbound, 'takeMessage', rawInput('takeMessage', 'inbound'));
          const transactions = await c.transactions();
          expect(transactions.map((transaction) => [transaction.orgId, transaction.outcome])).toEqual([
            [ORG_A, 'committed'],
            [ORG_B, 'committed'],
            [ORG_A, 'committed'],
          ]);
          expect(c.served).toHaveLength(3);
          for (const [i, call] of c.served.entries()) expect(call.tx).toBe(transactions[i]?.tx);
          for (const call of c.calls) {
            expect(transactions.some((transaction) => transaction.tx === call.tx)).toBe(true);
          }
        },
        'transactions',
      );

      test(
        "a gate's refusal and a failure reading the facts roll the transaction back: it commits only when the answer is ok (header: any failure after step 3)",
        async (c) => {
          const inbound = inboundCall();
          expect((await c.call(inbound, 'changeAppointment', rawInput('changeAppointment', 'inbound'))).ok).toBe(false);
          const outbound = outboundCall();
          c.stubs.task(TASK, { purpose: 'reminder', allowTransfer: false });
          expect((await c.call(outbound, 'findOpenings', rawInput('findOpenings', 'outbound'))).ok).toBe(false);
          expect((await c.call(outbound, 'transferCall', rawInput('transferCall', 'outbound'))).ok).toBe(false);
          c.stubs.failState(new Error(DETAIL));
          c.stubs.verification(inbound.callId, { verified: ['pin'], subjectConfirmed: false });
          expect((await c.call(inbound, 'changeAppointment', rawInput('changeAppointment', 'inbound'))).ok).toBe(false);
          const transactions = await c.transactions();
          expect(transactions.map((transaction) => [transaction.orgId, transaction.outcome])).toEqual([
            [ORG_A, 'rolled_back'],
            [ORG_A, 'rolled_back'],
            [ORG_A, 'rolled_back'],
            [ORG_A, 'rolled_back'],
          ]);
          for (const call of c.calls) {
            expect(transactions.some((transaction) => transaction.tx === call.tx)).toBe(true);
          }
          expect(c.served).toEqual([]);
        },
        'transactions',
      );

      for (const [read, fail, calls] of FACT_READS) {
        test(
          `a DomainError ${read} throws rolls the call's transaction back, like any failure once it is open: it commits only when the answer is ok (header step 3)`,
          async (c) => {
            for (const code of CODES) {
              fail(c.stubs, new DomainError(code, DOMAIN_MESSAGES[code]));
              for (const [direction, name] of calls) {
                const ctx = callOf(direction);
                c.openGates(ctx);
                expect([code, name, await c.call(ctx, name, rawInput(name, direction))]).toEqual([
                  code,
                  name,
                  UNAVAILABLE,
                ]);
              }
            }
            const transactions = await c.transactions();
            expect(transactions.map((transaction) => [transaction.orgId, transaction.outcome])).toEqual(
              CODES.flatMap(() => calls.map(() => [ORG_A, 'rolled_back'])),
            );
            for (const call of c.calls) {
              expect(transactions.some((transaction) => transaction.tx === call.tx)).toBe(true);
            }
            expect(c.served).toEqual([]);
          },
          'transactions',
        );
      }

      test(
        'a tool the direction does not offer, a name that is no tool, and input the schema refuses open no transaction (header steps 1 to 3)',
        async (c) => {
          const inbound = inboundCall();
          const outbound = outboundCall();
          c.openGates(inbound);
          c.openGates(outbound);
          await c.call(inbound, 'setTaskOutcome', rawInput('setTaskOutcome', 'outbound'));
          await c.call(outbound, 'bookAppointment', rawInput('bookAppointment', 'inbound'));
          await c.call(inbound, 'cancelAllAppointments', {});
          await c.call(inbound, 'takeMessage', INVALID_INPUTS.takeMessage.input);
          await c.call(outbound, 'endCall', INVALID_INPUTS.endCall.input);
          expect(await c.transactions()).toEqual([]);
        },
        'transactions',
      );

      test(
        "a commit that fails is never answered ok: the answer is unavailable, with none of the failure's detail (10.3; Q25)",
        async (c) => {
          const ctx = inboundCall();
          c.openGates(ctx);
          await driverMethod(c.driver, 'failNextCommit')(new Error(DETAIL));
          const result = await c.call(ctx, 'bookAppointment', rawInput('bookAppointment', 'inbound'));
          expect(result).toEqual(UNAVAILABLE);
          expect(JSON.stringify(result)).not.toContain(DETAIL);
          expect(c.servedMethods).toEqual(['appointments.bookAppointment']);
          const transaction = only(await c.transactions(), 'transaction');
          expect(transaction.outcome).toBe('rolled_back');
          expect(await c.call(ctx, 'bookAppointment', rawInput('bookAppointment', 'inbound'))).toEqual({
            ok: true,
            output: OUTPUTS.bookAppointment,
          });
        },
        'transactions',
      );

      test(
        "a commit that throws a DomainError is unavailable too, never the error's code or words: only a DomainError the service throws keeps its code (header step 6; Q25)",
        async (c) => {
          const ctx = inboundCall();
          c.openGates(ctx);
          for (const code of CODES) {
            await driverMethod(c.driver, 'failNextCommit')(new DomainError(code, DOMAIN_MESSAGES[code]));
            const result = await c.call(ctx, 'bookAppointment', rawInput('bookAppointment', 'inbound'));
            expect([code, result]).toEqual([code, UNAVAILABLE]);
          }
          expect((await c.transactions()).map((transaction) => transaction.outcome)).toEqual(
            CODES.map(() => 'rolled_back'),
          );
          expect(c.servedMethods).toEqual(CODES.map(() => 'appointments.bookAppointment'));
        },
        'transactions',
      );
    });

    describe('7. The log (feature `log`; Q25)', () => {
      const logged: ReadonlyArray<readonly [string, () => unknown]> = [
        ['an Error', () => new Error(DETAIL)],
        ['a VendorError', () => new VendorError({ kind: 'timeout', adapter: 'db-fake', message: DETAIL })],
        ['a thrown string', () => DETAIL],
      ];
      for (const [label, failure] of logged) {
        test(
          `${label} the service throws is logged with its detail, while the model gets none (Q25)`,
          async (c) => {
            const ctx = outboundCall();
            c.openGates(ctx);
            const thrown = failure();
            c.stubs.throws('recordPreference', thrown);
            expect(await c.call(ctx, 'recordPreference', rawInput('recordPreference', 'outbound'))).toEqual(
              UNAVAILABLE,
            );
            const logged = await c.logged();
            expect(logged.some((entry) => carries(entry, thrown))).toBe(true);
          },
          'log',
        );
      }

      test(
        'a failure reading the facts is logged with its detail (Q25)',
        async (c) => {
          const ctx = outboundCall();
          c.openGates(ctx);
          const thrown = new Error(DETAIL);
          c.stubs.failTask(thrown);
          expect(await c.call(ctx, 'transferCall', rawInput('transferCall', 'outbound'))).toEqual(UNAVAILABLE);
          expect((await c.logged()).some((entry) => carries(entry, thrown))).toBe(true);
        },
        'log',
      );

      test(
        "an output that fails the tool's output schema is logged (Q25)",
        async (c) => {
          const ctx = inboundCall();
          c.openGates(ctx);
          expect(await c.logged()).toEqual([]);
          c.stubs.returns('takeMessage', INVALID_OUTPUTS.takeMessage);
          expect(await c.call(ctx, 'takeMessage', rawInput('takeMessage', 'inbound'))).toEqual(UNAVAILABLE);
          expect((await c.logged()).length).toBeGreaterThan(0);
        },
        'log',
      );

      for (const [read, fail, calls] of FACT_READS) {
        test(
          `a DomainError ${read} throws is logged on every call it fails, as every failure answered unavailable with the fixed message is (header step 3; Q25)`,
          async (c) => {
            const thrown = new DomainError('not_found', DOMAIN_MESSAGES.not_found);
            fail(c.stubs, thrown);
            const carrying = async (): Promise<number> =>
              (await c.logged()).filter((entry) => carries(entry, thrown)).length;
            for (const [direction, name] of calls) {
              const ctx = callOf(direction);
              c.openGates(ctx);
              const before = await carrying();
              expect(await c.call(ctx, name, rawInput(name, direction))).toEqual(UNAVAILABLE);
              expect([name, (await carrying()) > before]).toEqual([name, true]);
            }
          },
          'log',
        );
      }

      test(
        'a commit that fails is logged with its detail, whatever it threw, a DomainError included (header step 6; Q25)',
        async (c) => {
          const ctx = inboundCall();
          c.openGates(ctx);
          const failures: readonly Error[] = [new Error(DETAIL), new DomainError('conflict', DOMAIN_MESSAGES.conflict)];
          for (const failure of failures) {
            await driverMethod(c.driver, 'failNextCommit')(failure);
            expect(await c.call(ctx, 'takeMessage', rawInput('takeMessage', 'inbound'))).toEqual(UNAVAILABLE);
          }
          const logged = await c.logged();
          for (const failure of failures) {
            expect([failure.message, logged.some((entry) => carries(entry, failure))]).toEqual([failure.message, true]);
          }
        },
        ['transactions', 'log'],
      );
    });
  });
}

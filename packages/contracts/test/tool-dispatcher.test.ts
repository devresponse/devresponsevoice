// FakeToolDispatcher against its own contract suite (W1-TOOLS; 10.3; QUESTIONS.md Q25); unit tests of
// what every dispatcher shares (toolGate, toToolError, invalidToolInput, toolHandlers); and the fake's
// own behaviour and test controls, with FakeTransactionRunner's.

import { describe, expect, it } from '@devresponse/voice-testing';
import { z } from 'zod';
import type { CallContext, OrgTransaction } from '../src/common.ts';
import { DomainError } from '../src/domains/errors.ts';
import {
  invalidToolInput,
  TOOL_GATE_MESSAGES,
  TOOL_UNAVAILABLE_MESSAGE,
  type ToolGateFacts,
  type ToolHandlers,
  type ToolServices,
  toolGate,
  toolHandlers,
  toToolError,
} from '../src/domains/tool-dispatcher.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import { FakeToolDispatcher, FakeTransactionRunner } from '../src/fakes/tool-dispatcher.ts';
import { type ToolDispatcherDriver, toolDispatcherContract } from '../src/suites/tool-dispatcher.ts';
import {
  type OutboundPurpose,
  OutboundPurposeSchema,
  TOOL_NAMES,
  TOOLS,
  type ToolError,
  type ToolErrorCode,
  ToolErrorCodeSchema,
  ToolErrorSchema,
  type ToolInput,
  type ToolName,
  type ToolOutput,
  type VerifyCallerMethod,
} from '../src/tools.ts';
import { VendorError } from '../src/vendors/errors.ts';

toolDispatcherContract('FakeToolDispatcher', {
  create: (services) => {
    const transactions = new FakeTransactionRunner();
    const logged: unknown[] = [];
    const subject = new FakeToolDispatcher({
      services,
      inTransaction: transactions.inTransaction,
      log: (error) => {
        logged.push(error);
      },
    });
    const driver: ToolDispatcherDriver = {
      transactions: () => transactions.transactions,
      failNextCommit: (error) => transactions.failNextCommit(error),
      logged: () => logged,
    };
    return { subject, driver };
  },
});

// Fixtures -------------------------------------------------------------------------------------------

const ORG = 'org_dispatch_test';
const AT = new Date('2026-12-07T15:00:00Z');
const DETAIL = 'connection to the primary was reset (internal detail)';

function inbound(keypad = true): CallContext {
  return {
    orgId: ORG,
    agentId: 'agt_dispatch_test',
    callId: 'call_dispatch_test_in',
    direction: 'inbound',
    taskId: null,
    // Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md).
    phone: '+15145550171',
    keypad,
  };
}

function outbound(): CallContext {
  return {
    orgId: ORG,
    agentId: 'agt_dispatch_test',
    callId: 'call_dispatch_test_out',
    direction: 'outbound',
    taskId: 'task_dispatch_test',
    phone: '+15145550172',
  };
}

/** A parsed input for each tool; verifyCaller's is inbound's. */
const INPUTS: { readonly [N in ToolName]: ToolInput<N> } = {
  getOrgHours: {},
  getServices: {},
  searchKnowledge: { query: 'Are you open on Saturdays?' },
  takeMessage: { body: 'Please call me back about my order.', wants_callback: true },
  findOpenings: { service: 'Haircut', date_from: '2026-12-08' },
  bookAppointment: { service: 'Haircut', slot: 'slot_1', name: 'Jane Doe', mode: 'book' },
  findMyAppointment: {},
  verifyCaller: { method: 'text_code' },
  changeAppointment: { appointment_id: 'apt_1', action: 'cancel', mode: 'book' },
  recordPreference: { channel: 'voice', purpose: 'any', status: 'withdrawn', wording: 'Stop calling me.' },
  noteUnansweredQuestion: { question: 'Do you take walk-ins?' },
  transferCall: { target: 'Front desk' },
  endCall: { reason: 'caller said goodbye' },
  setTaskOutcome: { outcome: 'completed' },
};

/** A parsed input for the tool on the call: outbound, verifyCaller confirms the subject. */
function inputOf(name: ToolName, ctx: CallContext): ToolInput<ToolName> {
  if (name === 'verifyCaller' && ctx.direction === 'outbound') {
    return { method: 'confirm_subject', value: 'Yes, this is Jane Doe.' };
  }
  return INPUTS[name];
}

function facts(
  options: {
    verified?: VerifyCallerMethod[];
    subjectConfirmed?: boolean;
    task?: { purpose: OutboundPurpose; allowTransfer: boolean } | null;
  } = {},
): ToolGateFacts {
  return {
    verification: {
      verified: (options.verified ?? []).map((method) => ({ contactId: 'con_dispatch_test', method, at: AT })),
      subjectConfirmed: options.subjectConfirmed ?? false,
    },
    task: options.task ?? null,
  };
}

const OPEN_INBOUND = facts({ verified: ['text_code'] });
const OPEN_OUTBOUND = facts({
  verified: ['confirm_subject'],
  subjectConfirmed: true,
  task: { purpose: 'reschedule', allowTransfer: true },
});

function refused(code: ToolErrorCode, message: string): ToolError {
  return { error: { code, message } };
}

/** The service method each tool is documented to be served by (README rule 5; the services' JSDoc). */
const DOCUMENTED: { readonly [N in ToolName]: string } = {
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

type Answer = (...args: unknown[]) => unknown;

/** What the gates read on a call where nothing was verified and there is no task. */
const NOTHING_VERIFIED: Readonly<Record<string, Answer>> = {
  'verification.state': (_tx, callId) => ({
    callId,
    verified: [],
    subjectConfirmed: false,
    pending: null,
    attemptsLeft: 3,
  }),
  'tasks.get': () => null,
};

/**
 * Services whose every method records its call and answers what `answers` gives for it, or else
 * `{ answeredBy: '<service>.<method>' }`.
 */
function recordingServices(answers: Readonly<Record<string, Answer>> = {}): {
  services: ToolServices;
  calls: Array<{ method: string; args: unknown[] }>;
} {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const service = (name: string): object =>
    new Proxy(
      {},
      {
        get: (_target, key) => {
          const method = `${name}.${String(key)}`;
          return async (...args: unknown[]) => {
            calls.push({ method, args });
            const answer = answers[method];
            return answer === undefined ? { answeredBy: method } : answer(...args);
          };
        },
      },
    );
  const services = {
    knowledge: service('knowledge'),
    messages: service('messages'),
    appointments: service('appointments'),
    verification: service('verification'),
    consent: service('consent'),
    calls: service('calls'),
    tasks: service('tasks'),
  } as ToolServices;
  return { services, calls };
}

/** Runs one tool's handler, keeping its input and output types tied to the tool. */
function runHandler<N extends ToolName>(
  handlers: ToolHandlers,
  name: N,
  tx: OrgTransaction,
  ctx: CallContext,
  input: ToolInput<N>,
): Promise<ToolOutput<N>> {
  return handlers[name](tx, ctx, input);
}

// toolGate -------------------------------------------------------------------------------------------

describe('toolGate (10.3 availability; TOOLS)', () => {
  it('lets every tool its direction offers through once every gate is open', () => {
    for (const name of TOOL_NAMES) {
      if (TOOLS[name].inbound !== 'no') {
        expect([name, toolGate(inbound(), name, inputOf(name, inbound()), OPEN_INBOUND)]).toEqual([name, null]);
      }
      if (TOOLS[name].outbound !== 'no') {
        expect([name, toolGate(outbound(), name, inputOf(name, outbound()), OPEN_OUTBOUND)]).toEqual([name, null]);
      }
    }
  });

  it('1. refuses a tool its direction does not offer with not_allowed, whatever the facts say (10.3)', () => {
    const everything = facts({
      verified: ['pin', 'text_code', 'confirm_subject'],
      subjectConfirmed: true,
      task: { purpose: 'reschedule', allowTransfer: true },
    });
    expect(toolGate(inbound(), 'setTaskOutcome', INPUTS.setTaskOutcome, everything)).toEqual(
      refused('not_allowed', TOOL_GATE_MESSAGES.notOffered),
    );
    expect(toolGate(outbound(), 'bookAppointment', INPUTS.bookAppointment, everything)).toEqual(
      refused('not_allowed', TOOL_GATE_MESSAGES.notOffered),
    );
  });

  it("2. outbound, refuses findOpenings unless the call's task is a reschedule, including when it can't be read (10.3 reschedule tasks)", () => {
    for (const purpose of OutboundPurposeSchema.options) {
      const answer = toolGate(
        outbound(),
        'findOpenings',
        INPUTS.findOpenings,
        facts({ subjectConfirmed: true, task: { purpose, allowTransfer: true } }),
      );
      expect([purpose, answer]).toEqual([
        purpose,
        purpose === 'reschedule' ? null : refused('not_allowed', TOOL_GATE_MESSAGES.rescheduleOnly),
      ]);
    }
    expect(toolGate(outbound(), 'findOpenings', INPUTS.findOpenings, facts({ subjectConfirmed: true }))).toEqual(
      refused('not_allowed', TOOL_GATE_MESSAGES.rescheduleOnly),
    );
  });

  it("2. outbound, refuses transferCall unless the call's task allows transfers, including when it can't be read (10.3 if allowed; Q23)", () => {
    const transferNotAllowed = refused('not_allowed', TOOL_GATE_MESSAGES.transferNotAllowed);
    expect(
      toolGate(
        outbound(),
        'transferCall',
        INPUTS.transferCall,
        facts({ task: { purpose: 'callback', allowTransfer: false } }),
      ),
    ).toEqual(transferNotAllowed);
    expect(toolGate(outbound(), 'transferCall', INPUTS.transferCall, facts())).toEqual(transferNotAllowed);
    expect(
      toolGate(
        outbound(),
        'transferCall',
        INPUTS.transferCall,
        facts({ task: { purpose: 'callback', allowTransfer: true } }),
      ),
    ).toBeNull();
  });

  it('3. inbound, refuses changeAppointment until a contact was verified on the call by pin or text_code (IN-5)', () => {
    const notVerified = refused('not_verified', TOOL_GATE_MESSAGES.ownerNotVerified);
    const change = (gateFacts: ToolGateFacts) =>
      toolGate(inbound(), 'changeAppointment', INPUTS.changeAppointment, gateFacts);
    expect(change(facts())).toEqual(notVerified);
    expect(
      change(
        facts({
          verified: ['confirm_subject'],
          subjectConfirmed: true,
          task: { purpose: 'reschedule', allowTransfer: true },
        }),
      ),
    ).toEqual(notVerified);
    expect(change(facts({ verified: ['pin'] }))).toBeNull();
    expect(change(facts({ verified: ['text_code'] }))).toBeNull();
    expect(change(facts({ verified: ['confirm_subject', 'pin'] }))).toBeNull();
  });

  it("the identity refusal never forbids the opening's required notices: AI, recording, name, callback number and address (L-4; 9.2 Opening)", () => {
    const text = TOOL_GATE_MESSAGES.identityNotConfirmed;
    expect(text).not.toContain('say only');
    for (const notice of [
      'AI agent',
      'recorded',
      "organization's name",
      'callback number',
      'email or mailing address',
    ]) {
      expect([notice, text.includes(notice)]).toEqual([notice, true]);
    }
    expect(text).toContain('verifyCaller (confirm_subject)');
    expect(text).toContain('say nothing about why you are calling');
  });

  it('4. outbound, refuses the tools that need a confirmed identity until verifyCaller(confirm_subject) succeeded (OUT-6, 11.3; QUESTIONS.md Q21)', () => {
    const open = { purpose: 'reschedule', allowTransfer: true } as const;
    const gated = TOOL_NAMES.filter((name) => TOOLS[name].outboundNeedsIdentity);
    expect(gated).toEqual([
      'getOrgHours',
      'getServices',
      'searchKnowledge',
      'findOpenings',
      'findMyAppointment',
      'changeAppointment',
    ]);
    for (const name of gated) {
      expect(toolGate(outbound(), name, INPUTS[name], facts({ verified: ['pin', 'text_code'], task: open }))).toEqual(
        refused('not_verified', TOOL_GATE_MESSAGES.identityNotConfirmed),
      );
      expect(toolGate(outbound(), name, INPUTS[name], facts({ subjectConfirmed: true, task: open }))).toBeNull();
    }
    for (const name of TOOL_NAMES.filter(
      (tool) => TOOLS[tool].outbound !== 'no' && !TOOLS[tool].outboundNeedsIdentity,
    )) {
      expect([name, toolGate(outbound(), name, inputOf(name, outbound()), facts({ task: open }))]).toEqual([
        name,
        null,
      ]);
    }
  });

  it("5. refuses a verifyCaller method the call can't use: the direction's methods, and pin only with a keypad (VERIFY_CALLER_METHODS; 4.1)", () => {
    const methodNotForDirection = refused('not_allowed', TOOL_GATE_MESSAGES.methodNotForDirection);
    const pinWithoutKeypad = refused('not_allowed', TOOL_GATE_MESSAGES.pinWithoutKeypad);
    const cases: ReadonlyArray<readonly [CallContext, ToolInput<'verifyCaller'>, ToolError | null]> = [
      [inbound(true), { method: 'pin' }, null],
      [inbound(true), { method: 'text_code' }, null],
      [inbound(true), { method: 'confirm_subject', value: 'Yes, it is me.' }, methodNotForDirection],
      [inbound(false), { method: 'pin' }, pinWithoutKeypad],
      [inbound(false), { method: 'text_code', value: '482913' }, null],
      [inbound(false), { method: 'confirm_subject', value: 'Yes, it is me.' }, methodNotForDirection],
      [outbound(), { method: 'confirm_subject', value: 'Yes, it is me.' }, null],
      [outbound(), { method: 'pin' }, methodNotForDirection],
      [outbound(), { method: 'text_code' }, methodNotForDirection],
    ];
    for (const [ctx, input, answer] of cases) {
      const open = ctx.direction === 'inbound' ? OPEN_INBOUND : OPEN_OUTBOUND;
      expect([ctx.direction, input.method, toolGate(ctx, 'verifyCaller', input, open)]).toEqual([
        ctx.direction,
        input.method,
        answer,
      ]);
    }
  });

  it('applies the gates in order: on a task that is no reschedule, findOpenings is not_allowed before identity is checked', () => {
    expect(
      toolGate(
        outbound(),
        'findOpenings',
        INPUTS.findOpenings,
        facts({ task: { purpose: 'reminder', allowTransfer: true } }),
      ),
    ).toEqual(refused('not_allowed', TOOL_GATE_MESSAGES.rescheduleOnly));
    expect(toolGate(outbound(), 'findOpenings', INPUTS.findOpenings, facts())).toEqual(
      refused('not_allowed', TOOL_GATE_MESSAGES.rescheduleOnly),
    );
  });

  it("reads each direction's own facts: inbound ignores the task and the outbound identity, outbound ignores pin and text_code", () => {
    for (const name of TOOL_NAMES.filter((tool) => TOOLS[tool].inbound === 'yes')) {
      expect([name, toolGate(inbound(), name, inputOf(name, inbound()), facts())]).toEqual([name, null]);
    }
    expect(
      toolGate(
        outbound(),
        'changeAppointment',
        INPUTS.changeAppointment,
        facts({ verified: ['pin', 'text_code'], task: { purpose: 'reschedule', allowTransfer: true } }),
      ),
    ).toEqual(refused('not_verified', TOOL_GATE_MESSAGES.identityNotConfirmed));
  });

  it('answers ToolErrors the model can read', () => {
    for (const message of Object.values(TOOL_GATE_MESSAGES)) {
      expect(ToolErrorSchema.parse(refused('not_allowed', message))).toEqual(refused('not_allowed', message));
      expect(message.length).toBeGreaterThan(0);
    }
    expect(
      ToolErrorSchema.safeParse(toolGate(inbound(), 'setTaskOutcome', INPUTS.setTaskOutcome, facts())).success,
    ).toBe(true);
  });
});

// toToolError ----------------------------------------------------------------------------------------

describe('toToolError (Q25; README rule 6)', () => {
  it('keeps the code and message of a DomainError, for each code, and none of its cause', () => {
    for (const code of ToolErrorCodeSchema.options) {
      const message = `Refused with ${code}. Say so to the caller.`;
      const answer = toToolError(new DomainError(code, message, { cause: new Error(DETAIL) }));
      expect(answer).toEqual(refused(code, message));
      expect(ToolErrorSchema.parse(answer)).toEqual(answer);
    }
  });

  it('keeps the code and message of a subclass of DomainError', () => {
    class SlotTaken extends DomainError {
      constructor() {
        super('conflict', 'That slot was just taken. Search openings again.');
      }
    }
    expect(toToolError(new SlotTaken())).toEqual(
      refused('conflict', 'That slot was just taken. Search openings again.'),
    );
  });

  it('answers anything else unavailable with the fixed message, and none of its detail', () => {
    const failures: unknown[] = [
      new Error(DETAIL),
      new TypeError(DETAIL),
      new VendorError({ kind: 'not_found', adapter: 'search-fake', message: DETAIL, status: 404 }),
      Object.assign(new Error(DETAIL), { code: 'not_found' }),
      { name: 'DomainError', code: 'not_found', message: DETAIL },
      { error: { code: 'not_found', message: DETAIL } },
      DETAIL,
      undefined,
      null,
      404,
    ];
    for (const failure of failures) {
      const answer = toToolError(failure);
      expect(answer).toEqual(refused('unavailable', TOOL_UNAVAILABLE_MESSAGE));
      expect(JSON.stringify(answer)).not.toContain('internal detail');
    }
  });
});

// invalidToolInput -----------------------------------------------------------------------------------

describe('invalidToolInput (Q25: invalid_input with the schema issues)', () => {
  function zodError(schema: z.ZodType, input: unknown): z.ZodError {
    const result = schema.safeParse(input);
    if (result.success) throw new Error('expected the input to fail its schema');
    return result.error;
  }

  it("answers invalid_input with each issue as `path: message`, for a tool's own schema", () => {
    expect(invalidToolInput(zodError(TOOLS.takeMessage.input, { name: 'Jane Doe' }))).toEqual(
      refused('invalid_input', 'body: Invalid input: expected string, received undefined'),
    );
    expect(
      invalidToolInput(zodError(TOOLS.changeAppointment.input, { ...INPUTS.changeAppointment, action: 'reschedule' })),
    ).toEqual(refused('invalid_input', 'slot: a reschedule needs a slot'));
  });

  it('joins a nested path with dots', () => {
    const schema = z.strictObject({ items: z.array(z.strictObject({ name: z.string() })) });
    expect(invalidToolInput(zodError(schema, { items: [{ name: 'a' }, { name: 7 }] }))).toEqual(
      refused('invalid_input', 'items.1.name: Invalid input: expected string, received number'),
    );
  });

  it('gives an issue without a path as its message alone', () => {
    expect(invalidToolInput(zodError(TOOLS.findMyAppointment.input, { name: 'Jane Doe' }))).toEqual(
      refused('invalid_input', 'give both name and date, or neither'),
    );
    expect(invalidToolInput(zodError(TOOLS.getOrgHours.input, null))).toEqual(
      refused('invalid_input', 'Invalid input: expected object, received null'),
    );
  });

  it('joins several issues with semicolons, in the order the schema gives them', () => {
    expect(invalidToolInput(zodError(TOOLS.bookAppointment.input, { slot: 'slot_1', mode: 'now' }))).toEqual(
      refused(
        'invalid_input',
        'service: Invalid input: expected string, received undefined; name: Invalid input: expected string, received undefined; mode: Invalid option: expected one of "book"|"request"',
      ),
    );
  });

  it('says the input is not valid when the error holds no issue', () => {
    expect(invalidToolInput(new z.ZodError([]))).toEqual(refused('invalid_input', 'The input is not valid.'));
  });
});

// toolHandlers ---------------------------------------------------------------------------------------

describe('toolHandlers (README rule 5)', () => {
  it('has a handler for each of the 14 tools, and no other', () => {
    const { services } = recordingServices();
    expect(Object.keys(toolHandlers(services)).sort()).toEqual([...TOOL_NAMES].sort());
  });

  for (const name of TOOL_NAMES) {
    it(`${name} is served by ${DOCUMENTED[name]}, which gets the transaction, the call and the input, and whose output it answers`, async () => {
      const { services, calls } = recordingServices();
      const tx = fakeOrgTransaction(ORG);
      const ctx = TOOLS[name].inbound === 'no' ? outbound() : inbound();
      const input = inputOf(name, ctx);
      const output = await runHandler(toolHandlers(services), name, tx, ctx, input);
      expect(output).toEqual({ answeredBy: DOCUMENTED[name] });
      expect(calls).toEqual([{ method: DOCUMENTED[name], args: [tx, ctx, input] }]);
      const [call] = calls;
      expect(call?.args[0]).toBe(tx);
      expect(call?.args[1]).toBe(ctx);
      expect(call?.args[2]).toBe(input);
    });
  }
});

// FakeTransactionRunner ------------------------------------------------------------------------------

describe('FakeTransactionRunner', () => {
  it('runs work in a fresh transaction as the organization, commits it when the work resolves, and answers its result', async () => {
    const runner = new FakeTransactionRunner();
    let first: OrgTransaction | undefined;
    expect(
      await runner.inTransaction('org_x', async (tx) => {
        first = tx;
        expect(runner.transactions.map((record) => record.outcome)).toEqual(['open']);
        return 42;
      }),
    ).toBe(42);
    const second = await runner.inTransaction('org_y', async (tx) => tx);
    expect(first?.orgId).toBe('org_x');
    expect(second.orgId).toBe('org_y');
    expect(second).not.toBe(first);
    const records = runner.transactions;
    expect(records.map((record) => [record.orgId, record.outcome])).toEqual([
      ['org_x', 'committed'],
      ['org_y', 'committed'],
    ]);
    expect(records[0]?.tx).toBe(first);
    expect(records[1]?.tx).toBe(second);
  });

  it('rolls the transaction back and rethrows when the work throws', async () => {
    const runner = new FakeTransactionRunner();
    const failure = new Error(DETAIL);
    await expect(
      runner.inTransaction('org_x', async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(runner.transactions.map((record) => record.outcome)).toEqual(['rolled_back']);
  });

  it('fails the next commit only, after the work ran; a transaction that rolls back leaves the failure for the next commit', async () => {
    const runner = new FakeTransactionRunner();
    const commitFailure = new Error('serialization failure');
    runner.failNextCommit(commitFailure);
    await expect(
      runner.inTransaction('org_x', async () => {
        throw new Error('the work failed');
      }),
    ).rejects.toThrow('the work failed');
    let ran = false;
    await expect(
      runner.inTransaction('org_x', async () => {
        ran = true;
      }),
    ).rejects.toBe(commitFailure);
    expect(ran).toBe(true);
    expect(await runner.inTransaction('org_x', async () => 'done')).toBe('done');
    expect(runner.transactions.map((record) => record.outcome)).toEqual(['rolled_back', 'rolled_back', 'committed']);
    runner.failNextCommit();
    await expect(runner.inTransaction('org_x', async () => 'lost')).rejects.toThrow(/commit/);
  });

  it('gives copies of its records, and can be passed on its own', async () => {
    const runner = new FakeTransactionRunner();
    const { inTransaction } = runner;
    await inTransaction('org_x', async () => undefined);
    const records = runner.transactions;
    const [record] = records;
    if (record === undefined) throw new Error('expected a record');
    record.outcome = 'rolled_back';
    records.length = 0;
    expect(runner.transactions.map((each) => each.outcome)).toEqual(['committed']);
  });
});

// FakeToolDispatcher ---------------------------------------------------------------------------------

describe('FakeToolDispatcher', () => {
  it('works with its defaults: a FakeTransactionRunner of its own, and failures kept in `logged`', async () => {
    const { services, calls } = recordingServices({
      ...NOTHING_VERIFIED,
      'calls.endCall': () => ({ status: 'queued' }),
      'knowledge.searchKnowledge': () => {
        throw new Error(DETAIL);
      },
    });
    const fake = new FakeToolDispatcher({ services });
    expect(await fake.call(inbound(), 'endCall', { reason: ' caller said goodbye ' })).toEqual({
      ok: true,
      output: { status: 'queued' },
    });
    const served = calls.find((call) => call.method === 'calls.endCall');
    expect((served?.args[0] as OrgTransaction | undefined)?.orgId).toBe(ORG);
    expect(served?.args[2]).toEqual({ reason: 'caller said goodbye' });
    expect(await fake.call(inbound(), 'searchKnowledge', { query: 'Saturday?' })).toEqual({
      ok: false,
      error: refused('unavailable', TOOL_UNAVAILABLE_MESSAGE),
    });
    expect(fake.logged.map((entry) => (entry instanceof Error ? entry.message : entry))).toEqual([DETAIL]);
  });

  it("logs every exception it catches but a gate's refusal, the service's DomainErrors included, to `logged` and to its sink, as the value caught; never a tool not offered or invalid input", async () => {
    const domainError = new DomainError('conflict', 'That slot was just taken. Search openings again.');
    const outputFailure = { message_id: 'msg_1' };
    const { services } = recordingServices({
      ...NOTHING_VERIFIED,
      'appointments.bookAppointment': () => {
        throw domainError;
      },
      'messages.takeMessage': () => outputFailure,
    });
    const sink: unknown[] = [];
    const fake = new FakeToolDispatcher({
      services,
      log: (error) => {
        sink.push(error);
      },
    });
    await fake.call(inbound(), 'bookAppointment', INPUTS.bookAppointment);
    await fake.call(outbound(), 'transferCall', INPUTS.transferCall);
    await fake.call(inbound(), 'changeAppointment', INPUTS.changeAppointment);
    await fake.call(inbound(), 'setTaskOutcome', INPUTS.setTaskOutcome);
    await fake.call(inbound(), 'endCall', {});
    expect(fake.logged).toEqual([domainError]);
    expect((await fake.call(inbound(), 'takeMessage', INPUTS.takeMessage)).ok).toBe(false);
    const logged = fake.logged;
    expect(logged).toHaveLength(2);
    expect(logged[1]).toBeInstanceOf(z.ZodError);
    expect(sink).toEqual(logged);
    logged.length = 0;
    expect(fake.logged).toHaveLength(2);
  });

  it("doesn't fail the call when its log sink throws", async () => {
    const { services } = recordingServices({
      ...NOTHING_VERIFIED,
      'calls.endCall': () => {
        throw new Error(DETAIL);
      },
    });
    const fake = new FakeToolDispatcher({
      services,
      log: () => {
        throw new Error('the log sink is down');
      },
    });
    expect(await fake.call(inbound(), 'endCall', INPUTS.endCall)).toEqual({
      ok: false,
      error: refused('unavailable', TOOL_UNAVAILABLE_MESSAGE),
    });
    expect(fake.logged).toHaveLength(1);
  });

  it('answers a failed commit unavailable whatever it threw, a DomainError included, and logs it as the value caught (header step 6)', async () => {
    const { services } = recordingServices({ ...NOTHING_VERIFIED, 'calls.endCall': () => ({ status: 'queued' }) });
    const runner = new FakeTransactionRunner();
    const fake = new FakeToolDispatcher({ services, inTransaction: runner.inTransaction });
    const commitFailures = [new Error(DETAIL), new DomainError('conflict', 'The row changed. Try again.')];
    for (const commitFailure of commitFailures) {
      runner.failNextCommit(commitFailure);
      expect(await fake.call(inbound(), 'endCall', INPUTS.endCall)).toEqual({
        ok: false,
        error: refused('unavailable', TOOL_UNAVAILABLE_MESSAGE),
      });
    }
    expect(fake.logged).toEqual(commitFailures);
    expect(runner.transactions.map((record) => record.outcome)).toEqual(['rolled_back', 'rolled_back']);
  });

  it('answers a DomainError a read of the facts throws unavailable, never its code or words, and logs it as the value caught (header step 3)', async () => {
    const readFailure = new DomainError('not_found', 'No such call. Ask for the name and date.');
    const { services, calls } = recordingServices({
      'verification.state': () => {
        throw readFailure;
      },
    });
    const fake = new FakeToolDispatcher({ services });
    expect(await fake.call(inbound(), 'endCall', INPUTS.endCall)).toEqual({
      ok: false,
      error: refused('unavailable', TOOL_UNAVAILABLE_MESSAGE),
    });
    expect(fake.logged).toEqual([readFailure]);
    expect(calls.map((call) => call.method)).toEqual(['verification.state']);
  });

  it("answers a transaction that can't open unavailable whatever it threw, a DomainError included, logs it as the value caught, and runs nothing (header step 3)", async () => {
    const openFailures = [new Error(DETAIL), new DomainError('conflict', 'The row changed. Try again.')];
    let opening: Error | undefined;
    const { services, calls } = recordingServices(NOTHING_VERIFIED);
    const fake = new FakeToolDispatcher({
      services,
      inTransaction: async () => {
        throw opening;
      },
    });
    for (const failure of openFailures) {
      opening = failure;
      expect(await fake.call(inbound(), 'endCall', INPUTS.endCall)).toEqual({
        ok: false,
        error: refused('unavailable', TOOL_UNAVAILABLE_MESSAGE),
      });
    }
    expect(fake.logged).toEqual(openFailures);
    expect(calls).toEqual([]);
  });

  it("reads the call's verification for every tool, and its task on outbound calls only (header step 3)", async () => {
    const { services, calls } = recordingServices(NOTHING_VERIFIED);
    const fake = new FakeToolDispatcher({ services });
    await fake.call(inbound(), 'getOrgHours', {});
    expect(calls.map((call) => [call.method, call.args.slice(1)])).toEqual([
      ['verification.state', ['call_dispatch_test_in']],
      ['knowledge.getOrgHours', [inbound(), {}]],
    ]);
    calls.length = 0;
    await fake.call(outbound(), 'endCall', INPUTS.endCall);
    expect(calls.map((call) => [call.method, call.args.slice(1)])).toEqual([
      ['verification.state', ['call_dispatch_test_out']],
      ['tasks.get', ['task_dispatch_test']],
      ['calls.endCall', [outbound(), INPUTS.endCall]],
    ]);
  });

  it('never rejects, even for a context that is no CallContext: the failure is logged and answered unavailable', async () => {
    const { services, calls } = recordingServices(NOTHING_VERIFIED);
    const fake = new FakeToolDispatcher({ services });
    expect(await fake.call(undefined as unknown as CallContext, 'endCall', INPUTS.endCall)).toEqual({
      ok: false,
      error: refused('unavailable', TOOL_UNAVAILABLE_MESSAGE),
    });
    expect(fake.logged[0]).toBeInstanceOf(TypeError);
    expect(calls).toEqual([]);
  });
});

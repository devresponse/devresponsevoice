// FakeMessageService against its own contract suite (W1-APPT; 10.3 takeMessage; QUESTIONS.md Q18),
// and the fake's own behaviour: it stores the message before asking for the callback task, removes it
// again when the TaskService fails, records safety-net voicemails (Q266), and seeds messages in any
// state. Then the wording of a voicemail's message body (voicemailMessageBody). The TaskService
// here is a stub that only makes callback tasks, deciding as TaskService.createCallback does whether
// one runs on its own: MessageService needs nothing else from it, and it keeps these tests apart from
// W2-TASK's FakeTaskService.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { CallContext, E164, OrgId, OrgTransaction } from '../src/common.ts';
import { DomainError } from '../src/domains/errors.ts';
import { type MessageService, voicemailMessageBody } from '../src/domains/messages.ts';
import type { MayCallStandingReason } from '../src/domains/rules.ts';
import type {
  CallbackTaskInput,
  CallbackTaskResult,
  CallTask,
  CallTaskCreateResult,
  CallTaskErasure,
  CallTaskStart,
  TaskService,
} from '../src/domains/tasks.ts';
import { FakeMessageService } from '../src/fakes/messages.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import {
  type MessageCallbackRequest,
  type MessageServiceDriver,
  messageServiceContract,
} from '../src/suites/messages.ts';
import { TakeMessageOutputSchema, type ToolOkOutput } from '../src/tools.ts';

/** A clock a test moves by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-04T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  advance(seconds: number): void {
    this.#ms += seconds * 1000;
  }
}

/**
 * TaskServiceOptions.callbackDelaySeconds as QUESTIONS.md Q111 reads it (900 s), in milliseconds, for
 * the stub's tasks.
 */
const CALLBACK_DELAY_MS = 900_000;

/**
 * A TaskService that only makes callback tasks (TaskService.createCallback; QUESTIONS.md Q18). Like
 * W2-TASK's, the task runs on its own (`scheduled`, `automatic`) when the organization's auto-callback
 * is on and no standing check stops calls to the number, and is otherwise `held` for staff
 * (`staff_will_call`); it refuses a message that doesn't exist, which it reads through the
 * MessageService it is attached to. Every other method rejects: MessageService never calls them.
 */
class CallbackTaskStub implements TaskService {
  /** The service whose messages are the tasks' subjects; attached after both are made. */
  messages: MessageService | null = null;
  readonly #now: () => Date;
  #nextId = 1;
  readonly #autoCallback = new Map<OrgId, boolean>();
  readonly #refusals = new Map<OrgId, Map<E164, MayCallStandingReason>>();
  readonly #requests = new Map<OrgId, MessageCallbackRequest[]>();
  readonly #failures: Error[] = [];
  readonly #failing = new Set<OrgId>();

  constructor(now: () => Date) {
    this.#now = now;
  }

  /** The organization's auto-callback (`orgs.auto_callback`); on until set (8: "default on"). */
  setAutoCallback(orgId: OrgId, on: boolean): void {
    this.#autoCallback.set(orgId, on);
  }

  /** From now on, mayCall's standing checks answer `reason` for calls to the number in the organization (11.2 steps 1 to 4). */
  refuseCallsTo(orgId: OrgId, phone: E164, reason: MayCallStandingReason): void {
    const refusals = this.#refusals.get(orgId) ?? new Map<E164, MayCallStandingReason>();
    refusals.set(phone, reason);
    this.#refusals.set(orgId, refusals);
  }

  /** The callbacks asked for in the organization, oldest first, with the answers. Copies. */
  requests(orgId: OrgId): MessageCallbackRequest[] {
    return structuredClone(this.#requests.get(orgId) ?? []);
  }

  /** The next createCallback throws `error`, as a lost database connection would. */
  failNext(error: Error): void {
    this.#failures.push(error);
  }

  /** The organization's next createCallback throws, once (MessageServiceDriver.failNextCallback). */
  failNextIn(orgId: OrgId): void {
    this.#failing.add(orgId);
  }

  async createCallback(tx: OrgTransaction, input: CallbackTaskInput): Promise<CallbackTaskResult> {
    const failure = this.#failures.shift();
    if (failure !== undefined) throw failure;
    if (this.#failing.delete(tx.orgId)) throw new Error('the call_tasks table could not be read');
    if (this.messages !== null && (await this.messages.get(tx, input.messageId)) === null) {
      throw new DomainError('not_found', 'There is no such message.');
    }
    const automatic =
      (this.#autoCallback.get(tx.orgId) ?? true) && this.#refusals.get(tx.orgId)?.has(input.phone) !== true;
    const callback = automatic ? 'automatic' : 'staff_will_call';
    const createdAt = this.#now();
    const notBefore = new Date(createdAt.getTime() + CALLBACK_DELAY_MS);
    const task: CallTask = {
      id: `task_${this.#nextId}`,
      contactId: `con_${this.#nextId}`,
      phone: input.phone,
      purpose: 'callback',
      goal: input.goal,
      subject: { kind: 'message', id: input.messageId },
      campaignId: null,
      notBefore,
      notAfter: null,
      allowTransfer: false,
      status: automatic ? 'scheduled' : 'held',
      attempts: 0,
      routeFailures: 0,
      nextAttemptAt: automatic ? notBefore : null,
      lastAttemptAt: null,
      lastAttemptOutcome: null,
      lastCallId: null,
      lastReason: null,
      agentOutcome: null,
      note: null,
      outcome: null,
      createdAt,
    };
    this.#nextId += 1;
    const requests = this.#requests.get(tx.orgId) ?? [];
    requests.push({ input: structuredClone(input), taskId: task.id, callback });
    this.#requests.set(tx.orgId, requests);
    return { task, callback };
  }

  create(): Promise<CallTaskCreateResult> {
    return unused('create');
  }

  get(): Promise<CallTask | null> {
    return unused('get');
  }

  listOpenForNumber(): Promise<CallTask[]> {
    return unused('listOpenForNumber');
  }

  setOutcome(): Promise<ToolOkOutput> {
    return unused('setOutcome');
  }

  startAttempt(): Promise<CallTaskStart> {
    return unused('startAttempt');
  }

  finishAttempt(): Promise<CallTask> {
    return unused('finishAttempt');
  }

  eraseContact(): Promise<CallTaskErasure> {
    return unused('eraseContact');
  }
}

function unused(method: string): Promise<never> {
  return Promise.reject(new Error(`MessageService never calls TaskService.${method}`));
}

/** A FakeMessageService and its attached stub, on one clock. */
function messageService(clock = new ManualClock()): { service: FakeMessageService; tasks: CallbackTaskStub } {
  const tasks = new CallbackTaskStub(clock.now);
  const service = new FakeMessageService({ tasks, now: clock.now });
  tasks.messages = service;
  return { service, tasks };
}

messageServiceContract('FakeMessageService', {
  create: () => {
    const { service, tasks } = messageService();
    const driver: MessageServiceDriver = {
      inTransaction: (orgId, work) => work(fakeOrgTransaction(orgId)),
      setAutoCallback: async (orgId, on) => tasks.setAutoCallback(orgId, on),
      refuseCallsTo: async (orgId, phone, reason) => tasks.refuseCallsTo(orgId, phone, reason),
      callbackRequests: async (orgId) => tasks.requests(orgId),
      failNextCallback: async (orgId) => tasks.failNextIn(orgId),
      reportedCallbackFailures: async (orgId) => service.callbackFailures(orgId).map((failure) => failure.error),
    };
    return { subject: service, driver };
  },
});

// The fake's own behaviour and test controls ------------------------------------------------------------

const ORG = 'org_a';
const CALLER: E164 = '+15145550101';

function inboundCall(orgId: OrgId, phone: E164 | null = CALLER): CallContext {
  return { orgId, agentId: 'agt_1', callId: 'call_1', direction: 'inbound', taskId: null, phone, keypad: true };
}

describe('FakeMessageService', () => {
  it("stores the message before asking for its callback task, so the task's subject exists (11.1; QUESTIONS.md Q18)", async () => {
    const { service, tasks } = messageService();
    const output = TakeMessageOutputSchema.parse(
      await service.takeMessage(fakeOrgTransaction(ORG), inboundCall(ORG), {
        body: 'Please call me back.',
        wants_callback: true,
      }),
    );
    expect(output.callback).toBe('automatic');
    expect(tasks.requests(ORG).map((request) => request.input.messageId)).toEqual([output.message_id]);
  });

  it("quotes the message in the callback task's goal (10.4 goal)", async () => {
    const { service, tasks } = messageService();
    await service.takeMessage(fakeOrgTransaction(ORG), inboundCall(ORG), {
      body: 'Is my order ready?',
      wants_callback: true,
    });
    const [request] = tasks.requests(ORG);
    expect(request?.input.goal).toContain('Is my order ready?');
  });

  it("keeps the message when the callback task can't be made, whatever createCallback throws (QUESTIONS.md Q234)", async () => {
    const { service, tasks } = messageService();
    for (const error of [new Error('connection lost'), new DomainError('not_found', 'There is no such message.')]) {
      tasks.failNext(error);
      const output = await service.takeMessage(fakeOrgTransaction(ORG), inboundCall(ORG), {
        body: 'Please call me back.',
        wants_callback: true,
      });
      expect(output).toMatchObject({ callback: 'not_arranged', callback_task_id: null });
    }
    expect(service.messagesOf(ORG).map((message) => [message.body, message.callback, message.callbackTaskId])).toEqual([
      ['Please call me back.', 'not_arranged', null],
      ['Please call me back.', 'not_arranged', null],
    ]);
    expect(tasks.requests(ORG)).toEqual([]);
  });

  it('reports every error its catch-all caught, as thrown and with the message kept, and none when callbacks are made (QUESTIONS.md Q234)', async () => {
    const { service, tasks } = messageService();
    const input = { body: 'Please call me back.', wants_callback: true };
    const made = await service.takeMessage(fakeOrgTransaction(ORG), inboundCall(ORG), input);
    expect(made.callback).toBe('automatic');
    expect(service.callbackFailures(ORG)).toEqual([]);
    // A programmer's error, such as a stub wired wrongly, is caught like any other, so it must show here.
    const errors = [new Error('connection lost'), new TypeError('tasks.createCallback is not a function')];
    const kept: string[] = [];
    for (const error of errors) {
      tasks.failNext(error);
      kept.push((await service.takeMessage(fakeOrgTransaction(ORG), inboundCall(ORG), input)).message_id);
    }
    const failures = service.callbackFailures(ORG);
    expect(failures.map((failure) => failure.messageId)).toEqual(kept);
    expect(failures[0]?.error).toBe(errors[0]);
    expect(failures[1]?.error).toBe(errors[1]);
    expect(service.callbackFailures('org_b')).toEqual([]);
  });

  it('gives message IDs from a counter and stamps each message with its clock', async () => {
    const clock = new ManualClock();
    const { service } = messageService(clock);
    const tx = fakeOrgTransaction(ORG);
    const first = await service.takeMessage(tx, inboundCall(ORG), { body: 'First.' });
    clock.advance(60);
    const second = await service.takeMessage(tx, inboundCall(ORG), { body: 'Second.' });
    expect([first.message_id, second.message_id]).toEqual(['msg_1', 'msg_2']);
    expect(service.messagesOf(ORG).map((message) => message.createdAt.toISOString())).toEqual([
      '2026-12-04T15:00:00.000Z',
      '2026-12-04T15:01:00.000Z',
    ]);
  });

  it('runs by default on a clock stopped at 2026-01-01T00:00:00Z, so message times are the same on every run (README "Fakes")', async () => {
    const service = new FakeMessageService({ tasks: new CallbackTaskStub(new ManualClock().now) });
    await service.takeMessage(fakeOrgTransaction(ORG), inboundCall(ORG), { body: 'Taken on a call.' });
    service.seedMessage(ORG, { from: CALLER, body: 'Voicemail: please call me about Saturday.' });
    expect(service.messagesOf(ORG).map((message) => message.createdAt.toISOString())).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ]);
  });

  it('records a voicemail with the next ID, stamped with the time the carrier recorded it, not its own clock (IN-10; QUESTIONS.md Q266)', async () => {
    const clock = new ManualClock();
    const { service, tasks } = messageService(clock);
    const tx = fakeOrgTransaction(ORG);
    await service.takeMessage(tx, inboundCall(ORG), { body: 'Taken on a call.' });
    const receivedAt = new Date('2026-12-04T09:12:00Z');
    const record = await service.recordVoicemail(tx, { from: CALLER, receivedAt, durationSeconds: 75 });
    expect(record).toMatchObject({
      id: 'msg_2',
      source: 'voicemail',
      callId: null,
      callbackNumber: CALLER,
      body: 'The caller left a voicemail of 1 minute 15 seconds while the agent could not take the call.',
      createdAt: receivedAt,
    });
    expect(service.messagesOf(ORG).map((message) => message.source)).toEqual(['call', 'voicemail']);
    expect(tasks.requests(ORG)).toEqual([]);
    // The record answered is a copy.
    record.body = 'Changed.';
    expect((await service.get(tx, 'msg_2'))?.body).not.toBe('Changed.');
  });

  it('stores nothing when recordVoicemail refuses its input (QUESTIONS.md Q266)', async () => {
    const { service } = messageService();
    const tx = fakeOrgTransaction(ORG);
    const receivedAt = new Date('2026-12-04T09:12:00Z');
    await expect(service.recordVoicemail(tx, { from: '5145550101', receivedAt, durationSeconds: 3 })).rejects.toThrow(
      TypeError,
    );
    await expect(service.recordVoicemail(tx, { from: CALLER, receivedAt, durationSeconds: -3 })).rejects.toThrow(
      RangeError,
    );
    expect(service.messagesOf(ORG)).toEqual([]);
  });

  it('seeds a safety-net voicemail, which has no call (IN-10)', async () => {
    const { service } = messageService();
    const seeded = service.seedMessage(ORG, { from: CALLER, body: 'Voicemail: please call me about Saturday.' });
    expect(seeded).toMatchObject({
      source: 'voicemail',
      callId: null,
      from: CALLER,
      callbackNumber: CALLER,
      urgent: false,
      callback: 'not_requested',
      callbackTaskId: null,
    });
    expect(await service.get(fakeOrgTransaction(ORG), seeded.id)).toEqual(seeded);
    expect(await service.get(fakeOrgTransaction('org_b'), seeded.id)).toBeNull();
    expect(service.seedMessage(ORG, { callId: 'call_1', body: 'Taken on a call.' }).source).toBe('call');
    // A call's message whose call was deleted since: no call, but taken on one (Q266).
    expect(service.seedMessage(ORG, { source: 'call', body: 'Its call is gone.' })).toMatchObject({
      source: 'call',
      callId: null,
    });
  });

  it("refuses to seed a message whose callback task doesn't match its callback, or with a bad number or no body (QUESTIONS.md Q18)", () => {
    const { service } = messageService();
    expect(() => service.seedMessage(ORG, { body: 'Hello.', callback: 'automatic' })).toThrow(TypeError);
    expect(() => service.seedMessage(ORG, { body: 'Hello.', callback: 'staff_will_call' })).toThrow(TypeError);
    expect(() => service.seedMessage(ORG, { body: 'Hello.', callbackTaskId: 'task_9' })).toThrow(TypeError);
    expect(() =>
      service.seedMessage(ORG, { body: 'Hello.', callback: 'not_possible', callbackTaskId: 'task_9' }),
    ).toThrow(TypeError);
    expect(() => service.seedMessage(ORG, { body: 'Hello.', from: '5145550101' })).toThrow(TypeError);
    expect(() => service.seedMessage(ORG, { body: '  ' })).toThrow(TypeError);
    expect(() => service.seedMessage(ORG, { body: 'Hello.', source: 'voicemail', callId: 'call_1' })).toThrow(
      TypeError,
    );
    expect(service.messagesOf(ORG)).toEqual([]);
    expect(
      service.seedMessage(ORG, { body: 'Hello.', callback: 'staff_will_call', callbackTaskId: 'task_9' }),
    ).toMatchObject({ callback: 'staff_will_call', callbackTaskId: 'task_9' });
  });

  it('returns copies, so a test changing what it read changes nothing stored', async () => {
    const { service } = messageService();
    const tx = fakeOrgTransaction(ORG);
    const { message_id } = await service.takeMessage(tx, inboundCall(ORG), { body: 'Original.' });
    const [listed] = service.messagesOf(ORG);
    if (listed !== undefined) listed.body = 'Changed.';
    const read = await service.get(tx, message_id);
    if (read !== null) read.body = 'Changed.';
    expect((await service.get(tx, message_id))?.body).toBe('Original.');
  });

  it('throws a TypeError for a call context of another organization than the transaction (QUESTIONS.md Q24)', async () => {
    const { service } = messageService();
    await expect(
      service.takeMessage(fakeOrgTransaction('org_b'), inboundCall(ORG), { body: 'Hello.' }),
    ).rejects.toThrow(TypeError);
    expect(service.messagesOf('org_b')).toEqual([]);
  });
});

describe('voicemailMessageBody (IN-10; QUESTIONS.md Q266)', () => {
  it('says a voicemail was left and how long it is, in seconds, minutes, or both', () => {
    const tail = 'while the agent could not take the call.';
    expect(voicemailMessageBody(42)).toBe(`The caller left a voicemail of 42 seconds ${tail}`);
    expect(voicemailMessageBody(1)).toBe(`The caller left a voicemail of 1 second ${tail}`);
    expect(voicemailMessageBody(0)).toBe(`The caller left a voicemail of 0 seconds ${tail}`);
    expect(voicemailMessageBody(60)).toBe(`The caller left a voicemail of 1 minute ${tail}`);
    expect(voicemailMessageBody(61)).toBe(`The caller left a voicemail of 1 minute 1 second ${tail}`);
    expect(voicemailMessageBody(125)).toBe(`The caller left a voicemail of 2 minutes 5 seconds ${tail}`);
    expect(voicemailMessageBody(600)).toBe(`The caller left a voicemail of 10 minutes ${tail}`);
  });

  it('leaves the length out when the carrier gave none', () => {
    expect(voicemailMessageBody(null)).toBe('The caller left a voicemail while the agent could not take the call.');
  });

  it("throws a RangeError for a length that isn't a whole number of seconds, 0 or more", () => {
    for (const seconds of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => voicemailMessageBody(seconds)).toThrow(RangeError);
    }
  });
});

// The MessageService contract (W1-APPT; 10.3 takeMessage; IN-3; IN-10; OUT-8; QUESTIONS.md Q18, Q266). W1-APPT's
// messages pass it against their test database, and so does FakeMessageService. The service reaches
// call tasks only through the TaskService it was given (20.5 W1-APPT), and that TaskService decides
// whether a callback runs on its own (TaskService.createCallback). So the driver sets what the
// TaskService reads, the organization's auto-callback and mayCall's standing checks for a number, and
// reads back what the service asked it and what it answered. Every call runs in a transaction the
// driver opens as the organization (TransactionDriver), and every output is checked with takeMessage's
// output schema (10.3). recordVoicemail, which turns a safety-net voicemail into a message (IN-10), is
// checked through what it answers and what `get` reads back.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { CallContext, CallId, CallTaskId, E164, MessageId, OrgId } from '../common.ts';
import {
  type MessageRecord,
  type MessageService,
  type VoicemailMessageInput,
  voicemailMessageBody,
} from '../domains/messages.ts';
import type { MayCallStandingReason } from '../domains/rules.ts';
import type { CallbackTaskInput, CallbackTaskResult } from '../domains/tasks.ts';
import { type TakeMessageInput, type TakeMessageOutput, TakeMessageOutputSchema } from '../tools.ts';
import type { CreateInstance, SuiteInstance, TransactionDriver } from './instance.ts';

/** A callback task the service asked its TaskService for (TaskService.createCallback; OUT-8, QUESTIONS.md Q18). */
export interface MessageCallbackRequest {
  /** What the service asked for. */
  input: CallbackTaskInput;
  /** The task the TaskService made for it. */
  taskId: CallTaskId;
  /** What the TaskService answered: `automatic` when the task runs on its own, `staff_will_call` when it is held for staff. */
  callback: CallbackTaskResult['callback'];
}

/** What the suite needs beyond the interface, bound to one service and the TaskService it was given. */
export interface MessageServiceDriver extends TransactionDriver {
  /**
   * Sets the organization's auto-callback (8 `orgs.auto_callback`, on by default; OUT-8: "owners can
   * turn it off"), as the service's TaskService reads it when it makes a callback task
   * (TaskService.createCallback; QUESTIONS.md Q18). The suite sets it before every callback it asks for.
   */
  setAutoCallback(orgId: OrgId, on: boolean): Promise<void>;
  /**
   * From now on, mayCall's standing checks (11.2 steps 1 to 4; MayCallStandingReasonSchema) answer
   * `reason` for calls to the number in the organization, as the service's TaskService reads them when
   * it makes a callback task: the number is on the do-not-call list (`do_not_call`), outbound is off
   * (`outbound_disabled`), and so on. The TaskService then holds the task for staff (QUESTIONS.md Q18).
   */
  refuseCallsTo(orgId: OrgId, phone: E164, reason: MayCallStandingReason): Promise<void>;
  /** The callback tasks the service asked its TaskService for in the organization, oldest first, with its answers. */
  callbackRequests(orgId: OrgId): Promise<MessageCallbackRequest[]>;
  /**
   * Makes the service's TaskService fail the next createCallback in the organization, once, with an
   * error that isn't a DomainError, as a lost connection or a table that can't be read would
   * (MessageService.takeMessage; QUESTIONS.md Q234). A failed createCallback isn't listed by
   * `callbackRequests`.
   */
  failNextCallback(orgId: OrgId): Promise<void>;
  /**
   * The createCallback errors the service caught and reported in the organization, oldest first, as
   * thrown: read from wherever the service reports them, such as the test's logger or error tracker.
   * A service that swallows the error fails the suite (MessageService.takeMessage; QUESTIONS.md Q234).
   */
  reportedCallbackFailures(orgId: OrgId): Promise<unknown[]>;
  /**
   * Optional hook: makes the call in `ctx` exist for its organization, agent and number (8 `calls`),
   * for an implementation whose tables need the call before a message can name it. The suite calls it
   * before each takeMessage, so a call may be started more than once: later starts change nothing.
   */
  startCall?(ctx: CallContext): Promise<void>;
  /** Optional hook: makes the text chat's conversation exist for the organization, as startCall does a call. */
  startConversation?(orgId: OrgId, conversationId: string): Promise<void>;
}

/** How messageServiceContract reaches the service under test. */
export interface MessageServiceContractOptions {
  /**
   * A fresh service with no messages, and its driver, for each test; `dispose` runs after the test. Its
   * TaskService has made no task, and no standing check stops calls to any number.
   */
  create: CreateInstance<MessageService, MessageServiceDriver>;
}

type Instance = SuiteInstance<MessageService, MessageServiceDriver>;

const ORG_A = 'org_a';
const ORG_B = 'org_b';

// Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md).
const CALLER: E164 = '+15145550101';
const OTHER_NUMBER: E164 = '+15145550102';
const CALLEE: E164 = '+15145550103';

export function messageServiceContract(subject: string, options: MessageServiceContractOptions): void {
  /** One test with a fresh instance, disposed of after it. */
  const test = (title: string, body: (instance: Instance) => Promise<void>): void => {
    it(title, async () => {
      const instance = await options.create();
      try {
        await body(instance);
      } finally {
        await instance.dispose?.();
      }
    });
  };

  describe(`MessageService contract: ${subject}`, () => {
    test("takeMessage stores the message with the call, the caller's number and what they said (10.3 takeMessage; IN-3)", async (instance) => {
      const ctx = inbound(ORG_A, 'call_a1', CALLER);
      const output = await take(instance, ctx, {
        name: 'Jane Doe',
        body: 'Please send the November invoice again.',
        urgent: true,
      });
      const message = await read(instance, ORG_A, output.message_id);
      expect(message).toMatchObject({
        id: output.message_id,
        source: 'call',
        callId: 'call_a1',
        from: CALLER,
        name: 'Jane Doe',
        callbackNumber: CALLER,
        body: 'Please send the November invoice again.',
        urgent: true,
      });
      expect(message?.createdAt).toBeInstanceOf(Date);
    });

    test('urgent is false and the name null when the caller gave neither (10.3 takeMessage)', async (instance) => {
      const output = await take(instance, inbound(ORG_A, 'call_a1', CALLER), {
        body: 'Is the shop open on Boxing Day?',
      });
      expect(await read(instance, ORG_A, output.message_id)).toMatchObject({ name: null, urgent: false });
    });

    test('without wants_callback the callback is not_requested and no task is made (QUESTIONS.md Q18)', async (instance) => {
      const ctx = inbound(ORG_A, 'call_a1', CALLER);
      await instance.driver.setAutoCallback(ORG_A, true);
      const omitted = await take(instance, ctx, { body: 'I will be ten minutes late.' });
      const declined = await take(instance, ctx, { body: 'No need to call me back.', wants_callback: false });
      for (const output of [omitted, declined]) {
        expect(output).toMatchObject({ callback: 'not_requested', callback_task_id: null });
        expect(await read(instance, ORG_A, output.message_id)).toMatchObject({
          callback: 'not_requested',
          callbackTaskId: null,
        });
      }
      expect(await instance.driver.callbackRequests(ORG_A)).toEqual([]);
    });

    test('a callback asked for, with auto-callback on and no standing check stopping calls to the number, is automatic: a task for the message, its number and the name given (OUT-8; 10.3 takeMessage; QUESTIONS.md Q18)', async (instance) => {
      await instance.driver.setAutoCallback(ORG_A, true);
      const output = await take(instance, inbound(ORG_A, 'call_a1', CALLER), {
        name: 'Jane Doe',
        body: 'Please call me about my order.',
        wants_callback: true,
      });
      const request = only(await instance.driver.callbackRequests(ORG_A), 'callback request');
      expect(request.input).toMatchObject({ messageId: output.message_id, phone: CALLER, name: 'Jane Doe' });
      expect(request.input.goal.trim().length).toBeGreaterThan(0);
      expect(request.callback).toBe('automatic');
      expect(output).toEqual({
        message_id: output.message_id,
        callback: 'automatic',
        callback_task_id: request.taskId,
      });
      expect(await read(instance, ORG_A, output.message_id)).toMatchObject({
        callback: 'automatic',
        callbackTaskId: request.taskId,
      });
    });

    test('with auto-callback off, the callback is staff_will_call: the task is made and held for staff (OUT-8: "owners can turn it off"; QUESTIONS.md Q18)', async (instance) => {
      await instance.driver.setAutoCallback(ORG_A, false);
      const output = await take(instance, inbound(ORG_A, 'call_a1', CALLER), {
        body: 'Call me about the quote.',
        wants_callback: true,
      });
      const request = only(await instance.driver.callbackRequests(ORG_A), 'callback request');
      expect(request.input).toMatchObject({ messageId: output.message_id, phone: CALLER, name: null });
      expect(request.callback).toBe('staff_will_call');
      expect(output).toEqual({
        message_id: output.message_id,
        callback: 'staff_will_call',
        callback_task_id: request.taskId,
      });
      expect(await read(instance, ORG_A, output.message_id)).toMatchObject({
        callback: 'staff_will_call',
        callbackTaskId: request.taskId,
      });
    });

    test('with auto-callback on, a standing check that stops calls to the number makes the callback staff_will_call: the task is still made and held for staff, never automatic, and the callback is never not_possible (QUESTIONS.md Q18; 11.2 steps 1 to 4)', async (instance) => {
      await instance.driver.setAutoCallback(ORG_A, true);
      const stopped: Array<{ phone: E164; reason: MayCallStandingReason }> = [
        { phone: CALLER, reason: 'do_not_call' },
        { phone: OTHER_NUMBER, reason: 'outbound_disabled' },
      ];
      for (const [index, { phone, reason }] of stopped.entries()) {
        await instance.driver.refuseCallsTo(ORG_A, phone, reason);
        const output = await take(instance, inbound(ORG_A, `call_a${index + 1}`, phone), {
          body: 'Please call me back today.',
          wants_callback: true,
        });
        const request = (await instance.driver.callbackRequests(ORG_A))[index];
        expect(request?.input).toMatchObject({ messageId: output.message_id, phone });
        expect(request?.callback).toBe('staff_will_call');
        expect(output).toEqual({
          message_id: output.message_id,
          callback: 'staff_will_call',
          callback_task_id: request?.taskId,
        });
        expect(await read(instance, ORG_A, output.message_id)).toMatchObject({
          callbackNumber: phone,
          callback: 'staff_will_call',
          callbackTaskId: request?.taskId,
        });
      }
      expect(await instance.driver.callbackRequests(ORG_A)).toHaveLength(stopped.length);
    });

    test("callback_number, when given, is the number to call back, and the one the standing checks are for: the caller's own number on the do-not-call list doesn't hold it (10.3 takeMessage; QUESTIONS.md Q18)", async (instance) => {
      await instance.driver.setAutoCallback(ORG_A, true);
      await instance.driver.refuseCallsTo(ORG_A, CALLER, 'do_not_call');
      const output = await take(instance, inbound(ORG_A, 'call_a1', CALLER), {
        callback_number: OTHER_NUMBER,
        body: 'Call me on my mobile, please.',
        wants_callback: true,
      });
      expect(await read(instance, ORG_A, output.message_id)).toMatchObject({
        from: CALLER,
        callbackNumber: OTHER_NUMBER,
        callback: 'automatic',
      });
      const request = only(await instance.driver.callbackRequests(ORG_A), 'callback request');
      expect(request.input.phone).toBe(OTHER_NUMBER);
      expect(output).toMatchObject({ callback: 'automatic', callback_task_id: request.taskId });
    });

    test('a caller whose number is withheld is called back on the number they give (QUESTIONS.md Q18)', async (instance) => {
      await instance.driver.setAutoCallback(ORG_A, true);
      const output = await take(instance, inbound(ORG_A, 'call_a1', null), {
        callback_number: OTHER_NUMBER,
        body: 'Please call me back about my booking.',
        wants_callback: true,
      });
      const request = only(await instance.driver.callbackRequests(ORG_A), 'callback request');
      expect(request.input.phone).toBe(OTHER_NUMBER);
      expect(output).toMatchObject({ callback: 'automatic', callback_task_id: request.taskId });
      expect(await read(instance, ORG_A, output.message_id)).toMatchObject({
        from: null,
        callbackNumber: OTHER_NUMBER,
      });
    });

    test('with no number to call back the callback is not_possible and no task is made (QUESTIONS.md Q18)', async (instance) => {
      await instance.driver.setAutoCallback(ORG_A, true);
      const output = await take(instance, inbound(ORG_A, 'call_a1', null), {
        body: 'Please call me back.',
        wants_callback: true,
      });
      expect(output).toMatchObject({ callback: 'not_possible', callback_task_id: null });
      expect(await read(instance, ORG_A, output.message_id)).toMatchObject({
        from: null,
        callbackNumber: null,
        callback: 'not_possible',
        callbackTaskId: null,
      });
      expect(await instance.driver.callbackRequests(ORG_A)).toEqual([]);
    });

    test("a callback that can't be made never costs the caller their message: it is kept with the number to call back, the answer is not_arranged with no task, and the next request works again (IN-3; QUESTIONS.md Q234)", async (instance) => {
      await instance.driver.setAutoCallback(ORG_A, true);
      await instance.driver.failNextCallback(ORG_A);
      const ctx = inbound(ORG_A, 'call_a1', CALLER);
      const input: TakeMessageInput = {
        name: 'Jane Doe',
        body: 'Please call me about my order.',
        wants_callback: true,
      };
      const output = await take(instance, ctx, input);
      expect(output).toMatchObject({ callback: 'not_arranged', callback_task_id: null });
      expect(await read(instance, ORG_A, output.message_id)).toMatchObject({
        id: output.message_id,
        callId: 'call_a1',
        from: CALLER,
        name: 'Jane Doe',
        callbackNumber: CALLER,
        body: 'Please call me about my order.',
        callback: 'not_arranged',
        callbackTaskId: null,
      });
      expect(await instance.driver.callbackRequests(ORG_A)).toEqual([]);
      // The error is reported, never swallowed, and only in its own organization.
      const reported = await instance.driver.reportedCallbackFailures(ORG_A);
      expect(reported).toHaveLength(1);
      expect(reported[0]).toBeInstanceOf(Error);
      expect(await instance.driver.reportedCallbackFailures(ORG_B)).toEqual([]);
      // The failure was the callback's alone: the same request, made again, gets its task.
      const again = await take(instance, ctx, input);
      expect(await instance.driver.reportedCallbackFailures(ORG_A)).toHaveLength(1);
      expect(again.callback).toBe('automatic');
      expect(again.message_id).not.toBe(output.message_id);
      expect((await instance.driver.callbackRequests(ORG_A)).map((request) => request.taskId)).toEqual([
        again.callback_task_id as string,
      ]);
    });

    test("on an outbound call the callee's number is the number called back (10.3: takeMessage on outbound calls)", async (instance) => {
      await instance.driver.setAutoCallback(ORG_A, true);
      const output = await take(instance, outbound(ORG_A, 'call_a1', CALLEE), {
        body: 'Ask the owner to call me about the estimate.',
        wants_callback: true,
      });
      expect(await read(instance, ORG_A, output.message_id)).toMatchObject({
        callId: 'call_a1',
        from: CALLEE,
        callbackNumber: CALLEE,
      });
      const request = only(await instance.driver.callbackRequests(ORG_A), 'callback request');
      expect(request.input).toMatchObject({ messageId: output.message_id, phone: CALLEE });
    });

    test('each message gets its own ID (10.4)', async (instance) => {
      const ctx = inbound(ORG_A, 'call_a1', CALLER);
      const first = await take(instance, ctx, { body: 'First message.' });
      const second = await take(instance, ctx, { body: 'Second message.' });
      expect(first.message_id).not.toBe(second.message_id);
      expect(await read(instance, ORG_A, first.message_id)).toMatchObject({ body: 'First message.' });
      expect(await read(instance, ORG_A, second.message_id)).toMatchObject({ body: 'Second message.' });
    });

    test("get answers null for a message that doesn't exist (W1-APPT)", async (instance) => {
      expect(await read(instance, ORG_A, 'msg_missing')).toBeNull();
    });

    test('one organization can\'t read another\'s messages or callbacks (12; AGENTS.md "Tenant isolation")', async (instance) => {
      await instance.driver.setAutoCallback(ORG_A, true);
      await instance.driver.setAutoCallback(ORG_B, true);
      const ofA = await take(instance, inbound(ORG_A, 'call_a1', CALLER), {
        body: 'Message for organization A.',
        wants_callback: true,
      });
      expect(await read(instance, ORG_B, ofA.message_id)).toBeNull();
      expect(await instance.driver.callbackRequests(ORG_B)).toEqual([]);

      const ofB = await take(instance, inbound(ORG_B, 'call_b1', OTHER_NUMBER), {
        body: 'Message for organization B.',
      });
      expect(await read(instance, ORG_A, ofB.message_id)).toBeNull();
      expect(await read(instance, ORG_A, ofA.message_id)).toMatchObject({ body: 'Message for organization A.' });
      expect(await instance.driver.callbackRequests(ORG_A)).toHaveLength(1);
    });

    test("recordVoicemail stores a safety-net voicemail as a message with no call: the caller's number, also the number to call back, no name, not urgent, no callback and no task, the time the carrier recorded it, and a body saying how long it is (IN-10; QUESTIONS.md Q147, Q266)", async (instance) => {
      await instance.driver.setAutoCallback(ORG_A, true);
      const receivedAt = new Date('2026-12-05T14:32:10.250Z');
      const record = await voicemail(instance, ORG_A, { from: CALLER, receivedAt, durationSeconds: 42 });
      const expected: MessageRecord = {
        id: record.id,
        source: 'voicemail',
        callId: null,
        conversationId: null,
        from: CALLER,
        name: null,
        callbackNumber: CALLER,
        email: null,
        body: voicemailMessageBody(42),
        urgent: false,
        callback: 'not_requested',
        callbackTaskId: null,
        createdAt: receivedAt,
      };
      expect(record).toEqual(expected);
      expect(await read(instance, ORG_A, record.id)).toEqual(expected);
      // Nobody asked the caller for a callback, whatever auto-callback says.
      expect(await instance.driver.callbackRequests(ORG_A)).toEqual([]);
    });

    test('a voicemail from a withheld number has no number to call back, and one of unknown length still says a voicemail was left (IN-10; QUESTIONS.md Q266)', async (instance) => {
      const record = await voicemail(instance, ORG_A, {
        from: null,
        receivedAt: new Date('2026-12-05T14:40:00Z'),
        durationSeconds: null,
      });
      expect(record).toMatchObject({
        source: 'voicemail',
        callId: null,
        from: null,
        callbackNumber: null,
        body: voicemailMessageBody(null),
        callback: 'not_requested',
        callbackTaskId: null,
      });
      expect(await read(instance, ORG_A, record.id)).toEqual(record);
    });

    test("each voicemail is a message of its own, even one like the last: the import job's own row, not the service, keeps a voicemail from being imported twice (QUESTIONS.md Q266)", async (instance) => {
      const input: VoicemailMessageInput = {
        from: CALLER,
        receivedAt: new Date('2026-12-05T14:32:10Z'),
        durationSeconds: 5,
      };
      const first = await voicemail(instance, ORG_A, input);
      const second = await voicemail(instance, ORG_A, input);
      expect(first.id).not.toBe(second.id);
      expect(await read(instance, ORG_A, first.id)).toMatchObject({ source: 'voicemail', from: CALLER });
      expect(await read(instance, ORG_A, second.id)).toMatchObject({ source: 'voicemail', from: CALLER });
    });

    test('a message left in a text chat keeps its conversation and how to reach the visitor, and asks for no call (21.1; QUESTIONS.md Q276)', async (instance) => {
      const input = { conversationId: 'chc_1', name: 'Ana', phone: CALLER, email: 'ana@example.test', body: 'Call me' };
      await instance.driver.startConversation?.(ORG_A, input.conversationId);
      const record = await instance.driver.inTransaction(ORG_A, (tx) => instance.subject.recordChatMessage(tx, input));
      expect(record).toMatchObject({
        source: 'chat',
        callId: null,
        conversationId: 'chc_1',
        from: null,
        name: 'Ana',
        callbackNumber: CALLER,
        email: 'ana@example.test',
        body: 'Call me',
        urgent: false,
        callback: 'not_requested',
        callbackTaskId: null,
      });
      expect(await read(instance, ORG_A, record.id)).toEqual(record);
      expect(await instance.driver.callbackRequests(ORG_A)).toEqual([]);
      for (const wrong of [{ phone: '5145550101' }, { phone: null, email: null }]) {
        await expect(
          instance.driver.inTransaction(ORG_A, (tx) => instance.subject.recordChatMessage(tx, { ...input, ...wrong })),
        ).rejects.toThrow(TypeError);
      }
    });

    test("recordVoicemail refuses a number that isn't E.164 or a time that isn't one with a TypeError, and a length that isn't a whole number of seconds, 0 or more, with a RangeError (QUESTIONS.md Q266)", async (instance) => {
      const receivedAt = new Date('2026-12-05T14:32:10Z');
      await expect(voicemail(instance, ORG_A, { from: '5145550101', receivedAt, durationSeconds: 5 })).rejects.toThrow(
        TypeError,
      );
      await expect(
        voicemail(instance, ORG_A, { from: CALLER, receivedAt: new Date(Number.NaN), durationSeconds: 5 }),
      ).rejects.toThrow(TypeError);
      for (const durationSeconds of [-1, 1.5, Number.NaN]) {
        await expect(voicemail(instance, ORG_A, { from: CALLER, receivedAt, durationSeconds })).rejects.toThrow(
          RangeError,
        );
      }
      // Nothing half-made was left behind: the next voicemail is stored as usual.
      const record = await voicemail(instance, ORG_A, { from: CALLER, receivedAt, durationSeconds: 0 });
      expect(await read(instance, ORG_A, record.id)).toMatchObject({ body: voicemailMessageBody(0) });
    });

    test('one organization can\'t read another\'s voicemails (12; AGENTS.md "Tenant isolation")', async (instance) => {
      const receivedAt = new Date('2026-12-05T14:32:10Z');
      const ofA = await voicemail(instance, ORG_A, { from: CALLER, receivedAt, durationSeconds: 12 });
      const ofB = await voicemail(instance, ORG_B, { from: OTHER_NUMBER, receivedAt, durationSeconds: 30 });
      expect(await read(instance, ORG_B, ofA.id)).toBeNull();
      expect(await read(instance, ORG_A, ofB.id)).toBeNull();
      expect(await read(instance, ORG_A, ofA.id)).toMatchObject({ from: CALLER });
      expect(await read(instance, ORG_B, ofB.id)).toMatchObject({ from: OTHER_NUMBER });
    });
  });
}

function inbound(orgId: OrgId, callId: CallId, phone: E164 | null): CallContext {
  return { orgId, agentId: 'agt_1', callId, direction: 'inbound', taskId: null, phone, keypad: true };
}

function outbound(orgId: OrgId, callId: CallId, phone: E164): CallContext {
  return { orgId, agentId: 'agt_1', callId, direction: 'outbound', taskId: 'task_1', phone };
}

/** takeMessage on the call, in the call's organization, with the output checked with the tool's schema (10.3). */
async function take(instance: Instance, ctx: CallContext, input: TakeMessageInput): Promise<TakeMessageOutput> {
  await instance.driver.startCall?.(ctx);
  const output = await instance.driver.inTransaction(ctx.orgId, (tx) => instance.subject.takeMessage(tx, ctx, input));
  return TakeMessageOutputSchema.parse(output);
}

async function read(instance: Instance, orgId: OrgId, id: MessageId): Promise<MessageRecord | null> {
  return instance.driver.inTransaction(orgId, (tx) => instance.subject.get(tx, id));
}

/** recordVoicemail in the organization's transaction, as the safety net's import job calls it (IN-10). */
async function voicemail(instance: Instance, orgId: OrgId, input: VoicemailMessageInput): Promise<MessageRecord> {
  return instance.driver.inTransaction(orgId, (tx) => instance.subject.recordVoicemail(tx, input));
}

/** The one item of a list, failing the test when there isn't exactly one. */
function only<T>(items: readonly T[], what: string): T {
  expect(items).toHaveLength(1);
  const [item] = items;
  if (item === undefined) throw new Error(`expected one ${what}`);
  return item;
}

// FakeTaskService against its own contract suite (W2-TASK; OUT-1 to OUT-4, OUT-8; 10.3 setTaskOutcome;
// 10.4 "Call tasks"; 11.2; 9.2), once on its own records and once reading messages through a
// FakeMessageService, and the fake's own behaviour: IDs from counters and times from its clock, the
// tool output checked with its schema, its options (auto-callback, mayCall, the message and appointment
// lookups, the consent service `opted_out` is recorded in), its test controls, fakeTaskConsentBlocks
// (11.2 steps 3 and 4), and its wiring with FakeMessageService and FakeConsentService.

import { describe, expect, it } from '@devresponse/voice-testing';
import type { AppointmentId, CallContext, CallTaskId, E164, OrgId, OrgTransaction } from '../src/common.ts';
import { OUTBOUND_RETRIES } from '../src/constants.ts';
import type { AppointmentRecord } from '../src/domains/appointments.ts';
import type { ConsentRecordInput } from '../src/domains/consent.ts';
import { type DomainErrorCode, isDomainError } from '../src/domains/errors.ts';
import type { MayCallResult, MayCallTask } from '../src/domains/rules.ts';
import type { CallTaskSubject } from '../src/domains/tasks.ts';
import { FakeConsentService } from '../src/fakes/consent.ts';
import { FakeMessageService } from '../src/fakes/messages.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import { FakeTaskService, type FakeTaskServiceOptions, fakeTaskConsentBlocks } from '../src/fakes/tasks.ts';
import { type TaskServiceDriver, taskServiceContract } from '../src/suites/tasks.ts';
import {
  type ConsentPurpose,
  type ConsentStatus,
  type OutboundPurpose,
  TakeMessageOutputSchema,
  ToolOkOutputSchema,
} from '../src/tools.ts';

/** A clock a test sets or moves by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-04T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date): void {
    this.#ms = at.getTime();
  }

  advance(ms: number): void {
    this.#ms += ms;
  }
}

/**
 * TaskServiceOptions.callbackDelaySeconds as QUESTIONS.md Q111 reads it: more than 0, as the suite
 * needs.
 */
const CALLBACK_DELAY_SECONDS = 900;

/**
 * The suite's driver over a FakeTaskService, the FakeConsentService it records "stop calling me"
 * with (its `consent` option) and their clock; `seedMessage` is the caller's.
 */
function fakeDriver(
  tasks: FakeTaskService,
  consent: FakeConsentService,
  clock: ManualClock,
  seedMessage: TaskServiceDriver['seedMessage'],
): TaskServiceDriver {
  let campaigns = 0;
  return {
    inTransaction: (orgId, work) => work(fakeOrgTransaction(orgId)),
    setNow: (at) => clock.set(at),
    seedContact: (orgId, seed) => tasks.seedContact(orgId, seed),
    seedAppointment: (orgId, seed) => tasks.seedAppointment(orgId, { contactId: seed.contact }),
    seedMessage,
    setAutoCallback: (orgId, on) => tasks.setAutoCallback(orgId, on),
    setMayCallAnswer: (orgId, phone, answer) => tasks.setMayCallAnswer(orgId, phone, answer),
    recordPreference: (ctx, input) => consent.recordFromCall(fakeOrgTransaction(ctx.orgId), ctx, input),
    consentHistory: (orgId, phone) => consent.history(fakeOrgTransaction(orgId), phone),
    contactByPhone: (orgId, phone) => {
      const contact = tasks.contactsOf(orgId).find((candidate) => candidate.phone === phone);
      return contact === undefined ? null : { id: contact.id, name: contact.name };
    },
    cancelTask: (orgId, id) => tasks.cancelTask(orgId, id),
    // FakeTaskService reads no campaign, so any new ID names one.
    seedCampaign: () => {
      campaigns += 1;
      return `cmp_tasks_${campaigns}`;
    },
  };
}

taskServiceContract('FakeTaskService', {
  callbackDelaySeconds: CALLBACK_DELAY_SECONDS,
  create: () => {
    const clock = new ManualClock();
    const consent = new FakeConsentService({ now: clock.now });
    const tasks = new FakeTaskService({ callbackDelaySeconds: CALLBACK_DELAY_SECONDS, now: clock.now, consent });
    const seedMessage: TaskServiceDriver['seedMessage'] = (orgId, seed) =>
      tasks.seedMessage(orgId, {
        callbackNumber: seed.callbackNumber ?? seed.from,
        callback: seed.callback ?? 'not_requested',
      });
    return { subject: tasks, driver: fakeDriver(tasks, consent, clock, seedMessage) };
  },
});

taskServiceContract('FakeTaskService reading messages from a FakeMessageService', {
  callbackDelaySeconds: CALLBACK_DELAY_SECONDS,
  create: () => {
    const clock = new ManualClock();
    const consent = new FakeConsentService({ now: clock.now });
    const tasks: FakeTaskService = new FakeTaskService({
      callbackDelaySeconds: CALLBACK_DELAY_SECONDS,
      now: clock.now,
      messages: { get: (tx, id) => messages.get(tx, id) },
      consent,
    });
    const messages: FakeMessageService = new FakeMessageService({ tasks, now: clock.now });
    // FakeMessageService.seedMessage wants the callback task an `automatic` or `staff_will_call` message
    // names (QUESTIONS.md Q18). The suite never reads it, so each gets an ID FakeTaskService never gives.
    let requests = 0;
    const seedMessage: TaskServiceDriver['seedMessage'] = (orgId, seed) => {
      const callback = seed.callback ?? 'not_requested';
      const asked = callback !== 'not_requested';
      const hasTask = callback === 'automatic' || callback === 'staff_will_call';
      if (hasTask) requests += 1;
      return messages.seedMessage(orgId, {
        from: seed.from,
        callbackNumber: seed.callbackNumber ?? seed.from,
        body: asked ? 'Please call me back about my order.' : 'My order arrived today, thank you.',
        callback,
        callbackTaskId: hasTask ? `task_requested_${requests}` : null,
      }).id;
    };
    return { subject: tasks, driver: fakeDriver(tasks, consent, clock, seedMessage) };
  },
});

// The fake's own behaviour and test controls ------------------------------------------------------------

const ORG = 'org_a';
const OTHER_ORG = 'org_b';
const JANE: E164 = '+15145550151';
const JOHN: E164 = '+15145550152';
const SAM: E164 = '+15145550153';
const GOAL = 'Tell the customer their order is ready for pickup.';

function fake(options: Partial<FakeTaskServiceOptions> = {}): { tasks: FakeTaskService; clock: ManualClock } {
  const clock = new ManualClock();
  const tasks = new FakeTaskService({ callbackDelaySeconds: CALLBACK_DELAY_SECONDS, now: clock.now, ...options });
  return { tasks, clock };
}

function outbound(taskId: CallTaskId, callId = 'call_1', orgId: OrgId = ORG, phone: E164 = JANE): CallContext {
  return { orgId, agentId: 'agt_1', callId, direction: 'outbound', taskId, phone };
}

function inbound(callId: string, phone: E164, orgId: OrgId = ORG): CallContext {
  return { orgId, agentId: 'agt_1', callId, direction: 'inbound', taskId: null, phone, keypad: true };
}

/**
 * A FakeTaskService that asks fakeTaskConsentBlocks over a FakeConsentService, and records
 * setTaskOutcome's `opted_out` in it, on one clock.
 */
function wired(): { tasks: FakeTaskService; consent: FakeConsentService; clock: ManualClock; tx: OrgTransaction } {
  const clock = new ManualClock();
  const consent = new FakeConsentService({ now: clock.now });
  const tasks = new FakeTaskService({
    callbackDelaySeconds: CALLBACK_DELAY_SECONDS,
    now: clock.now,
    mayCall: fakeTaskConsentBlocks(consent),
    consent,
  });
  return { tasks, consent, clock, tx: fakeOrgTransaction(ORG) };
}

/** A voice consent record from the API (L-1). */
function voice(phone: E164, purpose: ConsentPurpose, status: ConsentStatus): ConsentRecordInput {
  return {
    phone,
    channel: 'voice',
    purpose,
    status,
    source: { kind: 'api', ref: 'usr_1' },
    wording: `Recorded by staff: voice, ${purpose}, ${status}, as the customer asked.`,
  };
}

/** The DomainError code the work was refused with, or `answered` when it wasn't refused. */
async function refusal(work: Promise<unknown>): Promise<DomainErrorCode | 'answered'> {
  try {
    await work;
  } catch (error) {
    if (isDomainError(error)) return error.code;
    throw error;
  }
  return 'answered';
}

async function made(tasks: FakeTaskService, tx: OrgTransaction, contactId: string) {
  const result = await tasks.create(tx, { contactId, purpose: 'follow_up', goal: GOAL });
  if (!result.created) throw new Error(`expected a task, got ${result.reason}`);
  return result.task;
}

describe('FakeTaskService', () => {
  it('gives IDs from counters and stamps tasks with its clock', async () => {
    const { tasks, clock } = fake();
    const tx = fakeOrgTransaction(ORG);
    const jane = tasks.seedContact(ORG, { phone: JANE, name: 'Jane Doe' });
    const message = tasks.seedMessage(ORG);
    const first = await made(tasks, tx, jane);
    clock.advance(5_000);
    const callback = await tasks.createCallback(tx, { messageId: message, phone: SAM, name: 'Sam Poe', goal: GOAL });
    expect([jane, message, first.id, callback.task.id, callback.task.contactId]).toEqual([
      'con_1',
      'msg_1',
      'task_1',
      'task_2',
      'con_2',
    ]);
    expect(first.createdAt.toISOString()).toBe('2026-12-04T15:00:00.000Z');
    expect(callback.task.createdAt.toISOString()).toBe('2026-12-04T15:00:05.000Z');
    expect(callback.task.notBefore.toISOString()).toBe('2026-12-04T15:15:05.000Z');
  });

  it('runs by default on a clock stopped at 2026-01-01T00:00:00Z: a task is stamped and due at it, and a callback comes due only on a clock a test moves (README "Fakes"; QUESTIONS.md Q111)', async () => {
    const tasks = new FakeTaskService({ callbackDelaySeconds: CALLBACK_DELAY_SECONDS });
    const tx = fakeOrgTransaction(ORG);
    const task = await made(tasks, tx, tasks.seedContact(ORG, { phone: JANE }));
    const callback = await tasks.createCallback(tx, {
      messageId: tasks.seedMessage(ORG),
      phone: SAM,
      name: null,
      goal: GOAL,
    });
    const times = [task.createdAt, task.nextAttemptAt, callback.task.createdAt, callback.task.nextAttemptAt];
    expect(times.map((at) => at?.toISOString())).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:15:00.000Z',
    ]);
    expect((await tasks.startAttempt(tx, task.id)).started).toBe(true);
    expect(await tasks.startAttempt(tx, callback.task.id)).toMatchObject({ started: false, why: 'not_due' });
  });

  it('takes a callbackDelaySeconds of 0, for a test that wants a callback due at once, though a real service needs more (TaskServiceOptions; QUESTIONS.md Q111)', async () => {
    const { tasks, clock } = fake({ callbackDelaySeconds: 0 });
    const tx = fakeOrgTransaction(ORG);
    const { task } = await tasks.createCallback(tx, {
      messageId: tasks.seedMessage(ORG),
      phone: JANE,
      name: null,
      goal: GOAL,
    });
    expect(task).toMatchObject({ status: 'scheduled', notBefore: clock.now(), nextAttemptAt: clock.now() });
    expect((await tasks.startAttempt(tx, task.id)).started).toBe(true);
  });

  it('setOutcome answers the tool output, which parses with ToolOkOutputSchema (10.3 setTaskOutcome)', async () => {
    const { tasks } = fake();
    const tx = fakeOrgTransaction(ORG);
    const task = await made(tasks, tx, tasks.seedContact(ORG, { phone: JANE }));
    await tasks.startAttempt(tx, task.id);
    const output = await tasks.setOutcome(tx, outbound(task.id), { outcome: 'opted_out', note: 'Asked us to stop.' });
    expect(ToolOkOutputSchema.parse(output)).toEqual({ ok: true });
  });

  it('a retry after no answer, busy or a voicemail is due exactly OUTBOUND_RETRIES.MIN_GAP_MS after the claim (11.2 step 7)', async () => {
    const { tasks, clock } = fake();
    const tx = fakeOrgTransaction(ORG);
    const task = await made(tasks, tx, tasks.seedContact(ORG, { phone: JANE }));
    const claimedAt = clock.now();
    await tasks.startAttempt(tx, task.id);
    clock.advance(90_000);
    const after = await tasks.finishAttempt(tx, {
      taskId: task.id,
      result: { kind: 'called', callId: 'call_1', observed: 'busy' },
    });
    expect(after.nextAttemptAt).toEqual(new Date(claimedAt.getTime() + OUTBOUND_RETRIES.MIN_GAP_MS));
  });

  it('the autoCallback option is the default for every organization, and setAutoCallback sets one (OUT-8)', async () => {
    const { tasks } = fake({ autoCallback: false });
    const off = fakeOrgTransaction(ORG);
    const on = fakeOrgTransaction(OTHER_ORG);
    tasks.setAutoCallback(OTHER_ORG, true);
    const held = await tasks.createCallback(off, {
      messageId: tasks.seedMessage(ORG),
      phone: JANE,
      name: null,
      goal: GOAL,
    });
    const automatic = await tasks.createCallback(on, {
      messageId: tasks.seedMessage(OTHER_ORG),
      phone: JANE,
      name: null,
      goal: GOAL,
    });
    expect([held.callback, held.task.status]).toEqual(['staff_will_call', 'held']);
    expect([automatic.callback, automatic.task.status]).toEqual(['automatic', 'scheduled']);
  });

  it('the mayCall option reads the task as mayCall does, with the clock, and only a standing reason stops it (11.2)', async () => {
    const asked: Array<{ orgId: OrgId; task: MayCallTask; now: Date }> = [];
    const answers = new Map<string, MayCallResult>([
      ['selling', { allow: false, reason: 'dncl_scrub_stale', nextAttemptAt: null }],
      ['survey', { allow: false, reason: 'org_closed', nextAttemptAt: new Date('2026-12-05T14:00:00Z') }],
    ]);
    const { tasks, clock } = fake({
      mayCall: async (tx, task, now) => {
        asked.push({ orgId: tx.orgId, task, now });
        return answers.get(task.purpose) ?? { allow: true };
      },
    });
    const tx = fakeOrgTransaction(ORG);
    const jane = tasks.seedContact(ORG, { phone: JANE, name: 'Jane Doe' });
    expect(await tasks.create(tx, { contactId: jane, purpose: 'selling', goal: GOAL })).toEqual({
      created: false,
      reason: 'dncl_scrub_stale',
    });
    expect((await tasks.create(tx, { contactId: jane, purpose: 'survey', goal: GOAL })).created).toBe(true);
    expect(asked.map((ask) => [ask.orgId, ask.task.purpose, ask.task.selling, ask.task.phone])).toEqual([
      [ORG, 'selling', true, JANE],
      [ORG, 'survey', false, JANE],
    ]);
    expect(asked[0]?.now).toEqual(clock.now());
    expect(asked[0]?.task).toMatchObject({ contactId: jane, attempts: 0, lastAttemptAt: null, notAfter: null });
    expect(tasks.tasksOf(ORG).map((task) => task.purpose)).toEqual(['survey']);
  });

  it('setMayCallAnswer goes ahead of the mayCall option for its number, and null removes it', async () => {
    const { tasks } = fake({ mayCall: () => ({ allow: false, reason: 'contact_blocked', nextAttemptAt: null }) });
    const tx = fakeOrgTransaction(ORG);
    const jane = tasks.seedContact(ORG, { phone: JANE });
    tasks.setMayCallAnswer(ORG, JANE, { allow: true });
    expect((await tasks.create(tx, { contactId: jane, purpose: 'follow_up', goal: GOAL })).created).toBe(true);
    tasks.setMayCallAnswer(ORG, JANE, null);
    expect(await tasks.create(tx, { contactId: jane, purpose: 'follow_up', goal: GOAL })).toEqual({
      created: false,
      reason: 'contact_blocked',
    });
  });

  it('fakeTaskConsentBlocks: a task needs the voice consent its purpose stands on, and a callback asked for in a message needs none (11.2 step 4; 11.1; CONSENT_BASIS)', async () => {
    const { tasks, consent, tx } = wired();
    const jane = tasks.seedContact(ORG, { phone: JANE, name: 'Jane Doe' });
    const booking: CallTaskSubject = { kind: 'appointment', id: tasks.seedAppointment(ORG, { contactId: jane }) };
    const request: CallTaskSubject = {
      kind: 'message',
      id: tasks.seedMessage(ORG, { callbackNumber: JANE, callback: 'automatic' }),
    };
    const create = (purpose: OutboundPurpose, subject: CallTaskSubject | null = null) =>
      tasks.create(tx, { contactId: jane, purpose, goal: GOAL, subject });
    expect(await create('follow_up')).toEqual({ created: false, reason: 'no_consent' });
    expect(await create('reminder', booking)).toEqual({ created: false, reason: 'no_consent' });
    expect(await create('callback')).toEqual({ created: false, reason: 'no_consent' });
    expect(await create('callback', booking)).toEqual({ created: false, reason: 'no_consent' });
    expect(await create('follow_up', request)).toEqual({ created: false, reason: 'no_consent' });
    expect((await create('callback', request)).created).toBe(true);
    const asked = await tasks.createCallback(tx, {
      messageId: tasks.seedMessage(ORG),
      phone: JANE,
      name: null,
      goal: GOAL,
    });
    expect(asked.callback).toBe('automatic');
    await consent.record(tx, { ...voice(JANE, 'reminder', 'granted'), channel: 'sms' });
    expect(await create('reminder', booking)).toEqual({ created: false, reason: 'no_consent' });
    await consent.record(tx, voice(JANE, 'reminder', 'granted'));
    for (const purpose of ['reminder', 'confirmation', 'reschedule'] as const) {
      expect([purpose, (await create(purpose, booking)).created]).toEqual([purpose, true]);
    }
    for (const purpose of ['follow_up', 'survey', 'selling'] as const) {
      expect([purpose, await create(purpose)]).toEqual([purpose, { created: false, reason: 'no_consent' }]);
    }
  });

  it('fakeTaskConsentBlocks: a withdrawal for the purpose or its basis refuses consent_withdrawn, a callback asked for too (11.2 step 4; consentPurposesBlocking)', async () => {
    const { tasks, consent, clock, tx } = wired();
    const jane = tasks.seedContact(ORG, { phone: JANE, name: 'Jane Doe' });
    const booking: CallTaskSubject = { kind: 'appointment', id: tasks.seedAppointment(ORG, { contactId: jane }) };
    const create = (purpose: OutboundPurpose, subject: CallTaskSubject | null = booking) =>
      tasks.create(tx, { contactId: jane, purpose, goal: GOAL, subject });
    await consent.record(tx, voice(JANE, 'reminder', 'granted'));
    await consent.record(tx, voice(JANE, 'confirmation', 'withdrawn'));
    expect(await create('confirmation')).toEqual({ created: false, reason: 'consent_withdrawn' });
    expect((await create('reminder')).created).toBe(true);
    expect((await create('reschedule')).created).toBe(true);
    clock.advance(60_000);
    await consent.record(tx, voice(JANE, 'reminder', 'withdrawn'));
    for (const purpose of ['reminder', 'confirmation', 'reschedule'] as const) {
      expect([purpose, await create(purpose)]).toEqual([purpose, { created: false, reason: 'consent_withdrawn' }]);
    }
    await consent.record(tx, voice(JANE, 'callback', 'withdrawn'));
    const request: CallTaskSubject = {
      kind: 'message',
      id: tasks.seedMessage(ORG, { callbackNumber: JANE, callback: 'staff_will_call' }),
    };
    expect(await create('callback', request)).toEqual({ created: false, reason: 'consent_withdrawn' });
    const asked = await tasks.createCallback(tx, {
      messageId: tasks.seedMessage(ORG),
      phone: JANE,
      name: null,
      goal: GOAL,
    });
    expect([asked.callback, asked.task.status]).toEqual(['staff_will_call', 'held']);
  });

  it('fakeTaskConsentBlocks checks in mayCall\'s order: do_not_call, then opted_out, then consent; "stop calling me" holds callbacks (11.2 steps 3 and 4; L-2; 11.3)', async () => {
    const { tasks, consent, tx } = wired();
    const jane = tasks.seedContact(ORG, { phone: JANE, name: 'Jane Doe' });
    const john = tasks.seedContact(ORG, { phone: JOHN, name: 'John Roe' });
    await consent.record(tx, voice(JANE, 'follow_up', 'withdrawn'));
    await consent.recordFromCall(tx, inbound('call_1', JANE), {
      channel: 'voice',
      purpose: 'any',
      status: 'withdrawn',
      wording: 'Caller: "Stop calling me."',
    });
    expect(await tasks.create(tx, { contactId: jane, purpose: 'follow_up', goal: GOAL })).toEqual({
      created: false,
      reason: 'do_not_call',
    });
    const callback = await tasks.createCallback(tx, {
      messageId: tasks.seedMessage(ORG),
      phone: JANE,
      name: null,
      goal: GOAL,
    });
    expect([callback.callback, callback.task.status]).toEqual(['staff_will_call', 'held']);
    await consent.record(tx, {
      phone: JOHN,
      channel: 'sms',
      purpose: 'any',
      status: 'withdrawn',
      source: { kind: 'message', ref: 'msg_reply_1' },
      wording: 'Reply to a text: "STOP"',
    });
    expect(await tasks.create(tx, { contactId: john, purpose: 'follow_up', goal: GOAL })).toEqual({
      created: false,
      reason: 'opted_out',
    });
  });

  it('fakeTaskConsentBlocks leaves the selling DNCL scrub to mayCall, and a callback that sells stands on no request (11.2 step 4; L-6)', async () => {
    const { tasks, consent, clock, tx } = wired();
    const jane = tasks.seedContact(ORG, { phone: JANE, name: 'Jane Doe' });
    await consent.record(tx, voice(JANE, 'selling', 'granted'));
    expect(await consent.dnclScrub(tx, JANE)).toBeNull();
    expect((await tasks.create(tx, { contactId: jane, purpose: 'selling', goal: GOAL })).created).toBe(true);
    const blocks = fakeTaskConsentBlocks(consent);
    const now = clock.now();
    const callback: MayCallTask = {
      id: 'task_selling_callback',
      contactId: jane,
      phone: JANE,
      purpose: 'callback',
      subject: { kind: 'message', id: 'msg_1' },
      campaignId: 'cmp_1',
      attempts: 0,
      lastAttemptAt: null,
      lastAttemptOutcome: null,
      notBefore: now,
      notAfter: null,
      selling: false,
    };
    expect(await blocks(tx, callback, now)).toEqual({ allow: true });
    expect(await blocks(tx, { ...callback, selling: true }, now)).toEqual({
      allow: false,
      reason: 'no_consent',
      nextAttemptAt: null,
    });
  });

  it("fakeTaskConsentBlocks reads only the organization's own consent and do-not-call list (L-1; 12)", async () => {
    const { tasks, consent, tx } = wired();
    const other = fakeOrgTransaction(OTHER_ORG);
    const jane = tasks.seedContact(ORG, { phone: JANE, name: 'Jane Doe' });
    const theirJane = tasks.seedContact(OTHER_ORG, { phone: JANE, name: 'Jane Doe' });
    await consent.record(tx, voice(JANE, 'follow_up', 'granted'));
    expect(await tasks.create(other, { contactId: theirJane, purpose: 'follow_up', goal: GOAL })).toEqual({
      created: false,
      reason: 'no_consent',
    });
    await consent.recordFromCall(other, inbound('call_1', JANE, OTHER_ORG), {
      channel: 'voice',
      purpose: 'any',
      status: 'withdrawn',
      wording: 'Caller: "Stop calling me."',
    });
    expect((await tasks.create(tx, { contactId: jane, purpose: 'follow_up', goal: GOAL })).created).toBe(true);
  });

  it('setOutcome opted_out records "stop calling me" in the consent option, with the note or a fixed sentence as its wording, so the next task to the number is refused (tools.ts setTaskOutcome; 11.3; L-2)', async () => {
    const { tasks, consent, tx } = wired();
    const jane = tasks.seedContact(ORG, { phone: JANE, name: 'Jane Doe' });
    const john = tasks.seedContact(ORG, { phone: JOHN, name: 'John Roe' });
    await consent.record(tx, voice(JANE, 'follow_up', 'granted'));
    await consent.record(tx, voice(JOHN, 'follow_up', 'granted'));
    const janes = await made(tasks, tx, jane);
    await tasks.startAttempt(tx, janes.id);
    await tasks.setOutcome(tx, outbound(janes.id, 'call_1'), { outcome: 'opted_out' });
    const johns = await made(tasks, tx, john);
    await tasks.startAttempt(tx, johns.id);
    await tasks.setOutcome(tx, outbound(johns.id, 'call_2', ORG, JOHN), {
      outcome: 'opted_out',
      note: 'Callee: "Take me off your list."',
    });
    expect(consent.recordsOf(ORG).slice(2)).toMatchObject([
      { phone: JANE, wording: 'The person asked not to be called again (setTaskOutcome: opted_out).' },
      { phone: JOHN, wording: 'Callee: "Take me off your list."' },
    ]);
    expect(await consent.doNotCall(tx, JANE)).toMatchObject({ source: { kind: 'call', ref: 'call_1' } });
    expect(await tasks.create(tx, { contactId: jane, purpose: 'follow_up', goal: GOAL })).toEqual({
      created: false,
      reason: 'do_not_call',
    });
  });

  it("with the messages option, takeMessage's callback reads the message from FakeMessageService, and seedMessage is refused (OUT-8; QUESTIONS.md Q18)", async () => {
    const clock = new ManualClock();
    const tasks: FakeTaskService = new FakeTaskService({
      callbackDelaySeconds: CALLBACK_DELAY_SECONDS,
      now: clock.now,
      messages: { get: (tx, id) => messages.get(tx, id) },
    });
    const messages: FakeMessageService = new FakeMessageService({ tasks, now: clock.now });
    const tx = fakeOrgTransaction(ORG);
    const call: CallContext = {
      orgId: ORG,
      agentId: 'agt_1',
      callId: 'call_1',
      direction: 'inbound',
      taskId: null,
      phone: SAM,
      keypad: true,
    };
    const output = TakeMessageOutputSchema.parse(
      await messages.takeMessage(tx, call, { name: 'Sam Poe', body: 'Call me about my quote.', wants_callback: true }),
    );
    expect(output.callback).toBe('automatic');
    const task = await tasks.get(tx, output.callback_task_id ?? '');
    expect(task).toMatchObject({
      purpose: 'callback',
      phone: SAM,
      subject: { kind: 'message', id: output.message_id },
      status: 'scheduled',
    });
    expect(tasks.contactsOf(ORG)).toEqual([{ id: task?.contactId, phone: SAM, name: 'Sam Poe' }]);
    expect(() => tasks.seedMessage(ORG)).toThrow();
    expect(
      await refusal(
        tasks.createCallback(fakeOrgTransaction(OTHER_ORG), {
          messageId: output.message_id,
          phone: SAM,
          name: null,
          goal: GOAL,
        }),
      ),
    ).toBe('not_found');
  });

  it("seedMessage keeps the number to call back and the callback, none asked by default, and a callback stands only on a request to the contact's number (11.1; QUESTIONS.md Q18, Q160)", async () => {
    const { tasks } = fake();
    const tx = fakeOrgTransaction(ORG);
    const jane = tasks.seedContact(ORG, { phone: JANE });
    const callback = (id: string) =>
      tasks.create(tx, { contactId: jane, purpose: 'callback', goal: GOAL, subject: { kind: 'message', id } });
    expect(await refusal(callback(tasks.seedMessage(ORG)))).toBe('invalid_input');
    expect(await refusal(callback(tasks.seedMessage(ORG, { callbackNumber: JANE })))).toBe('invalid_input');
    expect(await refusal(callback(tasks.seedMessage(ORG, { callbackNumber: JOHN, callback: 'automatic' })))).toBe(
      'invalid_input',
    );
    for (const asked of ['automatic', 'staff_will_call', 'not_arranged'] as const) {
      const result = await callback(tasks.seedMessage(ORG, { callbackNumber: JANE, callback: asked }));
      expect([asked, result.created]).toEqual([asked, true]);
    }
  });

  it("with the appointments option, a subject's owner comes from AppointmentService.get, and seedAppointment is refused (OUT-2)", async () => {
    const owners = new Map<AppointmentId, string>([['apt_janes', 'con_jane']]);
    const { tasks } = fake({
      appointments: {
        get: async (_tx, id) => {
          const contactId = owners.get(id);
          return contactId === undefined ? null : appointment(id, contactId);
        },
      },
    });
    const tx = fakeOrgTransaction(ORG);
    tasks.seedContact(ORG, { phone: JANE, id: 'con_jane' });
    tasks.seedContact(ORG, { phone: JOHN, id: 'con_john' });
    const reminder = (contactId: string, id: AppointmentId) =>
      tasks.create(tx, { contactId, purpose: 'reminder', goal: GOAL, subject: { kind: 'appointment', id } });
    expect((await reminder('con_jane', 'apt_janes')).created).toBe(true);
    expect(await refusal(reminder('con_john', 'apt_janes'))).toBe('invalid_input');
    expect(await refusal(reminder('con_jane', 'apt_unknown'))).toBe('not_found');
    expect(() => tasks.seedAppointment(ORG, { contactId: 'con_jane' })).toThrow();
  });

  it('cancelTask cancels a held or scheduled task, and refuses one in progress or finished (10.4 POST /v1/call-tasks/{id}/cancel)', async () => {
    const { tasks } = fake();
    const tx = fakeOrgTransaction(ORG);
    const jane = tasks.seedContact(ORG, { phone: JANE });
    const scheduled = await made(tasks, tx, jane);
    expect(tasks.cancelTask(ORG, scheduled.id)).toMatchObject({
      status: 'cancelled',
      nextAttemptAt: null,
      outcome: null,
    });
    tasks.setAutoCallback(ORG, false);
    const held = await tasks.createCallback(tx, {
      messageId: tasks.seedMessage(ORG),
      phone: JANE,
      name: null,
      goal: GOAL,
    });
    expect(tasks.cancelTask(ORG, held.task.id).status).toBe('cancelled');
    const claimed = await made(tasks, tx, jane);
    await tasks.startAttempt(tx, claimed.id);
    expect(() => tasks.cancelTask(ORG, claimed.id)).toThrow();
    expect(() => tasks.cancelTask(ORG, scheduled.id)).toThrow();
    expect(() => tasks.cancelTask(OTHER_ORG, claimed.id)).toThrow();
  });

  it('concurrent creates never share a task ID, even while mayCall is awaited', async () => {
    const { tasks } = fake({ mayCall: async () => ({ allow: true }) });
    const tx = fakeOrgTransaction(ORG);
    const jane = tasks.seedContact(ORG, { phone: JANE });
    const results = await Promise.all(
      [1, 2, 3].map(() => tasks.create(tx, { contactId: jane, purpose: 'follow_up', goal: GOAL })),
    );
    const ids = results.map((result) => (result.created ? result.task.id : null));
    expect(new Set(ids).size).toBe(3);
    expect(tasks.tasksOf(ORG)).toHaveLength(3);
  });

  it('refuses inputs that break their own types with a TypeError (QUESTIONS.md Q20, Q24)', async () => {
    const { tasks } = fake();
    const tx = fakeOrgTransaction(ORG);
    const task = await made(tasks, tx, tasks.seedContact(ORG, { phone: JANE }));
    await tasks.startAttempt(tx, task.id);
    const dialerOnly = { outcome: 'no_answer' } as unknown as { outcome: 'completed' };
    await expect(tasks.setOutcome(tx, outbound(task.id), dialerOnly)).rejects.toThrow(TypeError);
    await expect(
      tasks.setOutcome(tx, outbound(task.id, 'call_1', OTHER_ORG), { outcome: 'completed' }),
    ).rejects.toThrow(TypeError);
    await expect(
      tasks.createCallback(tx, { messageId: tasks.seedMessage(ORG), phone: '5145550151', name: null, goal: GOAL }),
    ).rejects.toThrow(TypeError);
    await expect(
      tasks.finishAttempt(tx, {
        taskId: task.id,
        result: { kind: 'called', callId: 'call_1', observed: 'hung_up' as unknown as 'completed' },
      }),
    ).rejects.toThrow(TypeError);
    for (const delay of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new FakeTaskService({ callbackDelaySeconds: delay })).toThrow(TypeError);
    }
    expect(() => tasks.seedContact(ORG, { phone: JANE })).toThrow();
    expect(() => tasks.seedContact(ORG, { phone: 'not a number' })).toThrow(TypeError);
    expect(() => tasks.seedMessage(ORG, { callbackNumber: '5145550151' })).toThrow(TypeError);
    expect(() => tasks.seedMessage(ORG, { callback: 'maybe' as unknown as 'automatic' })).toThrow(TypeError);
  });

  it("a skipped attempt for a pause, a suspension or new terms without a next time is the dialer's bug: a TypeError, and the attempt stays in progress (QUESTIONS.md Q193, Q24)", async () => {
    const { tasks } = fake();
    const tx = fakeOrgTransaction(ORG);
    const task = await made(tasks, tx, tasks.seedContact(ORG, { phone: JANE }));
    await tasks.startAttempt(tx, task.id);
    for (const reason of ['outbound_paused', 'org_suspended', 'terms_not_accepted'] as const) {
      await expect(
        tasks.finishAttempt(tx, { taskId: task.id, result: { kind: 'skipped', reason, nextAttemptAt: null } }),
      ).rejects.toThrow(TypeError);
    }
    expect(await tasks.get(tx, task.id)).toMatchObject({ status: 'in_progress', lastReason: null });
  });

  it('answers copies: changing what it returned changes nothing stored', async () => {
    const { tasks } = fake();
    const tx = fakeOrgTransaction(ORG);
    const task = await made(tasks, tx, tasks.seedContact(ORG, { phone: JANE, name: 'Jane Doe' }));
    task.status = 'done';
    task.notBefore.setTime(0);
    const got = await tasks.get(tx, task.id);
    if (got !== null) got.goal = 'changed';
    const [open] = await tasks.listOpenForNumber(tx, JANE);
    open?.notBefore.setTime(0);
    const [listed] = tasks.tasksOf(ORG);
    if (listed !== undefined) listed.goal = 'changed';
    const [contact] = tasks.contactsOf(ORG);
    if (contact !== undefined) contact.name = 'changed';
    expect(await tasks.get(tx, task.id)).toMatchObject({ status: 'scheduled', goal: GOAL });
    expect((await tasks.get(tx, task.id))?.notBefore.getTime()).not.toBe(0);
    expect(tasks.contactsOf(ORG)[0]?.name).toBe('Jane Doe');
  });

  it('a DomainError carries the tool error code (README rule 6)', async () => {
    const { tasks } = fake();
    const error = await tasks.startAttempt(fakeOrgTransaction(ORG), 'task_missing').catch((caught: unknown) => caught);
    expect(isDomainError(error) && error.code).toBe('not_found');
  });
});

/** An appointment record owned by `contactId`, for the appointments lookup (AppointmentService.get). */
function appointment(id: AppointmentId, contactId: string): AppointmentRecord {
  return {
    id,
    contactId,
    serviceId: 'svc_1',
    staffId: null,
    name: 'Jane Doe',
    startsAt: new Date('2026-12-08T15:00:00Z'),
    endsAt: new Date('2026-12-08T15:30:00Z'),
    status: 'booked',
    reminderCall: true,
    createdAt: new Date('2026-12-01T15:00:00Z'),
  };
}

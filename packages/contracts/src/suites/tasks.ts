// The TaskService contract (W2-TASK; OUT-1 to OUT-4, OUT-8; 10.3 setTaskOutcome; 10.4 "Call tasks";
// 11.1; 11.2; 9.2; 12 "Erasing a person"; QUESTIONS.md Q18, Q20, Q23, Q111, Q114, Q160, Q193, Q273).
// W2-TASK's service passes it against its test database, and so does FakeTaskService. The driver
// seeds what the interface can't create (contacts, messages, appointments, campaigns), sets what the
// service reads from elsewhere (the clock, `orgs.auto_callback`, and what mayCall answers, 11.2), and
// runs every call in a transaction it opens as the organization (TransactionDriver). Two tests run
// work from several transactions at once (five claims of a task; an erase and a claim): the driver
// never queues them, which each test checks first (expectConcurrentTransactions), so they test the
// service's own locks. The subject runs with a callback delay of more than 0, as a real service does
// (TaskServiceOptions), and the suite's first test checks it. Each test sets the clock first and only
// moves it forward. Partial matches use toMatchObject, which compares Dates by their time on both
// runtimes (toolchain/testing README); a nested object or array that must match exactly is asserted
// with toEqual.

import { describe, expect, it } from '@devresponse/voice-testing';
import type {
  AppointmentId,
  CallContext,
  CallId,
  CallTaskId,
  CampaignId,
  ContactId,
  E164,
  MessageId,
  OrgId,
} from '../common.ts';
import { OUTBOUND_CAPS, OUTBOUND_RETRIES } from '../constants.ts';
import type { ConsentRecord } from '../domains/consent.ts';
import { type DomainErrorCode, isDomainError } from '../domains/errors.ts';
import type { MayCallResult } from '../domains/rules.ts';
import type {
  CallbackTaskInput,
  CallbackTaskResult,
  CallTask,
  CallTaskAttemptResult,
  CallTaskCreateInput,
  CallTaskCreateResult,
  CallTaskErasure,
  CallTaskReason,
  CallTaskStart,
  CallTaskSubject,
  TaskService,
} from '../domains/tasks.ts';
import {
  type MessageCallback,
  OutboundPurposeSchema,
  type RecordPreferenceInput,
  type SetTaskOutcomeInput,
  type TaskOutcome,
  ToolOkOutputSchema,
} from '../tools.ts';
import {
  type CreateInstance,
  driverMethod,
  expectConcurrentTransactions,
  type SkipOption,
  type SuiteInstance,
  type TransactionDriver,
  testOrSkip,
} from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The suite's optional features (README "Optional features"; SkipOption). Each needs one driver
 * method; an implementation that can't give it lists the feature in `skip`.
 * - `contacts`: `contactByPhone`, reading back the contact a callback made (8 `contacts`).
 * - `cancel`: `cancelTask`, cancelling a task as the API does (10.4), which the interface can't.
 * - `campaigns`: `seedCampaign`, a campaign for a task to belong to (8 `campaigns`, which W5-CAMP owns).
 */
export type TaskServiceFeature = 'contacts' | 'cancel' | 'campaigns';

/**
 * What taskServiceContract needs beyond TaskService, bound to the subject. Required methods seed what
 * the interface can't create, set what it reads, and reach the ConsentService it records
 * setTaskOutcome's `opted_out` in; optional ones belong to a TaskServiceFeature, or are a hook a
 * harness may need. Commands may return a promise, which the suite awaits.
 */
export interface TaskServiceDriver extends TransactionDriver {
  /** Sets the subject's clock to `at`. Each test sets it first, then only moves it forward. */
  setNow(at: Date): unknown;
  /** A contact with its number (8 `contacts`: one per organization and number). Resolves to its ID. */
  seedContact(orgId: OrgId, seed: { phone: E164; name: string }): Awaitable<ContactId>;
  /** An upcoming appointment of `contact` (8 `appointments`), a reminder's subject (OUT-2). Resolves to its ID. */
  seedAppointment(orgId: OrgId, seed: { contact: ContactId }): Awaitable<AppointmentId>;
  /**
   * A message the organization took from `from` (8 `messages`), a callback's subject (11.1), whose
   * number to call back is `callbackNumber`, else `from`. `callback` says what happened to the callback:
   * `automatic` and `staff_will_call` are a request for one, the consent basis of a callback to that
   * number, and `not_requested` isn't (QUESTIONS.md Q18, Q160). Default `not_requested`, as takeMessage
   * holds its message while createCallback runs, before the answer sets it; `not_possible`, which has
   * no number to call back, is never seeded. Where the store needs the callback task a request names,
   * the driver gives one that isn't open, so the suite never sees it. Resolves to its ID.
   */
  seedMessage(
    orgId: OrgId,
    seed: { from: E164; callbackNumber?: E164; callback?: Exclude<MessageCallback, 'not_possible'> },
  ): Awaitable<MessageId>;
  /** Sets `orgs.auto_callback` (8; OUT-8: "on by default; owners can turn it off"). */
  setAutoCallback(orgId: OrgId, on: boolean): unknown;
  /**
   * From now on, mayCall (11.2) answers `answer` for every task to the number in the organization,
   * when the subject asks as it makes one: the stub the service was built with, or data arranged so
   * the rules engine gives that answer. Until set, mayCall allows.
   */
  setMayCallAnswer(orgId: OrgId, phone: E164, answer: MayCallResult): unknown;
  /**
   * recordPreference on the call (ConsentService.recordFromCall), through the ConsentService the
   * subject records setTaskOutcome's `opted_out` with (tools.ts SetTaskOutcomeInputSchema), in a
   * transaction of its own as the call's organization.
   */
  recordPreference(ctx: CallContext, input: RecordPreferenceInput): unknown;
  /** ConsentService.history for the number, from the ConsentService the subject records with. */
  consentHistory(orgId: OrgId, phone: E164): Awaitable<ReadonlyArray<ConsentRecord>>;
  /**
   * Optional: called once before the suite first uses an outbound call, with its organization, task
   * and number. A harness over a database writes the `calls` row the subject reads.
   */
  startCall?(ctx: CallContext): unknown;
  /** Feature `contacts`: the organization's contact with the number as stored (8 `contacts`), or null. */
  contactByPhone?(orgId: OrgId, phone: E164): Awaitable<{ id: ContactId; name: string | null } | null>;
  /** Feature `cancel`: cancels a held or scheduled task, as `POST /v1/call-tasks/{id}/cancel` does (10.4). */
  cancelTask?(orgId: OrgId, id: CallTaskId): unknown;
  /** Feature `campaigns`: a campaign of the organization (8 `campaigns`), for a task to belong to. Resolves to its ID. */
  seedCampaign?(orgId: OrgId): Awaitable<CampaignId>;
}

/** How taskServiceContract reaches the service under test, and the features it can't support. */
export interface TaskServiceContractOptions extends SkipOption<TaskServiceFeature> {
  /** A fresh service with no data, and its driver, for each test; `dispose` runs after the test. */
  create: CreateInstance<TaskService, TaskServiceDriver>;
  /**
   * The `callbackDelaySeconds` the subject was made with (TaskServiceOptions; QUESTIONS.md Q111 reads
   * it as 900): a finite number more than 0, as a real service's is, or the suite's first test fails.
   * With 0 a callback is due at once, and the callback tests can't tell a service that waits from one
   * that doesn't.
   */
  callbackDelaySeconds: number;
}

type Instance = SuiteInstance<TaskService, TaskServiceDriver>;

// Fixtures -----------------------------------------------------------------------------------------

const ORG_A = 'org_tasks_contract_a';
const ORG_B = 'org_tasks_contract_b';
const AGENT = 'agt_tasks_contract';

/** Monday 7 December 2026, 10:00 in Toronto. */
const NOW = new Date('2026-12-07T15:00:00Z');
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

// Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md).
const JANE = '+15145550131';
const JOHN = '+15145550132';
const SAM = '+15145550133';

const GOAL = 'Tell the customer their order is ready for pickup.';
const CALLBACK_GOAL = 'Call back about the question in the message.';

function followUp(contactId: ContactId, extra: Partial<CallTaskCreateInput> = {}): CallTaskCreateInput {
  return { contactId, purpose: 'follow_up', goal: GOAL, ...extra };
}

function called(callId: CallId, observed: TaskOutcome): CallTaskAttemptResult {
  return { kind: 'called', callId, observed };
}

function skipped(reason: CallTaskReason, nextAttemptAt: Date | null): CallTaskAttemptResult {
  return { kind: 'skipped', reason, nextAttemptAt };
}

function later(ms: number): Date {
  return new Date(NOW.getTime() + ms);
}

/** The outbound call a task's attempt places (CallContext; 6.3: the call token names the task). */
function outboundCall(orgId: OrgId, callId: CallId, taskId: CallTaskId, phone: E164): CallContext {
  return { orgId, agentId: AGENT, callId, direction: 'outbound', taskId, phone };
}

/** One test's view of the subject: each call in its own transaction as the organization. */
class TaskSuiteCase {
  readonly driver: TaskServiceDriver;
  /** TaskServiceOptions.callbackDelaySeconds, in milliseconds. */
  readonly callbackDelayMs: number;
  readonly #service: TaskService;
  /** The calls the startCall hook was called for, by organization and call ID. */
  readonly #calls = new Set<string>();
  #at = NOW.getTime();

  constructor(instance: Instance, callbackDelaySeconds: number) {
    this.driver = instance.driver;
    this.#service = instance.subject;
    this.callbackDelayMs = callbackDelaySeconds * 1000;
  }

  get now(): Date {
    return new Date(this.#at);
  }

  async setNow(at: Date): Promise<void> {
    if (at.getTime() < this.#at) throw new Error('the suite only moves the clock forward');
    this.#at = at.getTime();
    await this.driver.setNow(new Date(this.#at));
  }

  advance(ms: number): Promise<void> {
    return this.setNow(new Date(this.#at + ms));
  }

  async contact(phone: E164, name = 'Jane Doe', orgId: OrgId = ORG_A): Promise<ContactId> {
    return this.driver.seedContact(orgId, { phone, name });
  }

  create(input: CallTaskCreateInput, orgId: OrgId = ORG_A): Promise<CallTaskCreateResult> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.create(tx, input));
  }

  /** create, which must make the task. */
  async made(input: CallTaskCreateInput, orgId: OrgId = ORG_A): Promise<CallTask> {
    const result = await this.create(input, orgId);
    if (!result.created) throw new Error(`expected a task, but create answered ${result.reason}`);
    return result.task;
  }

  callback(input: CallbackTaskInput, orgId: OrgId = ORG_A): Promise<CallbackTaskResult> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.createCallback(tx, input));
  }

  get(id: CallTaskId, orgId: OrgId = ORG_A): Promise<CallTask | null> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.get(tx, id));
  }

  open(phone: E164, orgId: OrgId = ORG_A): Promise<CallTask[]> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.listOpenForNumber(tx, phone));
  }

  /** setTaskOutcome on the call, with its output checked with the tool's schema (10.3). */
  async setOutcome(ctx: CallContext, input: SetTaskOutcomeInput): Promise<void> {
    await this.#started(ctx);
    const output = await this.driver.inTransaction(ctx.orgId, (tx) => this.#service.setOutcome(tx, ctx, input));
    expect(ToolOkOutputSchema.parse(output)).toEqual({ ok: true });
  }

  /** recordPreference on the call, through the ConsentService the subject records with. */
  async recordPreference(ctx: CallContext, input: RecordPreferenceInput): Promise<void> {
    await this.#started(ctx);
    await this.driver.recordPreference(ctx, input);
  }

  /** The number's "stop calling me" records (voice, any, withdrawn), from the subject's ConsentService. */
  async stopCalling(phone: E164, orgId: OrgId = ORG_A): Promise<ConsentRecord[]> {
    const history = await this.driver.consentHistory(orgId, phone);
    return history.filter(
      (record) => record.channel === 'voice' && record.purpose === 'any' && record.status === 'withdrawn',
    );
  }

  /** Calls the driver's startCall hook the first time the suite uses a call. */
  async #started(ctx: CallContext): Promise<void> {
    const key = `${ctx.orgId} ${ctx.callId}`;
    if (this.#calls.has(key)) return;
    this.#calls.add(key);
    await this.driver.startCall?.(ctx);
  }

  start(id: CallTaskId, orgId: OrgId = ORG_A): Promise<CallTaskStart> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.startAttempt(tx, id));
  }

  /** startAttempt, which must claim the task. */
  async claim(id: CallTaskId, orgId: OrgId = ORG_A): Promise<CallTask> {
    const start = await this.start(id, orgId);
    if (!start.started) throw new Error(`expected to claim ${id}, but startAttempt answered ${start.why}`);
    return start.task;
  }

  finish(id: CallTaskId, result: CallTaskAttemptResult, orgId: OrgId = ORG_A): Promise<CallTask> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.finishAttempt(tx, { taskId: id, result }));
  }

  erase(contactId: ContactId, orgId: OrgId = ORG_A): Promise<CallTaskErasure> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.eraseContact(tx, contactId));
  }

  /** Moves the clock to when the task is next due (never backwards). */
  async untilDue(task: CallTask): Promise<void> {
    if (task.nextAttemptAt === null) throw new Error(`task ${task.id} has no next attempt`);
    if (task.nextAttemptAt.getTime() > this.#at) await this.setNow(task.nextAttemptAt);
  }
}

export function taskServiceContract(subject: string, options: TaskServiceContractOptions): void {
  /**
   * One test with a fresh instance, its clock at NOW, disposed of after it; skipped when its feature
   * is in `options.skip`.
   */
  const test = (
    title: string,
    body: (c: TaskSuiteCase) => Promise<void>,
    feature: TaskServiceFeature | null = null,
  ): void => {
    testOrSkip(options.skip, feature, title, async () => {
      const instance = await options.create();
      try {
        const c = new TaskSuiteCase(instance, options.callbackDelaySeconds);
        await instance.driver.setNow(NOW);
        await body(c);
      } finally {
        await instance.dispose?.();
      }
    });
  };

  describe(`TaskService contract: ${subject}`, () => {
    it('is run with a positive callback delay, as a real service has (TaskServiceOptions; QUESTIONS.md Q111)', () => {
      expect(Number.isFinite(options.callbackDelaySeconds)).toBe(true);
      expect(options.callbackDelaySeconds).toBeGreaterThan(0);
    });

    describe('create', () => {
      test('makes a scheduled task for the contact\'s number, due at not_before (OUT-1; 10.4 "Call tasks")', async (c) => {
        const jane = await c.contact(JANE);
        const notBefore = later(2 * HOUR_MS);
        const notAfter = later(2 * DAY_MS);
        const task = await c.made({ contactId: jane, purpose: 'follow_up', goal: GOAL, notBefore, notAfter });
        expect(task).toEqual({
          id: task.id,
          contactId: jane,
          phone: JANE,
          purpose: 'follow_up',
          goal: GOAL,
          subject: null,
          campaignId: null,
          notBefore,
          notAfter,
          allowTransfer: false,
          status: 'scheduled',
          attempts: 0,
          routeFailures: 0,
          nextAttemptAt: notBefore,
          lastAttemptAt: null,
          lastAttemptOutcome: null,
          lastCallId: null,
          lastReason: null,
          agentOutcome: null,
          note: null,
          outcome: null,
          createdAt: NOW,
        });
        expect(await c.get(task.id)).toEqual(task);
      });

      test('without not_before, or with one that has passed, the task is due now (OUT-1: "now or at a set time"; 10.4 next_attempt_at)', async (c) => {
        const jane = await c.contact(JANE);
        expect(await c.made(followUp(jane))).toMatchObject({ status: 'scheduled', notBefore: NOW, nextAttemptAt: NOW });
        const passed = later(-HOUR_MS);
        expect(await c.made(followUp(jane, { notBefore: passed }))).toMatchObject({
          status: 'scheduled',
          notBefore: passed,
          nextAttemptAt: NOW,
        });
      });

      test('each task gets its own ID (10.4)', async (c) => {
        const jane = await c.contact(JANE);
        const first = await c.made(followUp(jane));
        const second = await c.made(followUp(jane));
        expect(first.id).not.toBe(second.id);
      });

      test('a task allows transfers only when that was set as it was made (QUESTIONS.md Q23; 10.3 transferCall "if allowed")', async (c) => {
        const jane = await c.contact(JANE);
        expect((await c.made(followUp(jane))).allowTransfer).toBe(false);
        expect((await c.made(followUp(jane, { allowTransfer: false }))).allowTransfer).toBe(false);
        expect((await c.made(followUp(jane, { allowTransfer: true }))).allowTransfer).toBe(true);
      });

      test(
        'a task keeps the campaign it was made for, and one made outside a campaign has none (8 call_tasks.campaign_id; OUT-3)',
        async (c) => {
          const seedCampaign = driverMethod(c.driver, 'seedCampaign');
          const jane = await c.contact(JANE);
          const campaign = await seedCampaign(ORG_A);
          const task = await c.made({
            contactId: jane,
            purpose: 'survey',
            goal: 'Ask the customer three questions about their last visit.',
            campaignId: campaign,
          });
          expect(task.campaignId).toBe(campaign);
          expect(await c.get(task.id)).toEqual(task);
          expect((await c.made(followUp(jane, { campaignId: null }))).campaignId).toBeNull();
        },
        'campaigns',
      );

      test('a reminder keeps an appointment of its contact as its subject, and a callback a message (OUT-2; 11.1; 10.4 subject)', async (c) => {
        const jane = await c.contact(JANE);
        const appointment = await c.driver.seedAppointment(ORG_A, { contact: jane });
        const reminder = await c.made({
          contactId: jane,
          purpose: 'reminder',
          goal: 'Remind the customer of their appointment tomorrow.',
          subject: { kind: 'appointment', id: appointment },
        });
        expect(reminder.subject).toEqual({ kind: 'appointment', id: appointment });
        const message = await c.driver.seedMessage(ORG_A, { from: JANE, callback: 'automatic' });
        const callback = await c.made({
          contactId: jane,
          purpose: 'callback',
          goal: CALLBACK_GOAL,
          subject: { kind: 'message', id: message },
        });
        expect(callback.subject).toEqual({ kind: 'message', id: message });
        expect(await c.get(reminder.id)).toEqual(reminder);
      });

      test("a reminder, confirmation or reschedule without an appointment of the task's contact as its subject is refused: invalid_input (OUT-2; OUT-6; 10.4)", async (c) => {
        const jane = await c.contact(JANE);
        const john = await c.contact(JOHN, 'John Roe');
        const johns = await c.driver.seedAppointment(ORG_A, { contact: john });
        const message = await c.driver.seedMessage(ORG_A, { from: JANE });
        for (const purpose of ['reminder', 'confirmation', 'reschedule'] as const) {
          expect(await refusal(c.create({ contactId: jane, purpose, goal: GOAL }))).toBe('invalid_input');
          expect(
            await refusal(
              c.create({ contactId: jane, purpose, goal: GOAL, subject: { kind: 'message', id: message } }),
            ),
          ).toBe('invalid_input');
          expect(
            await refusal(
              c.create({ contactId: jane, purpose, goal: GOAL, subject: { kind: 'appointment', id: johns } }),
            ),
          ).toBe('invalid_input');
        }
        expect(await c.open(JANE)).toEqual([]);
      });

      test("an appointment subject must be the task's contact's own, whatever the purpose: another contact's is refused, invalid_input (OUT-6: the call is about their own booking; 10.4 subject)", async (c) => {
        const jane = await c.contact(JANE);
        const john = await c.contact(JOHN, 'John Roe');
        const johns = await c.driver.seedAppointment(ORG_A, { contact: john });
        for (const purpose of OutboundPurposeSchema.options) {
          const created = c.create({
            contactId: jane,
            purpose,
            goal: GOAL,
            subject: { kind: 'appointment', id: johns },
          });
          expect([purpose, await refusal(created)]).toEqual([purpose, 'invalid_input']);
        }
        expect(await c.open(JANE)).toEqual([]);
        const janes = await c.driver.seedAppointment(ORG_A, { contact: jane });
        for (const purpose of ['reminder', 'confirmation', 'reschedule'] as const) {
          const task = await c.made({
            contactId: jane,
            purpose,
            goal: GOAL,
            subject: { kind: 'appointment', id: janes },
          });
          expect(task.subject).toEqual({ kind: 'appointment', id: janes });
        }
      });

      test("a callback's message subject must ask for a callback to the contact's number, its consent basis: another number's request, or a message that asked for none, is refused, invalid_input, and a callback without a message subject isn't (11.1; MayCall step 4; QUESTIONS.md Q160)", async (c) => {
        const jane = await c.contact(JANE);
        const janes = await c.driver.seedAppointment(ORG_A, { contact: jane });
        const callback = (subject: CallTaskSubject | null): CallTaskCreateInput => ({
          contactId: jane,
          purpose: 'callback',
          goal: CALLBACK_GOAL,
          subject,
        });
        const refused = [
          await c.driver.seedMessage(ORG_A, { from: JOHN, callback: 'automatic' }),
          await c.driver.seedMessage(ORG_A, { from: JOHN, callback: 'staff_will_call' }),
          await c.driver.seedMessage(ORG_A, { from: JANE, callbackNumber: JOHN, callback: 'automatic' }),
          await c.driver.seedMessage(ORG_A, { from: JANE, callback: 'not_requested' }),
        ];
        for (const id of refused) {
          expect([id, await refusal(c.create(callback({ kind: 'message', id })))]).toEqual([id, 'invalid_input']);
        }
        expect(await c.open(JANE)).toEqual([]);
        for (const asked of ['automatic', 'staff_will_call', 'not_arranged'] as const) {
          const id = await c.driver.seedMessage(ORG_A, { from: SAM, callbackNumber: JANE, callback: asked });
          expect((await c.made(callback({ kind: 'message', id }))).subject).toEqual({ kind: 'message', id });
        }
        expect((await c.made(callback(null))).subject).toBeNull();
        const booking: CallTaskSubject = { kind: 'appointment', id: janes };
        expect((await c.made(callback(booking))).subject).toEqual(booking);
      });

      test("a contact or a subject that doesn't exist is refused: not_found (10.4)", async (c) => {
        const jane = await c.contact(JANE);
        expect(await refusal(c.create(followUp('con_missing_tasks_contract')))).toBe('not_found');
        expect(
          await refusal(
            c.create({
              contactId: jane,
              purpose: 'callback',
              goal: CALLBACK_GOAL,
              subject: { kind: 'message', id: 'msg_missing_tasks_contract' },
            }),
          ),
        ).toBe('not_found');
        expect(
          await refusal(
            c.create({
              contactId: jane,
              purpose: 'reminder',
              goal: GOAL,
              subject: { kind: 'appointment', id: 'apt_missing_tasks_contract' },
            }),
          ),
        ).toBe('not_found');
        expect(await c.open(JANE)).toEqual([]);
      });

      test("an empty goal, or a not_after that isn't after both not_before and now, is refused: invalid_input (10.4 goal, not_after)", async (c) => {
        const jane = await c.contact(JANE);
        expect(await refusal(c.create(followUp(jane, { goal: '   ' })))).toBe('invalid_input');
        const notBefore = later(2 * HOUR_MS);
        expect(await refusal(c.create(followUp(jane, { notBefore, notAfter: notBefore })))).toBe('invalid_input');
        expect(await refusal(c.create(followUp(jane, { notBefore, notAfter: later(HOUR_MS) })))).toBe('invalid_input');
        expect(
          await refusal(c.create(followUp(jane, { notBefore: later(-3 * HOUR_MS), notAfter: later(-HOUR_MS) }))),
        ).toBe('invalid_input');
        expect(await refusal(c.create(followUp(jane, { notAfter: NOW })))).toBe('invalid_input');
        expect(await c.open(JANE)).toEqual([]);
      });

      test('a standing mayCall reason makes no task and is answered as the reason (10.4: 422 not-callable; 11.2 steps 1 to 4)', async (c) => {
        const jane = await c.contact(JANE);
        await c.driver.setMayCallAnswer(ORG_A, JANE, { allow: false, reason: 'do_not_call', nextAttemptAt: null });
        expect(await c.create(followUp(jane))).toEqual({ created: false, reason: 'do_not_call' });
        await c.driver.setMayCallAnswer(ORG_A, JANE, { allow: false, reason: 'no_consent', nextAttemptAt: null });
        expect(await c.create(followUp(jane))).toEqual({ created: false, reason: 'no_consent' });
        await c.driver.setMayCallAnswer(ORG_A, JANE, {
          allow: false,
          reason: 'outbound_disabled',
          nextAttemptAt: null,
        });
        expect(await c.create(followUp(jane))).toEqual({ created: false, reason: 'outbound_disabled' });
        expect(await c.open(JANE)).toEqual([]);
      });

      test('a window, cap or retry answer from mayCall is left to the dialer: the task is made, due as asked (11.2 steps 5 to 7; 10.4)', async (c) => {
        const jane = await c.contact(JANE);
        await c.driver.setMayCallAnswer(ORG_A, JANE, {
          allow: false,
          reason: 'outside_calling_hours',
          nextAttemptAt: later(20 * HOUR_MS),
        });
        expect(await c.made(followUp(jane))).toMatchObject({ status: 'scheduled', nextAttemptAt: NOW });
        await c.driver.setMayCallAnswer(ORG_A, JANE, {
          allow: false,
          reason: 'org_daily_cap',
          nextAttemptAt: later(DAY_MS),
        });
        expect((await c.create(followUp(jane))).created).toBe(true);
        expect(await c.open(JANE)).toHaveLength(2);
      });
    });

    describe('createCallback', () => {
      test('a callback runs on its own while auto-callback is on: scheduled callbackDelaySeconds after now, and automatic (OUT-8; QUESTIONS.md Q18)', async (c) => {
        const jane = await c.contact(JANE);
        await c.driver.setAutoCallback(ORG_A, true);
        const message = await c.driver.seedMessage(ORG_A, { from: JANE });
        const result = await c.callback({ messageId: message, phone: JANE, name: 'Jane Doe', goal: CALLBACK_GOAL });
        const due = later(c.callbackDelayMs);
        expect(result.callback).toBe('automatic');
        expect(result.task).toEqual({
          id: result.task.id,
          contactId: jane,
          phone: JANE,
          purpose: 'callback',
          goal: CALLBACK_GOAL,
          subject: { kind: 'message', id: message },
          campaignId: null,
          notBefore: due,
          notAfter: null,
          allowTransfer: false,
          status: 'scheduled',
          attempts: 0,
          routeFailures: 0,
          nextAttemptAt: due,
          lastAttemptAt: null,
          lastAttemptOutcome: null,
          lastCallId: null,
          lastReason: null,
          agentOutcome: null,
          note: null,
          outcome: null,
          createdAt: NOW,
        });
        expect(await c.get(result.task.id)).toEqual(result.task);
      });

      test('auto-callback is on unless the organization turned it off (8: "auto_callback (default on)"; OUT-8)', async (c) => {
        await c.contact(JANE);
        const message = await c.driver.seedMessage(ORG_A, { from: JANE });
        const result = await c.callback({ messageId: message, phone: JANE, name: null, goal: CALLBACK_GOAL });
        expect(result.callback).toBe('automatic');
        expect(result.task.status).toBe('scheduled');
      });

      test('the dialer never rings a caller who may still be on the line: a callback is due only callbackDelaySeconds after it was asked (OUT-8; TaskServiceOptions; QUESTIONS.md Q111)', async (c) => {
        await c.contact(JANE);
        await c.driver.setAutoCallback(ORG_A, true);
        const message = await c.driver.seedMessage(ORG_A, { from: JANE });
        const { task } = await c.callback({ messageId: message, phone: JANE, name: null, goal: CALLBACK_GOAL });
        expect(await c.start(task.id)).toMatchObject({ started: false, why: 'not_due' });
        await c.advance(c.callbackDelayMs);
        expect((await c.start(task.id)).started).toBe(true);
      });

      test('with auto-callback off a callback is held for staff and never dialled: staff_will_call (OUT-8: "owners can turn it off"; QUESTIONS.md Q18)', async (c) => {
        await c.contact(JANE);
        await c.driver.setAutoCallback(ORG_A, false);
        const message = await c.driver.seedMessage(ORG_A, { from: JANE });
        const result = await c.callback({ messageId: message, phone: JANE, name: null, goal: CALLBACK_GOAL });
        expect(result.callback).toBe('staff_will_call');
        expect(result.task).toMatchObject({
          purpose: 'callback',
          status: 'held',
          notBefore: later(c.callbackDelayMs),
          nextAttemptAt: null,
        });
        expect(result.task.subject).toEqual({ kind: 'message', id: message });
        await c.advance(c.callbackDelayMs + HOUR_MS);
        expect(await c.start(result.task.id)).toMatchObject({ started: false, why: 'not_scheduled' });
        expect(await c.get(result.task.id)).toEqual(result.task);
      });

      test("a callback is held for staff while mayCall has a standing reason, but a window or cap that names a next time doesn't hold it (QUESTIONS.md Q18; 11.2)", async (c) => {
        await c.contact(JANE);
        await c.contact(JOHN, 'John Roe');
        await c.driver.setAutoCallback(ORG_A, true);
        await c.driver.setMayCallAnswer(ORG_A, JANE, { allow: false, reason: 'outbound_paused', nextAttemptAt: null });
        await c.driver.setMayCallAnswer(ORG_A, JOHN, {
          allow: false,
          reason: 'outside_calling_hours',
          nextAttemptAt: later(18 * HOUR_MS),
        });
        const fromJane = await c.driver.seedMessage(ORG_A, { from: JANE });
        const held = await c.callback({ messageId: fromJane, phone: JANE, name: null, goal: CALLBACK_GOAL });
        expect(held.callback).toBe('staff_will_call');
        expect(held.task).toMatchObject({ status: 'held', nextAttemptAt: null });
        const fromJohn = await c.driver.seedMessage(ORG_A, { from: JOHN });
        const automatic = await c.callback({ messageId: fromJohn, phone: JOHN, name: null, goal: CALLBACK_GOAL });
        expect(automatic.callback).toBe('automatic');
        expect(automatic.task).toMatchObject({ status: 'scheduled', nextAttemptAt: later(c.callbackDelayMs) });
      });

      test("a callback mayCall refuses with no next time to try is held for staff, whatever the reason: it can't be placed as things stand, so it is never promised as automatic (MayCallResult; QUESTIONS.md Q231)", async (c) => {
        await c.contact(JANE);
        await c.contact(JOHN, 'John Roe');
        await c.driver.setAutoCallback(ORG_A, true);
        // What mayCall answers for an organization with no opening hours: a window that never opens.
        await c.driver.setMayCallAnswer(ORG_A, JANE, { allow: false, reason: 'not_before', nextAttemptAt: null });
        await c.driver.setMayCallAnswer(ORG_A, JOHN, { allow: false, reason: 'org_closed', nextAttemptAt: null });
        for (const phone of [JANE, JOHN]) {
          const message = await c.driver.seedMessage(ORG_A, { from: phone });
          const held = await c.callback({ messageId: message, phone, name: null, goal: CALLBACK_GOAL });
          expect([phone, held.callback, held.task.status, held.task.nextAttemptAt]).toEqual([
            phone,
            'staff_will_call',
            'held',
            null,
          ]);
          await c.advance(c.callbackDelayMs);
          expect(await c.start(held.task.id)).toMatchObject({ started: false, why: 'not_scheduled' });
        }
      });

      test("a callback calls the organization's contact with that number, or one made with the caller's name (8 contacts; OUT-8)", async (c) => {
        const jane = await c.contact(JANE);
        const fromJane = await c.driver.seedMessage(ORG_A, { from: JANE });
        const known = await c.callback({ messageId: fromJane, phone: JANE, name: 'Janet', goal: CALLBACK_GOAL });
        expect(known.task).toMatchObject({ contactId: jane, phone: JANE });
        const fromSam = await c.driver.seedMessage(ORG_A, { from: SAM });
        const unknown = await c.callback({ messageId: fromSam, phone: SAM, name: 'Sam Poe', goal: CALLBACK_GOAL });
        expect(unknown.task.phone).toBe(SAM);
        expect(unknown.task.contactId).not.toBe(jane);
        const again = await c.driver.seedMessage(ORG_A, { from: SAM });
        const second = await c.callback({ messageId: again, phone: SAM, name: null, goal: CALLBACK_GOAL });
        expect(second.task.contactId).toBe(unknown.task.contactId);
        expect((await c.create(followUp(unknown.task.contactId))).created).toBe(true);
      });

      test(
        "the contact a callback makes keeps the caller's name, and an existing contact keeps its own (8 contacts; OUT-8)",
        async (c) => {
          const contactByPhone = driverMethod(c.driver, 'contactByPhone');
          const jane = await c.contact(JANE);
          const fromJane = await c.driver.seedMessage(ORG_A, { from: JANE });
          await c.callback({ messageId: fromJane, phone: JANE, name: 'Janet', goal: CALLBACK_GOAL });
          const fromSam = await c.driver.seedMessage(ORG_A, { from: SAM });
          const made = await c.callback({ messageId: fromSam, phone: SAM, name: 'Sam Poe', goal: CALLBACK_GOAL });
          expect(await contactByPhone(ORG_A, SAM)).toEqual({ id: made.task.contactId, name: 'Sam Poe' });
          expect(await contactByPhone(ORG_A, JANE)).toEqual({ id: jane, name: 'Jane Doe' });
        },
        'contacts',
      );

      test("a message that doesn't exist is refused: not_found (11.1: the request is the callback's basis)", async (c) => {
        expect(
          await refusal(
            c.callback({ messageId: 'msg_missing_tasks_contract', phone: JANE, name: null, goal: CALLBACK_GOAL }),
          ),
        ).toBe('not_found');
        expect(await c.open(JANE)).toEqual([]);
      });

      test("createCallback checks only that the message exists, not create's request: takeMessage calls it before the answer sets the message's callback (OUT-8; MessageService.takeMessage; QUESTIONS.md Q18, Q160)", async (c) => {
        await c.contact(JANE);
        const message = await c.driver.seedMessage(ORG_A, { from: JANE, callback: 'not_requested' });
        const result = await c.callback({ messageId: message, phone: JANE, name: null, goal: CALLBACK_GOAL });
        expect([result.callback, result.task.status]).toEqual(['automatic', 'scheduled']);
        expect(result.task.subject).toEqual({ kind: 'message', id: message });
      });
    });

    describe('get and listOpenForNumber', () => {
      test("get answers null for a task that doesn't exist (W2-TASK)", async (c) => {
        expect(await c.get('task_missing_tasks_contract')).toBeNull();
      });

      test('listOpenForNumber lists the number\'s held, scheduled and in-progress tasks, newest first (9.1 "Call-backs"; OUT-5)', async (c) => {
        const jane = await c.contact(JANE);
        const john = await c.contact(JOHN, 'John Roe');
        const first = await c.made(followUp(jane));
        await c.advance(MINUTE_MS);
        const finished = await c.made(followUp(jane));
        await c.advance(MINUTE_MS);
        await c.driver.setAutoCallback(ORG_A, false);
        const message = await c.driver.seedMessage(ORG_A, { from: JANE });
        const held = (await c.callback({ messageId: message, phone: JANE, name: null, goal: CALLBACK_GOAL })).task;
        await c.advance(MINUTE_MS);
        const last = await c.made(followUp(jane));
        await c.made(followUp(john));
        await c.claim(first.id);
        await c.claim(finished.id);
        await c.finish(finished.id, called('call_list_finished', 'completed'));
        const open = await c.open(JANE);
        expect(open.map((task) => [task.id, task.status])).toEqual([
          [last.id, 'scheduled'],
          [held.id, 'held'],
          [first.id, 'in_progress'],
        ]);
        expect(open[0]).toEqual(await c.get(last.id));
        expect(await c.open(SAM)).toEqual([]);
      });
    });

    describe('setOutcome', () => {
      test("setTaskOutcome keeps the agent's outcome and note on the attempt in progress, and the task takes it when the attempt finishes (10.3; OUT-4; QUESTIONS.md Q20)", async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        await c.claim(task.id);
        await c.setOutcome(outboundCall(ORG_A, 'call_outcome_1', task.id, JANE), {
          outcome: 'completed',
          note: 'Will pick it up on Friday.',
        });
        expect(await c.get(task.id)).toMatchObject({
          status: 'in_progress',
          agentOutcome: 'completed',
          note: 'Will pick it up on Friday.',
          attempts: 0,
          outcome: null,
        });
        const finished = await c.finish(task.id, called('call_outcome_1', 'failed'));
        expect(finished).toMatchObject({
          status: 'done',
          outcome: 'completed',
          lastAttemptOutcome: 'completed',
          agentOutcome: null,
          note: 'Will pick it up on Friday.',
        });
      });

      test('setTaskOutcome again on the call replaces both the outcome and the note, a note left out too (10.3)', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        await c.claim(task.id);
        const call = outboundCall(ORG_A, 'call_outcome_2', task.id, JANE);
        await c.setOutcome(call, { outcome: 'completed', note: 'Says yes.' });
        await c.setOutcome(call, { outcome: 'failed', note: 'Changed their mind.' });
        expect(await c.get(task.id)).toMatchObject({ agentOutcome: 'failed', note: 'Changed their mind.' });
        await c.setOutcome(call, { outcome: 'failed' });
        expect(await c.get(task.id)).toMatchObject({ agentOutcome: 'failed', note: null });
        expect(await c.finish(task.id, called('call_outcome_2', 'completed'))).toMatchObject({
          status: 'done',
          outcome: 'failed',
          note: null,
        });
      });

      test("the agent's outcome decides whether the task is tried again: a voicemail it heard is retried (OUT-4; 11.2 step 7)", async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        await c.claim(task.id);
        await c.setOutcome(outboundCall(ORG_A, 'call_outcome_3', task.id, JANE), { outcome: 'voicemail' });
        const after = await c.finish(task.id, called('call_outcome_3', 'completed'));
        expect(after).toMatchObject({
          status: 'scheduled',
          attempts: 1,
          lastAttemptOutcome: 'voicemail',
          outcome: null,
        });
      });

      test("an outcome set on another call doesn't count for this attempt (9.2; 10.3 setTaskOutcome)", async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        await c.claim(task.id);
        await c.setOutcome(outboundCall(ORG_A, 'call_outcome_stale', task.id, JANE), { outcome: 'opted_out' });
        expect(await c.finish(task.id, called('call_outcome_fresh', 'completed'))).toMatchObject({
          status: 'done',
          outcome: 'completed',
          lastAttemptOutcome: 'completed',
        });
      });

      test('setTaskOutcome is refused on an inbound call: not_allowed (10.3: not offered inbound)', async (c) => {
        const inbound: CallContext = {
          orgId: ORG_A,
          agentId: AGENT,
          callId: 'call_outcome_inbound',
          direction: 'inbound',
          taskId: null,
          phone: JANE,
          keypad: true,
        };
        expect(await refusal(c.setOutcome(inbound, { outcome: 'completed' }))).toBe('not_allowed');
      });

      test('setTaskOutcome is refused while the task has no attempt in progress: conflict (QUESTIONS.md Q20)', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        expect(
          await refusal(
            c.setOutcome(outboundCall(ORG_A, 'call_outcome_early', task.id, JANE), { outcome: 'completed' }),
          ),
        ).toBe('conflict');
        await c.claim(task.id);
        await c.finish(task.id, called('call_outcome_4', 'completed'));
        expect(
          await refusal(c.setOutcome(outboundCall(ORG_A, 'call_outcome_4', task.id, JANE), { outcome: 'failed' })),
        ).toBe('conflict');
        expect(await c.get(task.id)).toMatchObject({ status: 'done', outcome: 'completed', agentOutcome: null });
      });

      test("setTaskOutcome for a task that doesn't exist is refused: not_found (10.3)", async (c) => {
        const call = outboundCall(ORG_A, 'call_outcome_missing', 'task_missing_tasks_contract', JANE);
        expect(await refusal(c.setOutcome(call, { outcome: 'completed' }))).toBe('not_found');
      });

      test('setTaskOutcome opted_out records "stop calling me" for the callee\'s number, with the call as its source and the agent\'s note, or else a fixed sentence, as its wording, as it keeps the outcome (tools.ts setTaskOutcome; 11.3 "Opt-out"; L-1, L-2; QUESTIONS.md Q20)', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        await c.claim(task.id);
        await c.advance(MINUTE_MS);
        const note = 'Asked us to stop calling.';
        await c.setOutcome(outboundCall(ORG_A, 'call_opt_out_1', task.id, JANE), { outcome: 'opted_out', note });
        const [record, ...more] = await c.driver.consentHistory(ORG_A, JANE);
        expect(more).toEqual([]);
        expect(record).toMatchObject({ phone: JANE, channel: 'voice', purpose: 'any', status: 'withdrawn', at: c.now });
        expect(record?.source).toEqual({ kind: 'call', ref: 'call_opt_out_1' });
        expect(record?.wording).toBe(note);
        expect(await c.get(task.id)).toMatchObject({ status: 'in_progress', agentOutcome: 'opted_out', note });
        const johns = await c.made(followUp(await c.contact(JOHN, 'John Roe')));
        await c.claim(johns.id);
        await c.setOutcome(outboundCall(ORG_A, 'call_opt_out_8', johns.id, JOHN), { outcome: 'opted_out' });
        const [fixed, ...others] = await c.stopCalling(JOHN);
        expect(others).toEqual([]);
        expect(fixed?.source).toEqual({ kind: 'call', ref: 'call_opt_out_8' });
        expect(fixed?.wording.trim().length ?? 0).toBeGreaterThan(0);
      });

      test('setTaskOutcome opted_out records "stop calling me" once per call: not when the call already recorded it, nor when set again, but one another call recorded doesn\'t count (tools.ts setTaskOutcome)', async (c) => {
        const stop: RecordPreferenceInput = {
          channel: 'voice',
          purpose: 'any',
          status: 'withdrawn',
          wording: 'Callee: "Stop calling me." Agent: "Understood, we will not call you again."',
        };
        const jane = await c.contact(JANE);
        const john = await c.contact(JOHN, 'John Roe');
        const sam = await c.contact(SAM, 'Sam Poe');
        const janes = await c.made(followUp(jane));
        await c.claim(janes.id);
        const call = outboundCall(ORG_A, 'call_opt_out_2', janes.id, JANE);
        await c.recordPreference(call, stop);
        await c.setOutcome(call, { outcome: 'opted_out' });
        expect((await c.stopCalling(JANE)).map((record) => record.source)).toEqual([
          { kind: 'call', ref: 'call_opt_out_2' },
        ]);
        const johns = await c.made(followUp(john));
        await c.claim(johns.id);
        const again = outboundCall(ORG_A, 'call_opt_out_3', johns.id, JOHN);
        await c.setOutcome(again, { outcome: 'opted_out' });
        await c.setOutcome(again, { outcome: 'opted_out', note: 'Said it twice.' });
        expect(await c.stopCalling(JOHN)).toHaveLength(1);
        const sams = await c.made(followUp(sam));
        await c.claim(sams.id);
        const earlier: CallContext = {
          orgId: ORG_A,
          agentId: AGENT,
          callId: 'call_opt_out_earlier',
          direction: 'inbound',
          taskId: null,
          phone: SAM,
          keypad: true,
        };
        await c.recordPreference(earlier, stop);
        await c.advance(MINUTE_MS);
        await c.setOutcome(outboundCall(ORG_A, 'call_opt_out_7', sams.id, SAM), { outcome: 'opted_out' });
        expect((await c.stopCalling(SAM)).map((record) => record.source)).toEqual([
          { kind: 'call', ref: 'call_opt_out_earlier' },
          { kind: 'call', ref: 'call_opt_out_7' },
        ]);
      });

      test('only opted_out records a withdrawal, and a refused setTaskOutcome records nothing (tools.ts setTaskOutcome; 10.3)', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        const optOut: SetTaskOutcomeInput = { outcome: 'opted_out', note: 'Asked us to stop calling.' };
        const early = outboundCall(ORG_A, 'call_opt_out_4', task.id, JANE);
        expect(await refusal(c.setOutcome(early, optOut))).toBe('conflict');
        const missing = outboundCall(ORG_A, 'call_opt_out_5', 'task_missing_tasks_contract', JANE);
        expect(await refusal(c.setOutcome(missing, optOut))).toBe('not_found');
        const inbound: CallContext = {
          orgId: ORG_A,
          agentId: AGENT,
          callId: 'call_opt_out_inbound',
          direction: 'inbound',
          taskId: null,
          phone: JANE,
          keypad: true,
        };
        expect(await refusal(c.setOutcome(inbound, optOut))).toBe('not_allowed');
        await c.claim(task.id);
        const call = outboundCall(ORG_A, 'call_opt_out_6', task.id, JANE);
        for (const outcome of ['completed', 'voicemail', 'failed'] as const) {
          await c.setOutcome(call, { outcome, note: 'Nothing about calls.' });
        }
        expect(await c.driver.consentHistory(ORG_A, JANE)).toEqual([]);
      });
    });

    describe('startAttempt', () => {
      test('a due scheduled task is claimed for one attempt: in_progress, with no attempt counted yet (20.5 W2-DIAL "claims due tasks"; 9.2)', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        const start = await c.start(task.id);
        expect(start).toEqual({ started: true, task: { ...task, status: 'in_progress', nextAttemptAt: null } });
        expect(await c.get(task.id)).toEqual(start.task);
      });

      test("a task isn't claimed before next_attempt_at: not_due, and nothing changes (10.4 next_attempt_at)", async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane, { notBefore: later(HOUR_MS) }));
        expect(await c.start(task.id)).toEqual({ started: false, why: 'not_due', task });
        await c.advance(HOUR_MS - 1);
        expect((await c.start(task.id)).started).toBe(false);
        await c.advance(1);
        expect((await c.start(task.id)).started).toBe(true);
      });

      test('a task in progress is not claimed again: claimed (9.2; 20.5 W2-DIAL "no phone rung twice")', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        const claimed = await c.claim(task.id);
        expect(await c.start(task.id)).toEqual({ started: false, why: 'claimed', task: claimed });
      });

      test('of concurrent claims of one task exactly one starts it (20.5 W2-DIAL "no phone rung twice")', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        await expectConcurrentTransactions(c.driver, ORG_A);
        const starts = await Promise.all([1, 2, 3, 4, 5].map(() => c.start(task.id)));
        expect(starts.filter((start) => start.started)).toHaveLength(1);
        for (const start of starts) {
          if (!start.started) expect(start.why).toBe('claimed');
        }
        expect(await c.get(task.id)).toMatchObject({ status: 'in_progress', attempts: 0 });
      });

      test('a done, expired or not-callable task is never claimed again: not_scheduled (OUT-4; 11.2)', async (c) => {
        const jane = await c.contact(JANE);
        const done = await c.made(followUp(jane));
        await c.claim(done.id);
        await c.finish(done.id, called('call_start_done', 'completed'));
        const expired = await c.made(followUp(jane));
        await c.claim(expired.id);
        await c.finish(expired.id, skipped('expired', null));
        const blocked = await c.made(followUp(jane));
        await c.claim(blocked.id);
        await c.finish(blocked.id, skipped('contact_blocked', null));
        await c.advance(DAY_MS);
        for (const id of [done.id, expired.id, blocked.id]) {
          const start = await c.start(id);
          expect(start).toMatchObject({ started: false, why: 'not_scheduled' });
          expect(start.task).toEqual(await c.get(id));
        }
      });

      test(
        'a cancelled task is never claimed: not_scheduled (10.4 POST /v1/call-tasks/{id}/cancel)',
        async (c) => {
          const cancelTask = driverMethod(c.driver, 'cancelTask');
          const jane = await c.contact(JANE);
          const task = await c.made(followUp(jane));
          await cancelTask(ORG_A, task.id);
          expect(await c.start(task.id)).toMatchObject({
            started: false,
            why: 'not_scheduled',
            task: { status: 'cancelled' },
          });
          expect(await c.open(JANE)).toEqual([]);
        },
        'cancel',
      );

      test("startAttempt refuses a task that doesn't exist: not_found (20.5 W2-DIAL)", async (c) => {
        expect(await refusal(c.start('task_missing_tasks_contract'))).toBe('not_found');
      });
    });

    describe('finishAttempt', () => {
      test('an attempt that completes ends the task done, counting one attempt with its call and the time it started (OUT-4; 9.2 "outcome, usage, task status")', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        await c.claim(task.id);
        await c.advance(5 * MINUTE_MS);
        const done = await c.finish(task.id, called('call_finish_1', 'completed'));
        expect(done).toEqual({
          ...task,
          status: 'done',
          attempts: 1,
          nextAttemptAt: null,
          lastAttemptAt: NOW,
          lastAttemptOutcome: 'completed',
          lastCallId: 'call_finish_1',
          lastReason: null,
          agentOutcome: null,
          note: null,
          outcome: 'completed',
        });
        expect(await c.get(task.id)).toEqual(done);
      });

      test('failed and opted_out end the task too (OUT-4)', async (c) => {
        const jane = await c.contact(JANE);
        for (const outcome of ['failed', 'opted_out'] as const) {
          const task = await c.made(followUp(jane));
          await c.claim(task.id);
          expect(await c.finish(task.id, called(`call_finish_${outcome}`, outcome))).toMatchObject({
            status: 'done',
            attempts: 1,
            outcome,
            nextAttemptAt: null,
          });
        }
      });

      test('no answer, busy or a voicemail is tried again at least 4 hours after the attempt started (11.2 step 7: "at least 4 hours apart")', async (c) => {
        const people: ReadonlyArray<[E164, string, TaskOutcome]> = [
          [JANE, 'Jane Doe', 'no_answer'],
          [JOHN, 'John Roe', 'busy'],
          [SAM, 'Sam Poe', 'voicemail'],
        ];
        for (const [phone, name, outcome] of people) {
          const task = await c.made(followUp(await c.contact(phone, name)));
          const claimedAt = c.now;
          await c.claim(task.id);
          await c.advance(2 * MINUTE_MS);
          const after = await c.finish(task.id, called(`call_retry_${outcome}`, outcome));
          expect(after).toMatchObject({
            status: 'scheduled',
            attempts: 1,
            lastAttemptAt: claimedAt,
            lastAttemptOutcome: outcome,
            lastCallId: `call_retry_${outcome}`,
            outcome: null,
          });
          expect(after.nextAttemptAt?.getTime() ?? 0).toBeGreaterThanOrEqual(
            claimedAt.getTime() + OUTBOUND_RETRIES.MIN_GAP_MS,
          );
          expect(await c.start(task.id)).toMatchObject({ started: false, why: 'not_due' });
        }
      });

      test(`a task that used its ${OUTBOUND_CAPS.ATTEMPTS_PER_TASK} attempts ends with the last outcome (11.2 step 6: "3 attempts per task")`, async (c) => {
        const jane = await c.contact(JANE);
        let task = await c.made(followUp(jane));
        for (let attempt = 1; attempt <= OUTBOUND_CAPS.ATTEMPTS_PER_TASK; attempt += 1) {
          await c.untilDue(task);
          await c.claim(task.id);
          task = await c.finish(task.id, called(`call_cap_${attempt}`, 'no_answer'));
          expect(task.attempts).toBe(attempt);
          expect(task.status).toBe(attempt < OUTBOUND_CAPS.ATTEMPTS_PER_TASK ? 'scheduled' : 'done');
        }
        expect(task).toMatchObject({ status: 'done', outcome: 'no_answer', nextAttemptAt: null });
      });

      test('a retry that would come after not_after expires the task with the attempt\'s outcome (11.2 step 7: "the task expires at not_after")', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane, { notAfter: later(3 * HOUR_MS) }));
        await c.claim(task.id);
        expect(await c.finish(task.id, called('call_expire_1', 'busy'))).toMatchObject({
          status: 'expired',
          attempts: 1,
          outcome: 'busy',
          lastAttemptOutcome: 'busy',
          nextAttemptAt: null,
        });
      });

      test('a skipped attempt is scheduled at the next time it carries and counts no attempt (9.2; 11.2)', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        await c.claim(task.id);
        const next = later(5 * HOUR_MS);
        expect(await c.finish(task.id, skipped('outside_calling_hours', next))).toEqual({
          ...task,
          status: 'scheduled',
          nextAttemptAt: next,
          lastReason: 'outside_calling_hours',
        });
      });

      test('a task whose routes keep failing before ringing ends as failed: each route_failed skip counts in routeFailures, and the one that reaches ROUTE_FAILED_SKIPS_PER_TASK ends it, next time or not (QUESTIONS.md Q232)', async (c) => {
        const sam = await c.contact(SAM, 'Sam Poe');
        await c.driver.setAutoCallback(ORG_A, true);
        const message = await c.driver.seedMessage(ORG_A, { from: SAM });
        const { task } = await c.callback({ messageId: message, phone: SAM, name: null, goal: CALLBACK_GOAL });
        expect(task).toMatchObject({ contactId: sam, notAfter: null, routeFailures: 0 });
        await c.advance(c.callbackDelayMs);
        const limit = OUTBOUND_RETRIES.ROUTE_FAILED_SKIPS_PER_TASK;
        for (let skip = 1; skip < limit; skip += 1) {
          await c.claim(task.id);
          // Another skip between the failed routes doesn't reset the count.
          const waiting = await c.finish(task.id, skipped('org_concurrent_cap', later(MINUTE_MS)));
          expect(waiting).toMatchObject({ status: 'scheduled', routeFailures: skip - 1 });
          await c.advance(MINUTE_MS);
          await c.claim(task.id);
          const again = await c.finish(task.id, skipped('route_failed', later(5 * MINUTE_MS)));
          expect([skip, again.status, again.routeFailures, again.attempts, again.lastReason]).toEqual([
            skip,
            'scheduled',
            skip,
            0,
            'route_failed',
          ]);
          await c.advance(5 * MINUTE_MS);
        }
        await c.claim(task.id);
        expect(await c.finish(task.id, skipped('route_failed', later(5 * MINUTE_MS)))).toMatchObject({
          status: 'done',
          outcome: 'failed',
          routeFailures: limit,
          attempts: 0,
          nextAttemptAt: null,
          lastReason: 'route_failed',
        });
        await c.advance(DAY_MS);
        expect(await c.start(task.id)).toMatchObject({ started: false, why: 'not_scheduled' });
      });

      test('a skipped attempt without a next time ends the task: not_callable, a feature reason with no way back included, or expired for the reason expired (11.2; 10.4; QUESTIONS.md Q193)', async (c) => {
        const jane = await c.contact(JANE);
        const reasons = ['do_not_call', 'outbound_disabled', 'outbound_not_in_plan', 'purpose_not_in_plan'] as const;
        for (const reason of reasons) {
          const blocked = await c.made(followUp(jane));
          await c.claim(blocked.id);
          const ended = await c.finish(blocked.id, skipped(reason, null));
          expect([reason, ended.status, ended.lastReason]).toEqual([reason, 'not_callable', reason]);
          expect(ended).toMatchObject({ attempts: 0, nextAttemptAt: null, outcome: null });
        }
        const late = await c.made(followUp(jane));
        await c.claim(late.id);
        expect(await c.finish(late.id, skipped('expired', null))).toMatchObject({
          status: 'expired',
          lastReason: 'expired',
          nextAttemptAt: null,
          outcome: null,
        });
      });

      test('a task skipped for a pause, a suspension or new terms waits: the dialer passes the time it will check again, and the task is scheduled then, unless its not_after comes first (14.5 "Paid: back to active"; QUESTIONS.md Q193)', async (c) => {
        const jane = await c.contact(JANE);
        const next = later(HOUR_MS);
        for (const reason of ['outbound_paused', 'org_suspended', 'terms_not_accepted'] as const) {
          const task = await c.made(followUp(jane));
          await c.claim(task.id);
          expect([reason, await c.finish(task.id, skipped(reason, next))]).toEqual([
            reason,
            { ...task, status: 'scheduled', nextAttemptAt: next, lastReason: reason },
          ]);
          const ending = await c.made(followUp(jane, { notAfter: later(MINUTE_MS) }));
          await c.claim(ending.id);
          const expired = await c.finish(ending.id, skipped(reason, next));
          expect([reason, expired.status, expired.lastReason, expired.nextAttemptAt]).toEqual([
            reason,
            'expired',
            reason,
            null,
          ]);
        }
      });

      test('a skipped attempt whose next time is after not_after expires the task (11.2 step 7)', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane, { notAfter: later(3 * HOUR_MS) }));
        await c.claim(task.id);
        expect(await c.finish(task.id, skipped('org_daily_cap', later(DAY_MS)))).toMatchObject({
          status: 'expired',
          lastReason: 'org_daily_cap',
          nextAttemptAt: null,
          attempts: 0,
          outcome: null,
        });
      });

      test('a skipped attempt whose next time is exactly not_after is still scheduled, and claimed then (QUESTIONS.md Q114)', async (c) => {
        const jane = await c.contact(JANE);
        const notAfter = later(3 * HOUR_MS);
        const task = await c.made(followUp(jane, { notAfter }));
        await c.claim(task.id);
        expect(await c.finish(task.id, skipped('org_daily_cap', notAfter))).toMatchObject({
          status: 'scheduled',
          nextAttemptAt: notAfter,
          lastReason: 'org_daily_cap',
        });
        await c.setNow(notAfter);
        expect((await c.start(task.id)).started).toBe(true);
      });

      test("after a call, a skipped attempt that expires the task keeps that call's outcome, and one that makes it not callable has none (10.4 outcome; 11.2 step 7)", async (c) => {
        const jane = await c.contact(JANE);
        const expiring = await c.made(followUp(jane, { notAfter: later(DAY_MS) }));
        const blocked = await c.made(followUp(jane, { notAfter: later(DAY_MS) }));
        await c.claim(expiring.id);
        await c.finish(expiring.id, called('call_skip_end_1', 'no_answer'));
        await c.claim(blocked.id);
        await c.finish(blocked.id, called('call_skip_end_2', 'busy'));
        await c.advance(OUTBOUND_RETRIES.MIN_GAP_MS);
        await c.claim(expiring.id);
        expect(await c.finish(expiring.id, skipped('outside_calling_hours', later(2 * DAY_MS)))).toMatchObject({
          status: 'expired',
          attempts: 1,
          lastAttemptOutcome: 'no_answer',
          lastReason: 'outside_calling_hours',
          nextAttemptAt: null,
          outcome: 'no_answer',
        });
        await c.claim(blocked.id);
        expect(await c.finish(blocked.id, skipped('do_not_call', null))).toMatchObject({
          status: 'not_callable',
          attempts: 1,
          lastAttemptOutcome: 'busy',
          lastReason: 'do_not_call',
          nextAttemptAt: null,
          outcome: null,
        });
      });

      test("a skipped attempt keeps the last call's count, call and outcome, and the next call placed clears its reason (9.2; 10.4)", async (c) => {
        const jane = await c.contact(JANE);
        let task = await c.made(followUp(jane));
        await c.claim(task.id);
        task = await c.finish(task.id, called('call_keep_1', 'no_answer'));
        await c.untilDue(task);
        await c.claim(task.id);
        const next = new Date(c.now.getTime() + HOUR_MS);
        task = await c.finish(task.id, skipped('route_failed', next));
        expect(task).toMatchObject({
          status: 'scheduled',
          attempts: 1,
          lastCallId: 'call_keep_1',
          lastAttemptAt: NOW,
          lastAttemptOutcome: 'no_answer',
          lastReason: 'route_failed',
          nextAttemptAt: next,
        });
        await c.untilDue(task);
        await c.claim(task.id);
        expect(await c.finish(task.id, called('call_keep_2', 'completed'))).toMatchObject({
          status: 'done',
          attempts: 2,
          lastCallId: 'call_keep_2',
          lastReason: null,
          outcome: 'completed',
        });
      });

      test('finishing again for the call that finished the attempt answers the task unchanged (9.2: a retried finish)', async (c) => {
        const jane = await c.contact(JANE);
        const done = await c.made(followUp(jane));
        await c.claim(done.id);
        const first = await c.finish(done.id, called('call_again_1', 'completed'));
        await c.advance(MINUTE_MS);
        expect(await c.finish(done.id, called('call_again_1', 'failed'))).toEqual(first);
        const retried = await c.made(followUp(jane));
        await c.claim(retried.id);
        const scheduled = await c.finish(retried.id, called('call_again_2', 'no_answer'));
        expect(await c.finish(retried.id, called('call_again_2', 'no_answer'))).toEqual(scheduled);
        expect(await c.get(retried.id)).toEqual(scheduled);
      });

      test('finishAttempt is refused when no attempt is in progress: conflict (9.2)', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        expect(await refusal(c.finish(task.id, skipped('route_failed', later(HOUR_MS))))).toBe('conflict');
        expect(await refusal(c.finish(task.id, called('call_conflict_1', 'completed')))).toBe('conflict');
        expect(await c.get(task.id)).toEqual(task);
      });

      test("finishAttempt refuses a task that doesn't exist: not_found (9.2)", async (c) => {
        expect(await refusal(c.finish('task_missing_tasks_contract', called('call_missing', 'completed')))).toBe(
          'not_found',
        );
      });
    });

    describe('eraseContact', () => {
      test('erases every task the contact has: the open ones are cancelled, then all are deleted, and other contacts\' tasks stay (12 "Erasing a person")', async (c) => {
        const jane = await c.contact(JANE);
        const john = await c.contact(JOHN, 'John Roe');
        const scheduled = await c.made(followUp(jane, { notBefore: later(HOUR_MS) }));
        await c.driver.setAutoCallback(ORG_A, false);
        const message = await c.driver.seedMessage(ORG_A, { from: JANE });
        const held = (await c.callback({ messageId: message, phone: JANE, name: null, goal: CALLBACK_GOAL })).task;
        expect(held).toMatchObject({ contactId: jane, status: 'held' });
        const done = await c.made(followUp(jane));
        await c.claim(done.id);
        await c.finish(done.id, called('call_erase_done', 'completed'));
        const expired = await c.made(followUp(jane));
        await c.claim(expired.id);
        await c.finish(expired.id, skipped('expired', null));
        const blocked = await c.made(followUp(jane));
        await c.claim(blocked.id);
        await c.finish(blocked.id, skipped('contact_blocked', null));
        const johns = await c.made(followUp(john));
        const janes = [scheduled.id, held.id, done.id, expired.id, blocked.id];

        const erased = await c.erase(jane);
        expect([...erased.deleted].sort()).toEqual([...janes].sort());
        expect([...erased.cancelled].sort()).toEqual([scheduled.id, held.id].sort());
        for (const id of janes) expect(await c.get(id)).toBeNull();
        expect(await c.open(JANE)).toEqual([]);
        await c.advance(2 * HOUR_MS);
        expect(await refusal(c.start(scheduled.id))).toBe('not_found');
        expect(await c.get(johns.id)).toEqual(johns);
        expect(await c.erase(jane)).toEqual({ deleted: [], cancelled: [] });
      });

      test('is refused while one of the contact\'s tasks is in progress: conflict, and nothing changes until the attempt finishes (12 "Erasing a person")', async (c) => {
        const jane = await c.contact(JANE);
        const calling = await c.made(followUp(jane));
        const waiting = await c.made(followUp(jane, { notBefore: later(HOUR_MS) }));
        const claimed = await c.claim(calling.id);
        expect(await refusal(c.erase(jane))).toBe('conflict');
        expect(await c.get(calling.id)).toEqual(claimed);
        expect(await c.get(waiting.id)).toEqual(waiting);
        await c.finish(calling.id, called('call_erase_in_progress', 'completed'));
        const erased = await c.erase(jane);
        expect([...erased.deleted].sort()).toEqual([calling.id, waiting.id].sort());
        expect(erased.cancelled).toEqual([waiting.id]);
      });

      test('of an erase and a claim at the same time, either the claim wins and the erase is refused, or the erase wins and the claim finds no task (12 "Erasing a person"; 9.2)', async (c) => {
        const jane = await c.contact(JANE);
        const task = await c.made(followUp(jane));
        await expectConcurrentTransactions(c.driver, ORG_A);
        const [erase, start] = await Promise.allSettled([c.erase(jane), c.start(task.id)]);
        if (start.status === 'fulfilled' && start.value.started) {
          expect(erase.status === 'rejected' && isDomainError(erase.reason) && erase.reason.code).toBe('conflict');
          expect(await c.get(task.id)).toMatchObject({ status: 'in_progress' });
        } else {
          expect(erase).toEqual({ status: 'fulfilled', value: { deleted: [task.id], cancelled: [task.id] } });
          expect(start.status === 'rejected' && isDomainError(start.reason) && start.reason.code).toBe('not_found');
          expect(await c.get(task.id)).toBeNull();
        }
      });

      test('a contact with no task, an unknown contact and another organization\'s contact erase nothing (12; AGENTS.md "Tenant isolation")', async (c) => {
        const jane = await c.contact(JANE);
        expect(await c.erase(jane)).toEqual({ deleted: [], cancelled: [] });
        const task = await c.made(followUp(jane));
        expect(await c.erase(jane, ORG_B)).toEqual({ deleted: [], cancelled: [] });
        expect(await c.erase('con_missing_tasks_contract')).toEqual({ deleted: [], cancelled: [] });
        expect(await c.get(task.id)).toEqual(task);
      });
    });

    test('one organization can\'t see, claim, finish or set the outcome of another\'s tasks, nor use its contacts or messages (12; AGENTS.md "Tenant isolation")', async (c) => {
      const jane = await c.contact(JANE);
      const task = await c.made(followUp(jane));
      const message = await c.driver.seedMessage(ORG_A, { from: JANE });
      expect(await c.get(task.id, ORG_B)).toBeNull();
      expect(await c.open(JANE, ORG_B)).toEqual([]);
      expect(await refusal(c.start(task.id, ORG_B))).toBe('not_found');
      expect(await refusal(c.create(followUp(jane), ORG_B))).toBe('not_found');
      expect(
        await refusal(c.callback({ messageId: message, phone: JANE, name: null, goal: CALLBACK_GOAL }, ORG_B)),
      ).toBe('not_found');
      await c.claim(task.id);
      expect(
        await refusal(c.setOutcome(outboundCall(ORG_B, 'call_isolation_b', task.id, JANE), { outcome: 'opted_out' })),
      ).toBe('not_found');
      expect(await refusal(c.finish(task.id, called('call_isolation_b', 'completed'), ORG_B))).toBe('not_found');
      expect(await c.get(task.id)).toMatchObject({ status: 'in_progress', agentOutcome: null, attempts: 0 });
      expect(await c.driver.consentHistory(ORG_A, JANE)).toEqual([]);
      expect(await c.driver.consentHistory(ORG_B, JANE)).toEqual([]);

      const theirs = await c.made(followUp(await c.contact(JANE, 'Jane Doe', ORG_B)), ORG_B);
      expect((await c.open(JANE, ORG_B)).map((open) => open.id)).toEqual([theirs.id]);
      expect((await c.open(JANE)).map((open) => open.id)).toEqual([task.id]);
    });
  });
}

/** The DomainError code the work was refused with, or `answered` when it wasn't refused (README rule 6). */
async function refusal(work: Promise<unknown>): Promise<DomainErrorCode | 'answered'> {
  try {
    await work;
  } catch (error) {
    if (isDomainError(error)) return error.code;
    throw error;
  }
  return 'answered';
}

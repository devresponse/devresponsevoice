// An in-memory TaskService (W2-TASK; OUT-1 to OUT-4, OUT-8; 10.3 setTaskOutcome; 10.4 "Call tasks";
// 11.2; 9.2) for the tests of the tool server, the dialer, the runner, call setup and the message
// service. Tasks, and the contacts, messages and appointments it reads, are kept per organization
// (`tx.orgId`), so another organization's task doesn't exist for a transaction (12).
//
// Deterministic: IDs come from counters (`task_1`, `con_1`, `msg_1`, `apt_1`…), every time from the
// clock it is given (stopped at 2026-01-01T00:00:00Z when none is), and the retry gap and the attempt
// cap from constants.ts (OUTBOUND_RETRIES, OUTBOUND_CAPS). It runs no job and no timer: the dialer's
// claims and finishes are what a test does with startAttempt and finishAttempt, and the next time to
// try after a skipped attempt is the one the finish carries (mayCall's, or the dialer's).
//
// Wiring with other fakes, where a lookup closes over a fake made after it (the type annotations
// break TypeScript's circular inference):
//
//   const consent = new FakeConsentService({ now: clock.now });
//   const tasks: FakeTaskService = new FakeTaskService({
//     callbackDelaySeconds: 900,
//     now: clock.now,
//     messages: { get: (tx, id) => messages.get(tx, id) },
//     mayCall: fakeTaskConsentBlocks(consent),
//     consent,
//   });
//   const messages: FakeMessageService = new FakeMessageService({ tasks, now: clock.now });

import {
  type AppointmentId,
  type CallContext,
  type CallId,
  type CallTaskId,
  type ContactId,
  type E164,
  E164Schema,
  type MessageId,
  type OrgId,
  type OrgTransaction,
} from '../common.ts';
import { OUTBOUND_CAPS, OUTBOUND_RETRIES } from '../constants.ts';
import type { AppointmentService } from '../domains/appointments.ts';
import type { ConsentRecord, ConsentService } from '../domains/consent.ts';
import { DomainError } from '../domains/errors.ts';
import type { MessageRecord, MessageService } from '../domains/messages.ts';
import {
  type MayCallResult,
  type MayCallStandingReason,
  MayCallStandingReasonSchema,
  type MayCallTask,
} from '../domains/rules.ts';
import {
  type CallbackTaskInput,
  type CallbackTaskResult,
  type CallTask,
  type CallTaskAttemptResult,
  type CallTaskCreateInput,
  type CallTaskCreateResult,
  type CallTaskErasure,
  type CallTaskFinishInput,
  type CallTaskReason,
  CallTaskReasonSchema,
  type CallTaskStart,
  type CallTaskStatus,
  type CallTaskSubject,
  CallTaskSubjectSchema,
  type TaskService,
  type TaskServiceOptions,
} from '../domains/tasks.ts';
import {
  type MessageCallback,
  MessageCallbackSchema,
  type OutboundPurpose,
  OutboundPurposeSchema,
  type SetTaskOutcomeInput,
  SetTaskOutcomeInputSchema,
  type TaskOutcome,
  TaskOutcomeSchema,
  type ToolOkOutput,
} from '../tools.ts';
import { FakeConsentService } from './consent.ts';

/**
 * mayCall (11.2) as FakeTaskService asks it when a task is made (TaskService.create and
 * createCallback): the task as it would be stored, read as mayCall reads it, and the time. Only a
 * standing reason (MayCallStandingReasonSchema: feature, number guard, blocks, consent) changes what
 * the fake does, as in the service; any other answer is left to the dialer. Any function fits: W2-RULES's
 * mayCall over inputs a test gathers, a stub, or `fakeTaskConsentBlocks` over a ConsentService.
 */
export type FakeTaskMayCall = (
  tx: OrgTransaction,
  task: MayCallTask,
  now: Date,
) => MayCallResult | Promise<MayCallResult>;

/** What FakeTaskService takes: the service's own options (TaskServiceOptions), and what it reads elsewhere. */
export interface FakeTaskServiceOptions extends TaskServiceOptions {
  /**
   * Stamps tasks and decides when one is due. Default: stopped at 2026-01-01T00:00:00Z, so that runs
   * are deterministic (README "Fakes"); a test that lets a task come due later, such as a callback
   * after `callbackDelaySeconds`, gives a clock it can move.
   */
  now?: () => Date;
  /**
   * `orgs.auto_callback` for every organization `setAutoCallback` hasn't set (8: "auto_callback
   * (default on)"; OUT-8). Default true.
   */
  autoCallback?: boolean;
  /**
   * mayCall's answer when a task is made, after the answers `setMayCallAnswer` set for its number.
   * Default: every task may be called.
   */
  mayCall?: FakeTaskMayCall;
  /**
   * Where a message subject is looked up (MessageService.get; 11.1), such as a FakeMessageService:
   * whether it exists and, for a callback made with `create`, its `callbackNumber` and `callback`.
   * Default: the messages `seedMessage` made.
   */
  messages?: Pick<MessageService, 'get'>;
  /**
   * Where an appointment subject and its owner are looked up (AppointmentService.get; OUT-2), such as
   * a FakeAppointmentService. Default: the appointments `seedAppointment` made.
   */
  appointments?: Pick<AppointmentService, 'get'>;
  /**
   * Where setTaskOutcome's `opted_out` is recorded as "stop calling me" (voice, any, withdrawn), and
   * where the fake looks for one the call already recorded (tools.ts SetTaskOutcomeInputSchema; 11.3;
   * L-2), such as the FakeConsentService a test reads. Default: a FakeConsentService of the fake's
   * own, on its clock, which nothing else reads.
   */
  consent?: Pick<ConsentService, 'recordFromCall' | 'history'>;
}

/** A contact as FakeTaskService keeps it (8 `contacts`: one per organization and number; Appendix B). */
export interface FakeTaskContact {
  id: ContactId;
  phone: E164;
  /** Null when the organization doesn't know it, such as a caller who gave no name (OUT-8). */
  name: string | null;
}

/** A contact for `FakeTaskService.seedContact`. */
export interface FakeTaskContactSeed {
  phone: E164;
  /** Default null. */
  name?: string | null;
  /** Default: the next free `con_N`. Give one to match a contact another fake already has. */
  id?: ContactId;
}

/**
 * A message for `FakeTaskService.seedMessage`: what create reads of a callback's message subject, the
 * request that is its consent basis (MessageRecord; 11.1; QUESTIONS.md Q18, Q160).
 */
export interface FakeTaskMessageSeed {
  /** Default: the next free `msg_N`. */
  id?: MessageId;
  /** The number to call back (MessageRecord `callbackNumber`). Default null: there is none. */
  callbackNumber?: E164 | null;
  /**
   * What happened to the callback (MessageRecord `callback`). Default `not_requested`. A `callback`
   * task stands on the message only when it is `automatic`, `staff_will_call` or `not_arranged` and `callbackNumber`
   * is the contact's number (TaskService.create).
   */
  callback?: MessageCallback;
}

/** What the fake reads of a message: the callback request a callback task's subject must be (11.1). */
type FakeTaskMessage = Pick<MessageRecord, 'callbackNumber' | 'callback'>;

/**
 * mayCall's blocks and consent checks that ConsentService answers (11.2 steps 3 and 4), in mayCall's
 * order, as a FakeTaskMayCall:
 *
 * 1. `do_not_call` while the number is on the organization's list (ConsentService.doNotCall);
 * 2. `opted_out` after an opt-out on any channel (ConsentService.optedOut);
 * 3. `consent_withdrawn` when ConsentService.taskConsent for the task's number and purpose is
 *    `withdrawn`;
 * 4. `no_consent` when it isn't `granted`, except for a callback whose subject is a message and that
 *    doesn't sell: the person's request is its basis, the message takeMessage gave createCallback or
 *    one create made sure asked for a callback to the task's number (11.1; 11.2 step 4; QUESTIONS.md
 *    Q160);
 *
 * and allow otherwise. The rest of mayCall is left out: the feature, the number guard and
 * `contact_blocked` (the contact's), the selling DNCL scrub (`dncl_scrub_stale`, `dncl_listed`), the
 * window, caps and retries. A test that needs them passes W2-RULES's mayCall, or a stub, as the
 * `mayCall` option. It is what a test wires when it needs recorded consent, "stop calling me" (L-2)
 * or an opt-out to decide which tasks are made and which callbacks are held.
 */
export function fakeTaskConsentBlocks(
  consent: Pick<ConsentService, 'doNotCall' | 'optedOut' | 'taskConsent'>,
): FakeTaskMayCall {
  const refuse = (reason: MayCallStandingReason): MayCallResult => ({ allow: false, reason, nextAttemptAt: null });
  return async (tx, task) => {
    if ((await consent.doNotCall(tx, task.phone)) !== null) return refuse('do_not_call');
    if (await consent.optedOut(tx, task.phone)) return refuse('opted_out');
    const status = await consent.taskConsent(tx, task.phone, task.purpose);
    if (status === 'withdrawn') return refuse('consent_withdrawn');
    const requested = task.purpose === 'callback' && task.subject?.kind === 'message' && !task.selling;
    if (status !== 'granted' && !requested) return refuse('no_consent');
    return { allow: true };
  };
}

/** A stored task with what the interface doesn't show. */
interface TaskRow {
  task: CallTask;
  /** Creation order, newest-first ties. */
  seq: number;
  /** When the attempt in progress was claimed; null when none is. */
  claimedAt: Date | null;
  /** The call that set `task.agentOutcome`; its outcome counts only for that call (9.2). */
  agentCallId: CallId | null;
}

/** One organization's data (12: everything is per organization). */
interface OrgTasks {
  tasks: Map<CallTaskId, TaskRow>;
  contacts: Map<ContactId, FakeTaskContact>;
  /** Each seeded appointment's owner. */
  appointments: Map<AppointmentId, ContactId>;
  /** Each seeded message's callback request. */
  messages: Map<MessageId, FakeTaskMessage>;
  /** `orgs.auto_callback`; null: the fake's default. */
  autoCallback: boolean | null;
  /** What mayCall answers for tasks to each number (setMayCallAnswer). */
  answers: Map<E164, MayCallResult>;
}

type OutboundCallContext = Extract<CallContext, { direction: 'outbound' }>;

/** The default clock's time: it never moves. */
const FAKE_TASKS_EPOCH_MS = Date.UTC(2026, 0, 1);
/** The wording of the "stop calling me" an `opted_out` without a note records (L-1: the proof). */
const STOP_CALLING_WORDING = 'The person asked not to be called again (setTaskOutcome: opted_out).';
const STANDING_REASONS: ReadonlySet<string> = new Set(MayCallStandingReasonSchema.options);
const OPEN_STATUSES: ReadonlySet<CallTaskStatus> = new Set<CallTaskStatus>(['held', 'scheduled', 'in_progress']);
/** OUT-4: the outcomes that end a task at once; the others are tried again (11.2 step 7). */
const FINAL_OUTCOMES: ReadonlySet<TaskOutcome> = new Set<TaskOutcome>(['completed', 'opted_out', 'failed']);
/** 10.4 `subject`: the purposes whose call is about one appointment of the contact (OUT-2, 10.3). */
const APPOINTMENT_PURPOSES: ReadonlySet<OutboundPurpose> = new Set<OutboundPurpose>([
  'reminder',
  'confirmation',
  'reschedule',
]);
/** A message's `callback` when the caller asked for one and there was a number to call (QUESTIONS.md Q18). */
const CALLBACK_REQUESTS: ReadonlySet<MessageCallback> = new Set<MessageCallback>([
  'automatic',
  'staff_will_call',
  'not_arranged',
]);
/**
 * The skipped reasons that end when something outside the task changes: the invoice is paid, the
 * operator resumes the organization, or it accepts the current terms. The dialer finishes them with
 * the time it will check again, never null, so the task waits (CallTaskAttemptResult; QUESTIONS.md Q193).
 */
const WAITING_REASONS: ReadonlySet<CallTaskReason> = new Set<CallTaskReason>([
  'outbound_paused',
  'org_suspended',
  'terms_not_accepted',
]);

/**
 * TaskService in memory (W2-TASK), as the interface's JSDoc says, plus:
 *
 * - create checks, in order: an empty goal and `notAfter` (`invalid_input`); the contact and the
 *   subject (`not_found`); the subject's owner (an appointment's contact, for any purpose; for a
 *   callback, the message's `callbackNumber` and `callback`) and a reminder, confirmation or
 *   reschedule without an appointment subject (`invalid_input`); then mayCall (QUESTIONS.md Q160). It
 *   reads no campaign, so only the purpose `selling` makes a task selling for mayCall.
 * - createCallback asks mayCall only while auto-callback is on, and holds the task when the answer is
 *   a standing reason. A contact it makes keeps the caller's name; an existing contact keeps its own.
 * - setOutcome keeps the outcome with the call that set it; finishAttempt uses it only for that call,
 *   and clears it. A retry after `voicemail`, `no_answer` or `busy` is due exactly
 *   OUTBOUND_RETRIES.MIN_GAP_MS after the claim.
 * - setOutcome with `opted_out` records "stop calling me" for `ctx.phone` through the `consent` option
 *   (recordFromCall: voice, any, withdrawn, with the call as its source and the note, or else a fixed
 *   sentence, as its wording), unless that call already recorded one (tools.ts
 *   SetTaskOutcomeInputSchema; 11.3; L-2). A refused setOutcome records nothing.
 * - eraseContact raises no event: the fake keeps none (the `call_task.*` events are W1-EVT's).
 * - `callbackDelaySeconds` may be 0 here, for a test that wants a callback due at once, though a real
 *   service's is more than 0 and taskServiceContract fails a subject run with 0 (TaskServiceOptions;
 *   QUESTIONS.md Q111).
 *
 * In-process inputs that break their own types (a number that isn't E.164, an unknown outcome or
 * reason, an empty callback goal, a `callbackDelaySeconds` below 0 or not finite), a skipped attempt
 * for `outbound_paused`, `org_suspended` or `terms_not_accepted` without a next time (QUESTIONS.md
 * Q193), and a call context naming another organization than the transaction are a caller's bug, and
 * throw a TypeError (QUESTIONS.md Q24).
 *
 * Test controls: `seedContact`, `contactsOf`, `seedMessage`, `seedAppointment`, `setAutoCallback`,
 * `setMayCallAnswer`, `cancelTask`, `tasksOf`.
 */
export class FakeTaskService implements TaskService {
  readonly #callbackDelayMs: number;
  readonly #now: () => Date;
  readonly #autoCallback: boolean;
  readonly #mayCall: FakeTaskMayCall | null;
  readonly #messages: Pick<MessageService, 'get'> | null;
  readonly #appointments: Pick<AppointmentService, 'get'> | null;
  readonly #consent: Pick<ConsentService, 'recordFromCall' | 'history'>;
  readonly #counters = new Map<string, number>();
  #seq = 0;
  readonly #byOrg = new Map<OrgId, OrgTasks>();

  constructor(options: FakeTaskServiceOptions) {
    const delay = options.callbackDelaySeconds;
    if (!Number.isFinite(delay) || delay < 0) {
      throw new TypeError('callbackDelaySeconds is a number of seconds, 0 or more (TaskServiceOptions)');
    }
    this.#callbackDelayMs = delay * 1000;
    this.#now = options.now ?? (() => new Date(FAKE_TASKS_EPOCH_MS));
    this.#autoCallback = options.autoCallback ?? true;
    this.#mayCall = options.mayCall ?? null;
    this.#messages = options.messages ?? null;
    this.#appointments = options.appointments ?? null;
    this.#consent = options.consent ?? new FakeConsentService({ now: this.#now });
  }

  async create(tx: OrgTransaction, input: CallTaskCreateInput): Promise<CallTaskCreateResult> {
    if (!OutboundPurposeSchema.safeParse(input.purpose).success) {
      throw new TypeError(`not an outbound purpose: ${input.purpose}`);
    }
    const now = this.#now();
    const notBefore = input.notBefore ?? now;
    const notAfter = input.notAfter ?? null;
    if (input.goal.trim().length === 0) {
      throw new DomainError('invalid_input', 'Say what the call should achieve: the goal is empty.');
    }
    if (notAfter !== null && (notAfter.getTime() <= notBefore.getTime() || notAfter.getTime() <= now.getTime())) {
      throw new DomainError('invalid_input', 'not_after must be later than both not_before and now.');
    }
    const org = this.#org(tx.orgId);
    const contact = org.contacts.get(input.contactId);
    if (contact === undefined) throw new DomainError('not_found', 'There is no such contact.');
    const subject = input.subject ?? null;
    if (subject !== null) await this.#checkSubject(tx, org, subject, contact, input.purpose);
    if (APPOINTMENT_PURPOSES.has(input.purpose) && subject?.kind !== 'appointment') {
      throw new DomainError(
        'invalid_input',
        `A ${input.purpose} call is about one appointment of the contact: give it as the subject.`,
      );
    }
    const task = this.#newTask(tx.orgId, {
      contactId: contact.id,
      phone: contact.phone,
      purpose: input.purpose,
      goal: input.goal,
      subject: subject === null ? null : { ...subject },
      campaignId: input.campaignId ?? null,
      notBefore: new Date(notBefore.getTime()),
      notAfter: notAfter === null ? null : new Date(notAfter.getTime()),
      allowTransfer: input.allowTransfer ?? false,
      status: 'scheduled',
      nextAttemptAt: new Date(Math.max(notBefore.getTime(), now.getTime())),
      createdAt: now,
    });
    const standing = standingReason(await this.#ask(tx, org, task, now));
    if (standing !== null) return { created: false, reason: standing };
    this.#store(org, task);
    return { created: true, task: structuredClone(task) };
  }

  async createCallback(tx: OrgTransaction, input: CallbackTaskInput): Promise<CallbackTaskResult> {
    assertE164(input.phone);
    if (input.goal.trim().length === 0) throw new TypeError('a callback task has a goal (10.4 `goal`)');
    const org = this.#org(tx.orgId);
    if ((await this.#message(tx, org, input.messageId)) === null) {
      throw new DomainError('not_found', 'There is no such message.');
    }
    const now = this.#now();
    const contact = contactByPhone(org, input.phone) ?? this.#newContact(org, input.phone, input.name);
    const notBefore = new Date(now.getTime() + this.#callbackDelayMs);
    const task = this.#newTask(tx.orgId, {
      contactId: contact.id,
      phone: input.phone,
      purpose: 'callback',
      goal: input.goal,
      subject: { kind: 'message', id: input.messageId },
      campaignId: null,
      notBefore,
      notAfter: null,
      allowTransfer: false,
      status: 'scheduled',
      nextAttemptAt: new Date(notBefore.getTime()),
      createdAt: now,
    });
    const automatic = (org.autoCallback ?? this.#autoCallback) && canRunUnattended(await this.#ask(tx, org, task, now));
    if (!automatic) {
      task.status = 'held';
      task.nextAttemptAt = null;
    }
    this.#store(org, task);
    return { task: structuredClone(task), callback: automatic ? 'automatic' : 'staff_will_call' };
  }

  async get(tx: OrgTransaction, id: CallTaskId): Promise<CallTask | null> {
    const row = this.#byOrg.get(tx.orgId)?.tasks.get(id);
    return row === undefined ? null : structuredClone(row.task);
  }

  async listOpenForNumber(tx: OrgTransaction, phone: E164): Promise<CallTask[]> {
    const rows = [...(this.#byOrg.get(tx.orgId)?.tasks.values() ?? [])].filter(
      (row) => row.task.phone === phone && OPEN_STATUSES.has(row.task.status),
    );
    rows.sort((a, b) => b.task.createdAt.getTime() - a.task.createdAt.getTime() || b.seq - a.seq);
    return rows.map((row) => structuredClone(row.task));
  }

  async setOutcome(tx: OrgTransaction, ctx: CallContext, input: SetTaskOutcomeInput): Promise<ToolOkOutput> {
    assertContextInTransaction(tx, ctx);
    if (!SetTaskOutcomeInputSchema.safeParse(input).success) {
      throw new TypeError('setTaskOutcome takes one of the agent outcomes and an optional note (QUESTIONS.md Q20)');
    }
    if (ctx.direction === 'inbound') {
      throw new DomainError('not_allowed', 'An inbound call has no task, so there is no outcome to set.');
    }
    const row = this.#byOrg.get(tx.orgId)?.tasks.get(ctx.taskId);
    if (row === undefined) throw new DomainError('not_found', "There is no such task: this call's task is gone.");
    if (row.task.status !== 'in_progress') {
      throw new DomainError('conflict', "The call's task has no attempt in progress, so its outcome can't change now.");
    }
    row.task.agentOutcome = input.outcome;
    row.task.note = input.note ?? null;
    row.agentCallId = ctx.callId;
    if (input.outcome === 'opted_out') await this.#recordStopCalling(tx, ctx, input.note);
    return { ok: true };
  }

  async startAttempt(tx: OrgTransaction, id: CallTaskId): Promise<CallTaskStart> {
    const row = this.#byOrg.get(tx.orgId)?.tasks.get(id);
    if (row === undefined) throw new DomainError('not_found', 'There is no such task.');
    const { task } = row;
    if (task.status === 'in_progress') return { started: false, why: 'claimed', task: structuredClone(task) };
    if (task.status !== 'scheduled') return { started: false, why: 'not_scheduled', task: structuredClone(task) };
    const now = this.#now();
    if (task.nextAttemptAt !== null && now.getTime() < task.nextAttemptAt.getTime()) {
      return { started: false, why: 'not_due', task: structuredClone(task) };
    }
    // Nothing is awaited between the check and the claim, so of concurrent calls exactly one claims it.
    task.status = 'in_progress';
    task.nextAttemptAt = null;
    task.agentOutcome = null;
    row.claimedAt = now;
    row.agentCallId = null;
    return { started: true, task: structuredClone(task) };
  }

  async finishAttempt(tx: OrgTransaction, input: CallTaskFinishInput): Promise<CallTask> {
    assertAttemptResult(input.result);
    const row = this.#byOrg.get(tx.orgId)?.tasks.get(input.taskId);
    if (row === undefined) throw new DomainError('not_found', 'There is no such task.');
    const { task } = row;
    const result = input.result;
    if (result.kind === 'called' && result.callId === task.lastCallId) return structuredClone(task);
    if (task.status !== 'in_progress') {
      throw new DomainError('conflict', 'The task has no attempt in progress: claim it with startAttempt first.');
    }
    const claimedAt = row.claimedAt ?? this.#now();
    if (result.kind === 'skipped') {
      task.lastReason = result.reason;
      const next = result.nextAttemptAt;
      if (result.reason === 'route_failed') task.routeFailures += 1;
      if (result.reason === 'route_failed' && task.routeFailures >= OUTBOUND_RETRIES.ROUTE_FAILED_SKIPS_PER_TASK) {
        end(task, 'done', 'failed');
      } else if (next !== null && (task.notAfter === null || next.getTime() <= task.notAfter.getTime())) {
        task.status = 'scheduled';
        task.nextAttemptAt = new Date(next.getTime());
      } else if (next !== null || result.reason === 'expired') {
        end(task, 'expired', task.lastAttemptOutcome);
      } else {
        end(task, 'not_callable', null);
      }
    } else {
      const outcome =
        row.agentCallId === result.callId && task.agentOutcome !== null ? task.agentOutcome : result.observed;
      task.attempts += 1;
      task.lastCallId = result.callId;
      task.lastAttemptAt = new Date(claimedAt.getTime());
      task.lastAttemptOutcome = outcome;
      task.lastReason = null;
      const retryAt = new Date(claimedAt.getTime() + OUTBOUND_RETRIES.MIN_GAP_MS);
      if (FINAL_OUTCOMES.has(outcome) || task.attempts >= OUTBOUND_CAPS.ATTEMPTS_PER_TASK) {
        end(task, 'done', outcome);
      } else if (task.notAfter !== null && retryAt.getTime() > task.notAfter.getTime()) {
        end(task, 'expired', outcome);
      } else {
        task.status = 'scheduled';
        task.nextAttemptAt = retryAt;
      }
    }
    task.agentOutcome = null;
    row.claimedAt = null;
    row.agentCallId = null;
    return structuredClone(task);
  }

  async eraseContact(tx: OrgTransaction, contactId: ContactId): Promise<CallTaskErasure> {
    const org = this.#byOrg.get(tx.orgId);
    const rows = [...(org?.tasks.values() ?? [])].filter((row) => row.task.contactId === contactId);
    if (rows.some((row) => row.task.status === 'in_progress')) {
      throw new DomainError('conflict', "The contact's call is under way: erase them once it has ended.");
    }
    // Nothing is awaited between the check and the deletes, so a claim either came first or finds no task.
    const cancelled: CallTaskId[] = [];
    for (const row of rows) {
      if (row.task.status === 'held' || row.task.status === 'scheduled') {
        end(row.task, 'cancelled', null);
        cancelled.push(row.task.id);
      }
      org?.tasks.delete(row.task.id);
    }
    return { deleted: rows.map((row) => row.task.id), cancelled };
  }

  /**
   * Test control: a contact (8 `contacts`), which tasks are made for. Throws when the organization
   * already has the ID or a contact with the number (one per organization and number; Appendix B).
   */
  seedContact(orgId: OrgId, seed: FakeTaskContactSeed): ContactId {
    assertE164(seed.phone);
    const org = this.#org(orgId);
    if (contactByPhone(org, seed.phone) !== null) throw new Error(`a contact of ${orgId} already has ${seed.phone}`);
    if (seed.id !== undefined && org.contacts.has(seed.id)) throw new Error(`contact ${seed.id} already exists`);
    const id = seed.id ?? this.#nextId('con', org.contacts);
    org.contacts.set(id, { id, phone: seed.phone, name: seed.name ?? null });
    return id;
  }

  /** Test control: the organization's contacts, oldest first, including those createCallback made. Copies. */
  contactsOf(orgId: OrgId): FakeTaskContact[] {
    return [...(this.#byOrg.get(orgId)?.contacts.values() ?? [])].map((contact) => ({ ...contact }));
  }

  /**
   * Test control: a message the organization took (8 `messages`), a callback's subject (11.1), with
   * the number to call back and what happened to the callback (FakeTaskMessageSeed): by default, no
   * callback was asked for. Only without the `messages` option, which otherwise answers instead.
   * Throws a TypeError for a number that isn't E.164 or an unknown callback.
   */
  seedMessage(orgId: OrgId, seed: FakeTaskMessageSeed = {}): MessageId {
    if (this.#messages !== null)
      throw new Error('this fake reads messages from its `messages` option; seed them there');
    const callbackNumber = seed.callbackNumber ?? null;
    if (callbackNumber !== null) assertE164(callbackNumber);
    const callback = seed.callback ?? 'not_requested';
    if (!MessageCallbackSchema.safeParse(callback).success) throw new TypeError(`not a message callback: ${callback}`);
    const org = this.#org(orgId);
    if (seed.id !== undefined && org.messages.has(seed.id)) throw new Error(`message ${seed.id} already exists`);
    const id = seed.id ?? this.#nextId('msg', org.messages);
    org.messages.set(id, { callbackNumber, callback });
    return id;
  }

  /**
   * Test control: an appointment of the contact (8 `appointments`), a reminder's subject (OUT-2). Only
   * without the `appointments` option, which otherwise answers instead.
   */
  seedAppointment(orgId: OrgId, seed: { contactId: ContactId; id?: AppointmentId }): AppointmentId {
    if (this.#appointments !== null) {
      throw new Error('this fake reads appointments from its `appointments` option; seed them there');
    }
    const org = this.#org(orgId);
    if (!org.contacts.has(seed.contactId)) throw new Error(`no contact ${seed.contactId} in ${orgId}`);
    if (seed.id !== undefined && org.appointments.has(seed.id))
      throw new Error(`appointment ${seed.id} already exists`);
    const id = seed.id ?? this.#nextId('apt', org.appointments);
    org.appointments.set(id, seed.contactId);
    return id;
  }

  /** Test control: the organization's `orgs.auto_callback` (OUT-8: "owners can turn it off"). */
  setAutoCallback(orgId: OrgId, on: boolean): void {
    this.#org(orgId).autoCallback = on;
  }

  /**
   * Test control: what mayCall answers, from now on, for tasks to the number in the organization, ahead
   * of the `mayCall` option; null removes it.
   */
  setMayCallAnswer(orgId: OrgId, phone: E164, answer: MayCallResult | null): void {
    assertE164(phone);
    const answers = this.#org(orgId).answers;
    if (answer === null) answers.delete(phone);
    else answers.set(phone, structuredClone(answer));
  }

  /**
   * Test control: cancels a held or scheduled task, as `POST /v1/call-tasks/{id}/cancel` or its
   * campaign's cancel does (10.4), and answers it. Throws for any other status: an attempt in progress
   * finishes first.
   */
  cancelTask(orgId: OrgId, id: CallTaskId): CallTask {
    const row = this.#byOrg.get(orgId)?.tasks.get(id);
    if (row === undefined) throw new Error(`no task ${id} in ${orgId}`);
    if (row.task.status !== 'held' && row.task.status !== 'scheduled') {
      throw new Error(`task ${id} is ${row.task.status}; only a held or scheduled task is cancelled`);
    }
    end(row.task, 'cancelled', null);
    return structuredClone(row.task);
  }

  /** Test control: every task of the organization, oldest first. Copies. */
  tasksOf(orgId: OrgId): CallTask[] {
    return [...(this.#byOrg.get(orgId)?.tasks.values() ?? [])].map((row) => structuredClone(row.task));
  }

  /** mayCall's answer for a task about to be stored: the number's set answer, else the option, else allow. */
  async #ask(tx: OrgTransaction, org: OrgTasks, task: CallTask, now: Date): Promise<MayCallResult> {
    const set = org.answers.get(task.phone);
    if (set !== undefined) return structuredClone(set);
    if (this.#mayCall === null) return { allow: true };
    return this.#mayCall(tx, mayCallTaskOf(task), new Date(now.getTime()));
  }

  /**
   * "Stop calling me" for the callee's number, as setTaskOutcome's `opted_out` means (tools.ts
   * SetTaskOutcomeInputSchema; 11.3; L-2): voice, any, withdrawn through recordFromCall, so the call
   * is its source, unless the call already recorded one.
   */
  async #recordStopCalling(tx: OrgTransaction, ctx: OutboundCallContext, note: string | undefined): Promise<void> {
    const records = await this.#consent.history(tx, ctx.phone);
    if (records.some((record) => isStopCalling(record) && isFromCall(record, ctx.callId))) return;
    await this.#consent.recordFromCall(tx, ctx, {
      channel: 'voice',
      purpose: 'any',
      status: 'withdrawn',
      wording: note ?? STOP_CALLING_WORDING,
    });
  }

  /**
   * A subject exists; an appointment subject is the contact's (10.4 `subject`; OUT-6); and a
   * callback's message subject is a request for a callback to the contact's number, the callback's
   * consent basis, which mayCall takes in place of a recorded grant (11.1; MayCall step 4).
   */
  async #checkSubject(
    tx: OrgTransaction,
    org: OrgTasks,
    subject: CallTaskSubject,
    contact: FakeTaskContact,
    purpose: OutboundPurpose,
  ): Promise<void> {
    if (!CallTaskSubjectSchema.safeParse(subject).success) {
      throw new TypeError('a subject is { kind: message | appointment, id: an ID } (10.4)');
    }
    if (subject.kind === 'message') {
      const message = await this.#message(tx, org, subject.id);
      if (message === null) throw new DomainError('not_found', 'There is no such message.');
      if (purpose === 'callback' && !asksForCallbackTo(message, contact.phone)) {
        throw new DomainError(
          'invalid_input',
          "The message didn't ask for a callback to this contact's number, so a callback can't stand on it.",
        );
      }
      return;
    }
    const owner = await this.#appointmentOwner(tx, org, subject.id);
    if (owner === null) throw new DomainError('not_found', 'There is no such appointment.');
    if (owner !== contact.id) {
      throw new DomainError(
        'invalid_input',
        "The appointment belongs to another contact: a task is only about its own contact's.",
      );
    }
  }

  /** The message's callback request, or null when it doesn't exist: from the `messages` option, else seeded. */
  async #message(tx: OrgTransaction, org: OrgTasks, id: MessageId): Promise<FakeTaskMessage | null> {
    if (this.#messages !== null) {
      const message = await this.#messages.get(tx, id);
      return message === null ? null : { callbackNumber: message.callbackNumber, callback: message.callback };
    }
    const seeded = org.messages.get(id);
    return seeded === undefined ? null : { ...seeded };
  }

  async #appointmentOwner(tx: OrgTransaction, org: OrgTasks, id: AppointmentId): Promise<ContactId | null> {
    if (this.#appointments !== null) return (await this.#appointments.get(tx, id))?.contactId ?? null;
    return org.appointments.get(id) ?? null;
  }

  /** A task as it would be stored, with its own new ID; nothing is stored yet. */
  #newTask(
    orgId: OrgId,
    fields: Pick<
      CallTask,
      | 'contactId'
      | 'phone'
      | 'purpose'
      | 'goal'
      | 'subject'
      | 'campaignId'
      | 'notBefore'
      | 'notAfter'
      | 'allowTransfer'
      | 'status'
      | 'nextAttemptAt'
      | 'createdAt'
    >,
  ): CallTask {
    return {
      id: this.#nextId('task', this.#org(orgId).tasks),
      ...fields,
      attempts: 0,
      routeFailures: 0,
      lastAttemptAt: null,
      lastAttemptOutcome: null,
      lastCallId: null,
      lastReason: null,
      agentOutcome: null,
      note: null,
      outcome: null,
      createdAt: new Date(fields.createdAt.getTime()),
    };
  }

  #store(org: OrgTasks, task: CallTask): void {
    this.#seq += 1;
    org.tasks.set(task.id, { task, seq: this.#seq, claimedAt: null, agentCallId: null });
  }

  #newContact(org: OrgTasks, phone: E164, name: string | null): FakeTaskContact {
    const contact: FakeTaskContact = { id: this.#nextId('con', org.contacts), phone, name };
    org.contacts.set(contact.id, contact);
    return contact;
  }

  /**
   * The next `<prefix>_N` the organization doesn't use. It is taken at once, before anything is
   * awaited, so concurrent calls never share one; a task mayCall refuses uses up its ID.
   */
  #nextId(prefix: string, taken: { has(id: string): boolean }): string {
    let n = this.#counters.get(prefix) ?? 1;
    while (taken.has(`${prefix}_${n}`)) n += 1;
    this.#counters.set(prefix, n + 1);
    return `${prefix}_${n}`;
  }

  #org(orgId: OrgId): OrgTasks {
    let org = this.#byOrg.get(orgId);
    if (org === undefined) {
      org = {
        tasks: new Map(),
        contacts: new Map(),
        appointments: new Map(),
        messages: new Map(),
        autoCallback: null,
        answers: new Map(),
      };
      this.#byOrg.set(orgId, org);
    }
    return org;
  }
}

/** The message asked for a callback to the number: the request a callback task stands on (11.1; QUESTIONS.md Q18). */
function asksForCallbackTo(message: FakeTaskMessage, phone: E164): boolean {
  return message.callbackNumber === phone && CALLBACK_REQUESTS.has(message.callback);
}

/** A voice withdrawal for any purpose: "stop calling me" (11.3; L-2). */
function isStopCalling(record: ConsentRecord): boolean {
  return record.channel === 'voice' && record.purpose === 'any' && record.status === 'withdrawn';
}

function isFromCall(record: ConsentRecord, callId: CallId): boolean {
  return record.source.kind === 'call' && record.source.ref === callId;
}

/** The task as mayCall reads it (MayCallTask). The fake knows no campaign: only `selling` sells (L-6). */
function mayCallTaskOf(task: CallTask): MayCallTask {
  return {
    id: task.id,
    contactId: task.contactId,
    phone: task.phone,
    purpose: task.purpose,
    subject: task.subject === null ? null : { ...task.subject },
    campaignId: task.campaignId,
    attempts: task.attempts,
    lastAttemptAt: task.lastAttemptAt === null ? null : new Date(task.lastAttemptAt.getTime()),
    lastAttemptOutcome: task.lastAttemptOutcome,
    notBefore: new Date(task.notBefore.getTime()),
    notAfter: task.notAfter === null ? null : new Date(task.notAfter.getTime()),
    selling: task.purpose === 'selling',
  };
}

/** The standing reason in mayCall's answer, or null when it allows or answers another reason (11.2). */
function standingReason(answer: MayCallResult): MayCallStandingReason | null {
  if (answer.allow || !isStandingReason(answer.reason)) return null;
  return answer.reason;
}

function isStandingReason(reason: string): reason is MayCallStandingReason {
  return STANDING_REASONS.has(reason);
}

/**
 * Whether a callback may be promised as automatic on this answer of mayCall (TaskService.createCallback;
 * QUESTIONS.md Q18, Q231): it allows the call, or refuses it for a reason that isn't standing and names
 * a next time to try. A refusal with no next time means the call can't be placed as things stand.
 */
function canRunUnattended(answer: MayCallResult): boolean {
  if (answer.allow) return true;
  return !isStandingReason(answer.reason) && answer.nextAttemptAt !== null;
}

/** Ends the task in `status` with `outcome` (OUT-4; 11.2 step 7); it has no next attempt. */
function end(task: CallTask, status: CallTaskStatus, outcome: TaskOutcome | null): void {
  task.status = status;
  task.outcome = outcome;
  task.nextAttemptAt = null;
}

function contactByPhone(org: OrgTasks, phone: E164): FakeTaskContact | null {
  for (const contact of org.contacts.values()) if (contact.phone === phone) return contact;
  return null;
}

function assertAttemptResult(result: CallTaskAttemptResult): void {
  if (result.kind === 'skipped') {
    if (!CallTaskReasonSchema.safeParse(result.reason).success)
      throw new TypeError(`not a task reason: ${result.reason}`);
    if (result.nextAttemptAt !== null && Number.isNaN(result.nextAttemptAt.getTime())) {
      throw new TypeError('nextAttemptAt is a valid Date or null');
    }
    if (result.nextAttemptAt === null && WAITING_REASONS.has(result.reason)) {
      throw new TypeError(
        `${result.reason} waits: finish it with the time to check again, never null (QUESTIONS.md Q193)`,
      );
    }
    return;
  }
  if (result.kind === 'called') {
    if (!TaskOutcomeSchema.safeParse(result.observed).success)
      throw new TypeError(`not an outcome: ${result.observed}`);
    if (result.callId.length === 0) throw new TypeError('a call was placed, so it has an ID');
    return;
  }
  throw new TypeError('an attempt is skipped or called (9.2)');
}

function assertE164(phone: string): void {
  if (!E164Schema.safeParse(phone).success) throw new TypeError(`not an E.164 number: ${phone}`);
}

/** The call context and the transaction name one organization (QUESTIONS.md Q24). */
function assertContextInTransaction(tx: OrgTransaction, ctx: CallContext): void {
  if (ctx.orgId !== tx.orgId) {
    throw new TypeError(`the call context is for ${ctx.orgId} but the transaction runs as ${tx.orgId} (Q24)`);
  }
}

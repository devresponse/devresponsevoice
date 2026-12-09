// Call tasks (W2-TASK; OUT-1 to OUT-4, OUT-8; 10.4 "Call tasks"): every outbound call runs for one
// (L-5, 9.2). A task is made by an owner (OUT-1), for a booking reminder (OUT-2), by a campaign
// (OUT-3, W5-CAMP) or from a callback request (OUT-8; QUESTIONS.md Q18). The dialer claims it when it
// is due and runs mayCall, and each attempt ends with an outcome, or with a reason and the next time
// to try (11.2, 9.2). Scheduling, retries and expiry are this service's (20.5 W2-TASK).

import { z } from 'zod';
import {
  type CallContext,
  type CallId,
  type CallTaskId,
  type CampaignId,
  type ContactId,
  type E164,
  IdSchema,
  type MessageId,
  type OrgTransaction,
} from '../common.ts';
import type {
  AgentTaskOutcome,
  MessageCallback,
  OutboundPurpose,
  SetTaskOutcomeInput,
  TaskOutcome,
  ToolOkOutput,
} from '../tools.ts';
import { OutboundReservationRefusalSchema } from './billing-limits.ts';
import { MayCallReasonSchema, type MayCallStandingReason } from './rules.ts';

/**
 * What a task is about (10.4 `subject`; 8 `call_tasks.subject_ref`): the message a callback was
 * asked in, whose request is the callback's consent basis (11.1: "stored as the task's subject"), or
 * the appointment a reminder, confirmation or reschedule is for, the only one the call's appointment
 * tools reach (OUT-6; 10.3 "the call's subject only").
 */
export const CallTaskSubjectSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('message'), id: IdSchema }),
  z.strictObject({ kind: z.literal('appointment'), id: IdSchema }),
]);
export type CallTaskSubject = z.infer<typeof CallTaskSubjectSchema>;

/**
 * A task's status (8 `call_tasks.status`), as `/v1/call-tasks` returns it:
 * - `held`: waits for the organization's staff and is never dialled: a callback while auto-callback is
 *   off, the organization can't call out on its own, or mayCall names no time at which the call could
 *   ever be placed (QUESTIONS.md Q18, Q231). Staff call back themselves; the API can cancel it.
 * - `scheduled`: waits for `nextAttemptAt` (10.4).
 * - `in_progress`: a dialer copy claimed it for an attempt (startAttempt), until the attempt finishes.
 * - `done`: ended with its final outcome (OUT-4), in `outcome`.
 * - `expired`: `not_after` came before a final outcome (11.2 step 7).
 * - `not_callable`: an attempt was skipped with no next time to try (finishAttempt), as for `do_not_call`;
 *   `lastReason` says why. `outbound_paused`, `org_suspended` and `terms_not_accepted` wait instead
 *   (CallTaskAttemptResult; QUESTIONS.md Q193).
 * - `cancelled`: cancelled through the API (10.4 `POST /v1/call-tasks/{id}/cancel`) or with its campaign.
 */
export const CallTaskStatusSchema = z.enum([
  'held',
  'scheduled',
  'in_progress',
  'done',
  'expired',
  'not_callable',
  'cancelled',
]);
export type CallTaskStatus = z.infer<typeof CallTaskStatusSchema>;

/**
 * Why a task's last attempt didn't reach the phone (8 `call_tasks.last_reason`; the
 * `call_task.skipped` event; 10.4): a mayCall reason (11.2), a refusal of the dialer's minute
 * reservation that mayCall doesn't check (14.5), or `route_failed`, when every route failed before
 * ringing (9.2; OUT-7).
 */
export const CallTaskReasonSchema = z.enum([
  ...MayCallReasonSchema.options,
  ...OutboundReservationRefusalSchema.extract(['no_minutes_left', 'spending_cap_reached']).options,
  'route_failed',
]);
export type CallTaskReason = z.infer<typeof CallTaskReasonSchema>;

/** A call task, in process (8 `call_tasks`; 10.4). */
export interface CallTask {
  id: CallTaskId;
  /** The contact called (10.4 `contact_id`). */
  contactId: ContactId;
  /** The number called: the contact's when the task was made. */
  phone: E164;
  /** Why the call is made (11.1). */
  purpose: OutboundPurpose;
  /** What the call should achieve, in plain words; the agent's instructions carry it (10.2; 10.4 `goal`). */
  goal: string;
  /** What the call is about; null when nothing in particular. */
  subject: CallTaskSubject | null;
  /** The campaign it belongs to (8 `call_tasks.campaign_id`); null outside campaigns. */
  campaignId: CampaignId | null;
  /** The start of the task's window (8 `call_tasks.window`; 10.4 `not_before`): never dialled before it. */
  notBefore: Date;
  /** The end of its window (10.4 `not_after`), when it expires (11.2 step 7). Null: no end, and its attempts end it. */
  notAfter: Date | null;
  /** Whether transferCall is offered on its calls; false unless set when it was made (QUESTIONS.md Q23). */
  allowTransfer: boolean;
  status: CallTaskStatus;
  /** Calls placed so far: at most 3 (11.2 step 6). An attempt that placed no call doesn't count. */
  attempts: number;
  /**
   * Attempts skipped as `route_failed` so far, whatever came between them: at most
   * OUTBOUND_RETRIES.ROUTE_FAILED_SKIPS_PER_TASK. The skip that reaches the limit ends the task as
   * `done` with the outcome `failed` (finishAttempt; QUESTIONS.md Q232), so a number no route can
   * reach is never dialled for ever.
   */
  routeFailures: number;
  /** When the dialer may next start it, while `scheduled` (10.4 `next_attempt_at`); null in every other status. */
  nextAttemptAt: Date | null;
  /** When the last attempt that placed a call was started (claimed); null before the first. */
  lastAttemptAt: Date | null;
  /** That attempt's outcome: what the agent set, or else what the dialer or the runner observed. */
  lastAttemptOutcome: TaskOutcome | null;
  /** That attempt's call. */
  lastCallId: CallId | null;
  /** Why the last attempt didn't reach the phone; null when it did, and before the first. */
  lastReason: CallTaskReason | null;
  /** What the agent set with setTaskOutcome during the attempt in progress; null otherwise. */
  agentOutcome: AgentTaskOutcome | null;
  /** The agent's latest note from setTaskOutcome; null when none. */
  note: string | null;
  /** The final outcome (OUT-4) once `done`, or the last attempt's when it `expired`; null otherwise. */
  outcome: TaskOutcome | null;
  createdAt: Date;
}

/** A task an owner, a booking reminder or a campaign asks for (10.4 `POST /v1/call-tasks`). */
export interface CallTaskCreateInput {
  contactId: ContactId;
  purpose: OutboundPurpose;
  goal: string;
  /**
   * Required for `reminder`, `confirmation` and `reschedule`: an appointment of this contact. An
   * appointment subject is always one of this contact's own, whatever the purpose: the call is about
   * their booking (OUT-6). A `callback`'s message subject is one that asked for a callback to this
   * contact's number, since that request is the callback's consent basis (11.1; TaskService.create).
   */
  subject?: CallTaskSubject | null;
  /** Not dialled before it; now when absent (OUT-1: "now or at a set time"). */
  notBefore?: Date;
  /** When it expires; none when absent or null. */
  notAfter?: Date | null;
  campaignId?: CampaignId | null;
  /** False when absent (QUESTIONS.md Q23). */
  allowTransfer?: boolean;
}

/**
 * The task made, or why none was: mayCall's standing reason, which the API returns as 422
 * not-callable with that `reason` (10.4).
 */
export type CallTaskCreateResult =
  | { created: true; task: CallTask }
  | { created: false; reason: MayCallStandingReason };

/** The callback a caller asked for in takeMessage (OUT-8; QUESTIONS.md Q18). */
export interface CallbackTaskInput {
  /** The message it was asked in: the task's subject and its consent basis (11.1). */
  messageId: MessageId;
  /** The number to call back: the number the caller gave, else their own (TakeMessageInput `callback_number`). */
  phone: E164;
  /** The caller's name, if they gave it: names the contact made for a number the organization doesn't know. */
  name: string | null;
  /** What the callback is for, in a sentence, for the agent's instructions (10.4 `goal`). */
  goal: string;
}

/** What createCallback made, and what the agent may promise (OUT-8; QUESTIONS.md Q18). */
export interface CallbackTaskResult {
  task: CallTask;
  /**
   * What takeMessage tells the agent (QUESTIONS.md Q18): `automatic` when the task is `scheduled`,
   * `staff_will_call` when `held`.
   */
  callback: Extract<MessageCallback, 'automatic' | 'staff_will_call'>;
}

/**
 * What startAttempt did (9.2 "claim"; 20.5 W2-DIAL). Not started: `not_due` (scheduled for later),
 * `claimed` (another attempt is in progress), `not_scheduled` (held, done, expired, not callable or
 * cancelled). `task` is the task as it now stands.
 */
export type CallTaskStart =
  | { started: true; task: CallTask }
  | { started: false; why: 'not_due' | 'claimed' | 'not_scheduled'; task: CallTask };

/** How an attempt ended (9.2; OUT-4). */
export type CallTaskAttemptResult =
  | {
      /**
       * No call reached the phone: mayCall refused, the minute reservation was refused, or every route
       * failed before ringing.
       */
      kind: 'skipped';
      reason: CallTaskReason;
      /**
       * When to try again (MayCallResult, OutboundReservation, or the dialer's choice after failed
       * routes, which the task follows only until its `routeFailures` reach their limit); null for never. `outbound_paused`, `org_suspended` and `terms_not_accepted` end when
       * the invoice is paid, the operator resumes the organization or it accepts the current terms:
       * mayCall answers them with null (and so does the minute reservation, for the first two), but the
       * dialer passes the time it will check again instead, so the task waits; a `notAfter` before that
       * time still expires it (QUESTIONS.md Q193).
       */
      nextAttemptAt: Date | null;
    }
  | {
      /** A call was placed. */
      kind: 'called';
      callId: CallId;
      /**
       * What the dialer or the runner saw: `no_answer` or `busy` (it rang out or was busy), `voicemail`
       * (answering-machine detection, or the runner's detector, 11.3), `completed`, or `failed` (dropped,
       * or the agent never said). The agent's own outcome for the call, when it set one, wins.
       */
      observed: TaskOutcome;
    };

/** The attempt to end, and how it ended (9.2: "outcome, usage, task status"). */
export interface CallTaskFinishInput {
  taskId: CallTaskId;
  result: CallTaskAttemptResult;
}

/**
 * What TaskService.eraseContact removed (12 "Erasing a person"; QUESTIONS.md Q273): task IDs only, in
 * no particular order.
 */
export interface CallTaskErasure {
  /** Every task the contact had, now deleted. */
  deleted: CallTaskId[];
  /** Those of them that were open (`held` or `scheduled`), cancelled before they were deleted. */
  cancelled: CallTaskId[];
}

/** What every TaskService implementation, the fake included, takes (OUT-8; QUESTIONS.md Q18). */
export interface TaskServiceOptions {
  /**
   * How long after takeMessage a callback's first attempt may start, in seconds, so the dialer never
   * rings a caller who is still on the line. The design gives no number (QUESTIONS.md Q111: read as
   * 900). A real service's is a finite number more than 0, since a callback due at once could ring the
   * caller before they hang up: taskServiceContract fails a subject run with any other. FakeTaskService
   * also takes 0, for a test that wants a callback due at once.
   */
  callbackDelaySeconds: number;
}

/**
 * Call tasks (W2-TASK). Every method runs in the organization's transaction and sees only its tasks:
 * another organization's task doesn't exist for it (12). Times come from the service's clock. The
 * `call_task.*` events are the implementation's (W1-EVT). The attempts and the retry gap are
 * OUTBOUND_CAPS.ATTEMPTS_PER_TASK and OUTBOUND_RETRIES.MIN_GAP_MS (constants.ts).
 */
export interface TaskService {
  /**
   * Makes a task (OUT-1, OUT-2, OUT-3): the number is the contact's, read now; the task is `scheduled`
   * with `nextAttemptAt` at `notBefore`, or now when that has passed. Before storing it, the service
   * runs mayCall for it with the inputs the dialer would gather: when the answer is a standing reason
   * (MayCallStandingReasonSchema: feature, number guard, blocks, consent), no task is made and the
   * answer is `{ created: false, reason }`; the time and the counters don't affect those. Other
   * answers (window, caps, retries) are left to the dialer.
   *
   * Refuses with:
   * - `not_found`: the contact, or the subject, doesn't exist in the organization.
   * - `invalid_input`: an empty goal; a `notAfter` that isn't after both `notBefore` and now; a
   *   `reminder`, `confirmation` or `reschedule` without an appointment subject whose contact is the
   *   task's; an appointment subject of another contact, whatever the purpose; a `callback` whose
   *   subject is a message that didn't ask for a callback to the contact's number (MessageService.get:
   *   its `callbackNumber` isn't the contact's phone, or its `callback` is none of `automatic`,
   *   `staff_will_call` and `not_arranged`, the three that mean a callback was asked for with a number;
   *   QUESTIONS.md Q234), because that request is the callback's consent basis, which mayCall takes in
   *   place of a recorded grant (11.1; MayCall step 4). A callback with no subject or an appointment
   *   subject stands on a recorded grant instead, and this rule doesn't refuse it.
   *
   * Called by W2-TASK's `POST /v1/call-tasks`, by booking reminders (W2-TASK, from W1-APPT's
   * appointments with `reminder_call`), and by W5-CAMP for each campaign contact.
   */
  create(tx: OrgTransaction, input: CallTaskCreateInput): Promise<CallTaskCreateResult>;

  /**
   * Makes the callback task a caller asked for (OUT-8; QUESTIONS.md Q18), in takeMessage's
   * transaction: purpose `callback`, the message as subject, the number to call back, and the
   * organization's contact with that number, made with the caller's name when there is none (8
   * `contacts`). No `notAfter` (its attempts and its failed routes end it: `attempts`,
   * `routeFailures`), `allowTransfer` false.
   *
   * It runs on its own (`scheduled`; `callback: 'automatic'`) when auto-callback is on
   * (`orgs.auto_callback`, on by default) and mayCall, asked for it now, either allows it or refuses
   * it with a reason that isn't standing and with a next time to try. Otherwise it is `held` for staff
   * (`staff_will_call`): on a standing reason, and on any refusal with no next time to try, which
   * means the call can't be placed as things stand (MayCallResult), as when the organization has set
   * no opening hours or its outbound window never opens (QUESTIONS.md Q231). The agent must not
   * promise a call the dialer would end as `not_callable`. A window or cap that names a next time is
   * left to the dialer, so nothing here promises a time. Its `notBefore` is now plus TaskServiceOptions.callbackDelaySeconds, so
   * the dialer never rings a caller who is still on the line.
   *
   * Refuses with `not_found` when the message doesn't exist, and reads nothing else of it: takeMessage
   * calls it before the answer sets the message's `callback`, so create's check that the message asked
   * for a callback doesn't apply here. Called by MessageService.takeMessage.
   */
  createCallback(tx: OrgTransaction, input: CallbackTaskInput): Promise<CallbackTaskResult>;

  /**
   * The task, or null when it doesn't exist (or is another organization's). Refuses nothing. Called
   * by W1-TOOLS for an outbound call's gates (`reschedule_tasks`, `if_allowed`), by AppointmentService
   * and CallerVerification for an outbound call's subject and contact, by W1-SETUP for an Out-B
   * bridge's task (9.2 "recognises the task"), and by W2-DIAL.
   */
  get(tx: OrgTransaction, id: CallTaskId): Promise<CallTask | null>;

  /**
   * The number's open tasks (`held`, `scheduled`, `in_progress`), newest first. Refuses nothing.
   * Called by W1-SETUP for the line about open tasks it adds to an inbound call's instructions (9.1
   * "Call-backs"; OUT-5).
   */
  listOpenForNumber(tx: OrgTransaction, phone: E164): Promise<CallTask[]>;

  /**
   * setTaskOutcome (10.3; OUT-4; QUESTIONS.md Q20): keeps the agent's outcome and note for the attempt
   * in progress on the call's task (`ctx.taskId`) as `agentOutcome` and `note`. Calling it again on the
   * call replaces both: a call without a note clears the earlier note. The task takes the outcome only
   * when the attempt finishes (finishAttempt).
   *
   * `opted_out` is "stop calling me" (tools.ts SetTaskOutcomeInputSchema; 11.3, L-2): in the same
   * transaction the service also records voice, `any`, `withdrawn` for `ctx.phone` through
   * ConsentService.recordFromCall, with the call as its source and the agent's note as its wording (a
   * fixed sentence when there is none), which puts the number on do-not-call. It records nothing more
   * when this call already recorded that withdrawal (ConsentService.history); one from an earlier call
   * doesn't count. Another outcome, or a refusal, records nothing.
   *
   * Refuses with `not_allowed` on an inbound call (W1-TOOLS doesn't offer it there), `not_found` when
   * the task doesn't exist, and `conflict` when the task has no attempt in progress. Called by W1-TOOLS.
   */
  setOutcome(tx: OrgTransaction, ctx: CallContext, input: SetTaskOutcomeInput): Promise<ToolOkOutput>;

  /**
   * Claims a due task for one attempt (20.5 W2-DIAL "claims due tasks"; 9.2 "claim"): a `scheduled`
   * task whose `nextAttemptAt` has come becomes `in_progress`, so no other dialer copy starts it. Of
   * concurrent calls for one task, exactly one answers `started: true`. Otherwise it changes nothing and
   * says why. It counts no attempt; a call placed does (finishAttempt).
   *
   * Refuses with `not_found` for an unknown task. Called by W2-DIAL's job, which carries the
   * organization's and the task's IDs, and runs mayCall next.
   */
  startAttempt(tx: OrgTransaction, id: CallTaskId): Promise<CallTaskStart>;

  /**
   * Ends the attempt in progress (9.2: "outcome, usage, task status") and answers the task as it now
   * stands.
   *
   * - `skipped`: `attempts` doesn't change and the reason becomes `lastReason`. A skip for
   *   `route_failed` adds one to `routeFailures`, and the one that brings it to
   *   OUTBOUND_RETRIES.ROUTE_FAILED_SKIPS_PER_TASK ends the task whatever next time it carries: `done`,
   *   with the outcome `failed` (QUESTIONS.md Q232). Otherwise, with a next time to
   *   try, the task is `scheduled` then, or `expired` when that is after `notAfter` (one at exactly
   *   `notAfter` schedules it; QUESTIONS.md Q114). With none, it is `expired` for the reason
   *   `expired`, and `not_callable` for any other; the dialer never passes none for `outbound_paused`,
   *   `org_suspended` or `terms_not_accepted` (`nextAttemptAt`; QUESTIONS.md Q193).
   * - `called`: `attempts` grows by one; the call becomes `lastCallId`, the claim's time `lastAttemptAt`,
   *   and `lastReason` null. The attempt's outcome is the `agentOutcome` set on that call, or else
   *   `observed`; it becomes `lastAttemptOutcome`. `completed`, `opted_out` and `failed` end the task:
   *   `done`, with that `outcome`. `voicemail`, `no_answer` and `busy` schedule it again at least 4
   *   hours after the attempt started (11.2 step 7; mayCall moves a retry after a voicemail out of the
   *   same window), unless it used its 3 attempts (`done`, with that outcome) or the retry would fall
   *   after `notAfter` (`expired`, with that outcome).
   *
   * Finishing again with `called` for the call that already finished it answers the task unchanged.
   * Refuses with `not_found` for an unknown task, and `conflict` when the task isn't `in_progress`.
   * Called by W2-DIAL for attempts that never connected (refusals, failed routes, no answer, busy,
   * Out-B's voicemail) and by W1-RUN when an answered call ends.
   */
  finishAttempt(tx: OrgTransaction, input: CallTaskFinishInput): Promise<CallTask>;

  /**
   * Erases the contact's call tasks, for the step that erases a person (12 "Erasing a person"; Yuri,
   * 9 December 2026; QUESTIONS.md Q273). It cancels the open ones (`held`, `scheduled`) as `POST
   * /v1/call-tasks/{id}/cancel` does, raising `call_task.updated` for each, then deletes every task the
   * contact has, the closed ones included. Nothing else changes: a call or a message that named a
   * deleted task keeps its ID, which then answers 404, as after the nightly purge of closed tasks. A
   * contact with no task, or not in the organization, erases nothing. The contact itself stays: its
   * owner deletes it.
   *
   * Refuses with `conflict`, and changes nothing, while one of the contact's tasks is `in_progress`:
   * its call is under way, and the step can run once the attempt finishes (finishAttempt), as a cancel
   * can. Of an eraseContact and a startAttempt of one of the contact's tasks at the same time, either
   * the claim wins and the erase is refused, or the erase wins and the claim answers `not_found`.
   *
   * Called by W1-API's `DELETE /v1/contacts/{id}`, in the transaction that also removes the person
   * from their appointments and deletes the contact (12).
   */
  eraseContact(tx: OrgTransaction, contactId: ContactId): Promise<CallTaskErasure>;
}

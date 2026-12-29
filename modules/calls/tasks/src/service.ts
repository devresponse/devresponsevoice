// The TaskService over `calls.tasks` (W2-TASK; OUT-1 to OUT-4, OUT-8; 10.3 setTaskOutcome; 10.4 "Call
// tasks"; 11.1; 11.2; 9.2). Every method runs in the organization's transaction it is given, as the
// calls module (`inModule(tx, 'calls')`), so forced row-level security shows it only that
// organization's tasks (12), and writes its events in that same transaction (10.9 "Source"): the
// public `call_task.*` events through the event sink, and `calls.task.updated.v1` to the calls outbox
// for the other modules, with the row's version, whenever a task is made, changes status or attempt,
// or is erased. Times come from the clock in `deps`, never the database's.
//
// mayCall is a function the integrator passes in (QUESTIONS.md Q2; briefs Q38): in Wave 1 a stand-in
// that answers `outbound_disabled` for every task, so every callback is held for the staff and no
// task is made through the API; in Wave 2 W2-DIAL's gatherer over W2-RULES's mayCall.

import {
  type CallbackTaskInput,
  type CallbackTaskResult,
  type CallContext,
  type CallId,
  type CallTask,
  type CallTaskAttemptResult,
  type CallTaskCreateInput,
  type CallTaskCreateResult,
  type CallTaskErasure,
  type CallTaskFinishInput,
  type CallTaskId,
  type CallTaskReason,
  CallTaskReasonSchema,
  type CallTaskStart,
  type CallTaskStatus,
  CallTaskStatusSchema,
  type CallTaskSubject,
  CallTaskSubjectSchema,
  type ConsentRecord,
  type ContactId,
  DomainError,
  type E164,
  E164Schema,
  type EventSink,
  type MayCallResult,
  type MayCallStandingReason,
  MayCallStandingReasonSchema,
  type MayCallTask,
  type MessageCallback,
  type OrgTransaction,
  OUTBOUND_CAPS,
  OUTBOUND_RETRIES,
  type OutboundPurpose,
  OutboundPurposeSchema,
  type SetTaskOutcomeInput,
  SetTaskOutcomeInputSchema,
  type TaskOutcome,
  TaskOutcomeSchema,
  type TaskService,
  type ToolOkOutput,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type AllTables, currentModule, emit, inModule, orgDb } from '@devresponse/voice-db';
import type { Selectable, Transaction } from 'kysely';
import type { TaskDeps } from './deps.ts';
import type { CallTasksTable } from './tables.ts';

/**
 * mayCall (11.2) as the service asks it before it stores a task (TaskService.create and
 * createCallback): the task as it would be stored, read as mayCall reads it, and the time. Only a
 * standing reason (MayCallStandingReasonSchema) or a refusal with no next time changes what the
 * service does; any other answer is left to the dialer. The shape of the contracts' FakeTaskMayCall.
 */
export type TaskMayCall = (tx: OrgTransaction, task: MayCallTask, now: Date) => MayCallResult | Promise<MayCallResult>;

export interface PostgresTaskServiceOptions {
  deps: TaskDeps;
  /**
   * How long after takeMessage a callback may first be dialled, in seconds: a finite number more
   * than 0, so the dialer never rings a caller still on the line (TaskServiceOptions; contracts Q111
   * reads it as 900).
   */
  callbackDelaySeconds: number;
  mayCall: TaskMayCall;
}

/** The mayCall stand-in of Wave 1 (briefs Q38): outbound is off for every task, with no next time. */
export const outboundDisabledMayCall: TaskMayCall = () => ({
  allow: false,
  reason: 'outbound_disabled',
  nextAttemptAt: null,
});

type TaskRow = Selectable<CallTasksTable>;

/** The wording of the "stop calling me" an `opted_out` without a note records (L-1: the proof). */
const STOP_CALLING_WORDING = 'The person asked not to be called again (setTaskOutcome: opted_out).';
const STANDING_REASONS: ReadonlySet<string> = new Set(MayCallStandingReasonSchema.options);
const OPEN_STATUSES: readonly CallTaskStatus[] = ['held', 'scheduled', 'in_progress'];
/** OUT-4: the outcomes that end a task at once; the others are tried again (11.2 step 7). */
const FINAL_OUTCOMES: ReadonlySet<TaskOutcome> = new Set<TaskOutcome>(['completed', 'opted_out', 'failed']);
/** 10.4 `subject`: the purposes whose call is about one appointment of the contact (OUT-2, 10.3). */
const APPOINTMENT_PURPOSES: ReadonlySet<OutboundPurpose> = new Set<OutboundPurpose>([
  'reminder',
  'confirmation',
  'reschedule',
]);
/** A message's `callback` when the caller asked for one and there was a number to call (contracts Q18, Q234). */
const CALLBACK_REQUESTS: ReadonlySet<MessageCallback> = new Set<MessageCallback>([
  'automatic',
  'staff_will_call',
  'not_arranged',
]);
/** Skips that wait for something outside the task; the dialer never finishes them with no next time (Q193). */
const WAITING_REASONS: ReadonlySet<CallTaskReason> = new Set<CallTaskReason>([
  'outbound_paused',
  'org_suspended',
  'terms_not_accepted',
]);

/**
 * TaskService over Postgres. Beyond the interface it has `cancel`, which `POST
 * /v1/call-tasks/{id}/cancel` uses.
 */
export class PostgresTaskService implements TaskService {
  readonly #deps: TaskDeps;
  readonly #callbackDelayMs: number;
  readonly #mayCall: TaskMayCall;

  constructor(options: PostgresTaskServiceOptions) {
    const delay = options.callbackDelaySeconds;
    if (!Number.isFinite(delay) || delay <= 0) {
      throw new TypeError('callbackDelaySeconds is a finite number of seconds more than 0 (TaskServiceOptions)');
    }
    this.#deps = options.deps;
    this.#callbackDelayMs = delay * 1000;
    this.#mayCall = options.mayCall;
  }

  async create(tx: OrgTransaction, input: CallTaskCreateInput): Promise<CallTaskCreateResult> {
    return calls(tx, async () => {
      if (!OutboundPurposeSchema.safeParse(input.purpose).success) {
        throw new TypeError(`not an outbound purpose: ${input.purpose}`);
      }
      const now = this.#deps.now();
      const notBefore = input.notBefore ?? now;
      const notAfter = input.notAfter ?? null;
      if (input.goal.trim().length === 0) {
        throw new DomainError('invalid_input', 'Say what the call should achieve: the goal is empty.');
      }
      if (notAfter !== null && (notAfter.getTime() <= notBefore.getTime() || notAfter.getTime() <= now.getTime())) {
        throw new DomainError('invalid_input', 'not_after must be later than both not_before and now.');
      }
      const contact = await this.#deps.contacts().get(tx, input.contactId);
      if (contact === null) throw new DomainError('not_found', 'There is no such contact.');
      const subject = input.subject ?? null;
      if (subject !== null) await this.#checkSubject(tx, subject, contact, input.purpose);
      if (APPOINTMENT_PURPOSES.has(input.purpose) && subject?.kind !== 'appointment') {
        throw new DomainError(
          'invalid_input',
          `A ${input.purpose} call is about one appointment of the contact: give it as the subject.`,
        );
      }
      const task = newTask({
        id: newId('callTask', now.getTime()),
        contactId: contact.id,
        phone: contact.phone,
        purpose: input.purpose,
        goal: input.goal,
        subject,
        campaignId: input.campaignId ?? null,
        notBefore,
        notAfter,
        allowTransfer: input.allowTransfer ?? false,
        status: 'scheduled',
        nextAttemptAt: new Date(Math.max(notBefore.getTime(), now.getTime())),
        createdAt: now,
      });
      const standing = standingReason(await this.#mayCall(tx, mayCallTaskOf(task), now));
      if (standing !== null) return { created: false, reason: standing };
      await this.#insert(tx, task);
      return { created: true, task };
    });
  }

  async createCallback(tx: OrgTransaction, input: CallbackTaskInput): Promise<CallbackTaskResult> {
    return calls(tx, async () => {
      assertE164(input.phone);
      if (input.goal.trim().length === 0) throw new TypeError('a callback task has a goal (10.4 `goal`)');
      if ((await this.#deps.messages().get(tx, input.messageId)) === null) {
        throw new DomainError('not_found', 'There is no such message.');
      }
      const now = this.#deps.now();
      const contact = await this.#deps.contacts().findOrCreate(tx, { phone: input.phone, name: input.name });
      const notBefore = new Date(now.getTime() + this.#callbackDelayMs);
      const task = newTask({
        id: newId('callTask', now.getTime()),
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
        nextAttemptAt: notBefore,
        createdAt: now,
      });
      // mayCall is asked only while auto-callback is on: otherwise the callback is the staff's anyway.
      const automatic =
        (await this.#autoCallback(tx)) && canRunUnattended(await this.#mayCall(tx, mayCallTaskOf(task), now));
      if (!automatic) {
        task.status = 'held';
        task.nextAttemptAt = null;
      }
      await this.#insert(tx, task);
      return { task, callback: automatic ? 'automatic' : 'staff_will_call' };
    });
  }

  async get(tx: OrgTransaction, id: CallTaskId): Promise<CallTask | null> {
    return calls(tx, async () => {
      const row = await db(tx).selectFrom('calls.tasks').selectAll().where('id', '=', id).executeTakeFirst();
      return row === undefined ? null : toTask(row);
    });
  }

  async listOpenForNumber(tx: OrgTransaction, phone: E164): Promise<CallTask[]> {
    return calls(tx, async () => {
      const rows = await db(tx)
        .selectFrom('calls.tasks')
        .selectAll()
        .where('phone', '=', phone)
        .where('status', 'in', OPEN_STATUSES)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .execute();
      return rows.map(toTask);
    });
  }

  async setOutcome(tx: OrgTransaction, ctx: CallContext, input: SetTaskOutcomeInput): Promise<ToolOkOutput> {
    return calls(tx, async () => {
      if (ctx.orgId !== tx.orgId) {
        throw new TypeError(`the call context is for ${ctx.orgId} but the transaction runs as ${tx.orgId} (Q24)`);
      }
      if (!SetTaskOutcomeInputSchema.safeParse(input).success) {
        throw new TypeError('setTaskOutcome takes one of the agent outcomes and an optional note (contracts Q20)');
      }
      if (ctx.direction === 'inbound') {
        throw new DomainError('not_allowed', 'An inbound call has no task, so there is no outcome to set.');
      }
      const row = await this.#lock(tx, ctx.taskId);
      if (row === null) throw new DomainError('not_found', "There is no such task: this call's task is gone.");
      if (row.status !== 'in_progress') {
        throw new DomainError(
          'conflict',
          "The call's task has no attempt in progress, so its outcome can't change now.",
        );
      }
      await db(tx)
        .updateTable('calls.tasks')
        .set({ agent_outcome: input.outcome, note: input.note ?? null, agent_call_id: ctx.callId })
        .where('id', '=', ctx.taskId)
        .execute();
      if (input.outcome === 'opted_out') {
        // "Stop calling me" (tools.ts SetTaskOutcomeInputSchema; 11.3; L-2), once per call.
        const consent = this.#deps.consent();
        const records = await consent.history(tx, ctx.phone);
        if (!records.some((record) => isStopCalling(record) && isFromCall(record, ctx.callId))) {
          await consent.recordFromCall(tx, ctx, {
            channel: 'voice',
            purpose: 'any',
            status: 'withdrawn',
            wording: input.note ?? STOP_CALLING_WORDING,
          });
        }
      }
      return { ok: true };
    });
  }

  async startAttempt(tx: OrgTransaction, id: CallTaskId): Promise<CallTaskStart> {
    return calls(tx, async () => {
      const now = this.#deps.now();
      // One statement claims the task, so of concurrent claims exactly one updates the row: the others
      // wait for its lock, then find it no longer scheduled.
      const claimed = await db(tx)
        .updateTable('calls.tasks')
        .set({
          status: 'in_progress',
          next_attempt_at: null,
          agent_outcome: null,
          agent_call_id: null,
          claimed_at: now,
        })
        .where('id', '=', id)
        .where('status', '=', 'scheduled')
        .where('next_attempt_at', '<=', now)
        .returningAll()
        .executeTakeFirst();
      if (claimed !== undefined) {
        const task = toTask(claimed);
        await this.#updated(tx, task, claimed.version);
        return { started: true, task };
      }
      const row = await db(tx).selectFrom('calls.tasks').selectAll().where('id', '=', id).executeTakeFirst();
      if (row === undefined) throw new DomainError('not_found', 'There is no such task.');
      const task = toTask(row);
      if (task.status === 'in_progress') return { started: false, why: 'claimed', task };
      if (task.status !== 'scheduled') return { started: false, why: 'not_scheduled', task };
      return { started: false, why: 'not_due', task };
    });
  }

  async finishAttempt(tx: OrgTransaction, input: CallTaskFinishInput): Promise<CallTask> {
    return calls(tx, async () => {
      assertAttemptResult(input.result);
      const row = await this.#lock(tx, input.taskId);
      if (row === null) throw new DomainError('not_found', 'There is no such task.');
      const task = toTask(row);
      const result = input.result;
      if (result.kind === 'called' && result.callId === task.lastCallId) return task;
      if (task.status !== 'in_progress') {
        throw new DomainError('conflict', 'The task has no attempt in progress: claim it with startAttempt first.');
      }
      const claimedAt = row.claimed_at ?? this.#deps.now();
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
          row.agent_call_id === result.callId && task.agentOutcome !== null ? task.agentOutcome : result.observed;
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
      const { version } = await db(tx)
        .updateTable('calls.tasks')
        .set({
          status: task.status,
          attempts: task.attempts,
          route_failures: task.routeFailures,
          next_attempt_at: task.nextAttemptAt,
          last_attempt_at: task.lastAttemptAt,
          last_attempt_outcome: task.lastAttemptOutcome,
          last_reason: task.lastReason,
          last_call_id: task.lastCallId,
          outcome: task.outcome,
          agent_outcome: null,
          agent_call_id: null,
          claimed_at: null,
        })
        .where('id', '=', task.id)
        .returning('version')
        .executeTakeFirstOrThrow();
      const events = this.#deps.events();
      if (result.kind === 'skipped') {
        await events.emit(tx, {
          type: 'call_task.skipped',
          data: {
            task_id: task.id,
            campaign_id: task.campaignId,
            reason: result.reason,
            next_attempt_at: task.nextAttemptAt?.toISOString() ?? null,
          },
        });
      }
      await this.#updated(tx, task, version);
      // end() changed the status after the check above narrowed it.
      if ((task.status as CallTaskStatus) === 'done' && task.outcome !== null) {
        await events.emit(tx, {
          type: 'call_task.completed',
          data: {
            task_id: task.id,
            campaign_id: task.campaignId,
            outcome: task.outcome,
            attempts: task.attempts,
            call_id: task.lastCallId,
          },
        });
      }
      return task;
    });
  }

  async eraseContact(tx: OrgTransaction, contactId: ContactId): Promise<CallTaskErasure> {
    return calls(tx, async () => {
      // Every task of the contact is locked first, so a concurrent claim either came first (the erase is
      // refused) or waits, then finds no task (startAttempt answers not_found).
      const rows = await db(tx)
        .selectFrom('calls.tasks')
        .selectAll()
        .where('contact_id', '=', contactId)
        .orderBy('id')
        .forUpdate()
        .execute();
      if (rows.some((row) => row.status === 'in_progress')) {
        throw new DomainError('conflict', "The contact's call is under way: erase them once it has ended.");
      }
      const events = this.#deps.events();
      const cancelled: CallTaskId[] = [];
      for (const row of rows) {
        const task = toTask(row);
        if (task.status !== 'held' && task.status !== 'scheduled') continue;
        // Cancelled as POST /v1/call-tasks/{id}/cancel does, for whoever shows it; the row goes below.
        end(task, 'cancelled', null);
        await emitUpdated(tx, events, task, nextVersion(row));
        cancelled.push(task.id);
      }
      const ids = rows.map((row) => row.id);
      // Only the rows locked above: a task made since keeps the contact, whose deletion then fails.
      if (ids.length > 0) await db(tx).deleteFrom('calls.tasks').where('id', 'in', ids).execute();
      // The other modules learn that each task is gone (calls.task.updated.v1 with `deleted`).
      for (const row of rows) {
        const task = toTask(row);
        if (cancelled.includes(task.id)) end(task, 'cancelled', null);
        await emitTaskChange(tx, task, nextVersion(row) + 1, true);
      }
      return { deleted: ids, cancelled };
    });
  }

  /**
   * Cancels a `held` or `scheduled` task (10.4 `POST /v1/call-tasks/{id}/cancel`): staff close a
   * held callback this way once they have called back themselves (CallTaskStatusSchema). A
   * `cancelled` task is answered unchanged. Refuses with `not_found` for an unknown task (or another
   * organization's), and `conflict` for one in progress or closed.
   */
  async cancel(tx: OrgTransaction, id: CallTaskId): Promise<CallTask> {
    return cancelTask(tx, id, this.#deps.events());
  }

  async #lock(tx: OrgTransaction, id: CallTaskId): Promise<TaskRow | null> {
    return lockTask(tx, id);
  }

  /** `calls.org_settings.auto_callback`, the organization's calls setting (8: default on, also with no row). */
  async #autoCallback(tx: OrgTransaction): Promise<boolean> {
    const org = await db(tx)
      .selectFrom('calls.org_settings')
      .select('auto_callback')
      .where('org_id', '=', tx.orgId)
      .executeTakeFirst();
    return org?.auto_callback ?? true;
  }

  async #insert(tx: OrgTransaction, task: CallTask): Promise<void> {
    await db(tx)
      .insertInto('calls.tasks')
      .values({
        id: task.id,
        org_id: tx.orgId,
        contact_id: task.contactId,
        phone: task.phone,
        purpose: task.purpose,
        goal: task.goal,
        subject_ref: task.subject === null ? null : JSON.stringify(task.subject),
        // A callback comes from the message it was asked for in, the calls module's callback request.
        source_module: task.purpose === 'callback' && task.subject?.kind === 'message' ? 'calls' : null,
        source_id: task.purpose === 'callback' && task.subject?.kind === 'message' ? task.subject.id : null,
        campaign_id: task.campaignId,
        not_before: task.notBefore,
        not_after: task.notAfter,
        allow_transfer: task.allowTransfer,
        status: task.status,
        next_attempt_at: task.nextAttemptAt,
        created_at: task.createdAt,
        updated_at: task.createdAt,
      })
      .execute();
    await this.#updated(tx, task, 1);
  }

  async #updated(tx: OrgTransaction, task: CallTask, version: number | string): Promise<void> {
    await emitUpdated(tx, this.#deps.events(), task, version);
  }

  /**
   * A subject exists; an appointment subject is the contact's (10.4 `subject`; OUT-6); and a
   * callback's message subject is a request for a callback to the contact's number, its consent
   * basis (11.1; contracts Q160, Q234).
   */
  async #checkSubject(
    tx: OrgTransaction,
    subject: CallTaskSubject,
    contact: { id: string; phone: E164 },
    purpose: OutboundPurpose,
  ): Promise<void> {
    if (!CallTaskSubjectSchema.safeParse(subject).success) {
      throw new TypeError('a subject is { kind: message | appointment, id: an ID } (10.4)');
    }
    if (subject.kind === 'message') {
      const message = await this.#deps.messages().get(tx, subject.id);
      if (message === null) throw new DomainError('not_found', 'There is no such message.');
      if (
        purpose === 'callback' &&
        !(message.callbackNumber === contact.phone && CALLBACK_REQUESTS.has(message.callback))
      ) {
        throw new DomainError(
          'invalid_input',
          "The message didn't ask for a callback to this contact's number, so a callback can't stand on it.",
        );
      }
      return;
    }
    const appointment = await this.#deps.appointments().get(tx, subject.id);
    if (appointment === null) throw new DomainError('not_found', 'There is no such appointment.');
    if (appointment.contactId !== contact.id) {
      throw new DomainError(
        'invalid_input',
        "The appointment belongs to another contact: a task is only about its own contact's.",
      );
    }
  }
}

/** Runs `work` as the calls module, which owns `calls.tasks`. */
function calls<T>(tx: OrgTransaction, work: () => Promise<T>): Promise<T> {
  return inModule(tx, 'calls', work);
}

/**
 * The transaction as the calls module. Every query of this package runs inside `calls` (or the
 * routes' and purge's own `inModule(tx, 'calls')`); this checks it, so a query never runs as another
 * module's role.
 */
function db(tx: OrgTransaction): Transaction<AllTables> {
  if (currentModule(tx) !== 'calls') throw new Error('call-task queries run inside inModule(tx, "calls")');
  return orgDb(tx);
}

/** The version a row has after one update (voice.track_version bumps it by one). */
function nextVersion(row: TaskRow): number {
  return Number(row.version) + 1;
}

/**
 * Cancels a `held` or `scheduled` task (10.4 `POST /v1/call-tasks/{id}/cancel`): staff close a held
 * callback this way once they have called back themselves (CallTaskStatusSchema). A `cancelled` task
 * is answered unchanged. Refuses with `not_found` for an unknown task (or another organization's),
 * and `conflict` for one in progress or closed.
 */
export async function cancelTask(
  tx: OrgTransaction,
  id: CallTaskId,
  events: EventSink<OrgTransaction>,
): Promise<CallTask> {
  return calls(tx, () => cancelLocked(tx, id, events));
}

async function cancelLocked(tx: OrgTransaction, id: CallTaskId, events: EventSink<OrgTransaction>): Promise<CallTask> {
  const row = await lockTask(tx, id);
  if (row === null) throw new DomainError('not_found', 'There is no such call task.');
  const task = toTask(row);
  if (task.status === 'cancelled') return task;
  if (task.status !== 'held' && task.status !== 'scheduled') {
    throw new DomainError(
      'conflict',
      task.status === 'in_progress'
        ? 'The task is being called now: it can be cancelled once the attempt finishes.'
        : `The task is already ${task.status.replace('_', ' ')}, so there is nothing to cancel.`,
    );
  }
  end(task, 'cancelled', null);
  const { version } = await db(tx)
    .updateTable('calls.tasks')
    .set({ status: 'cancelled', next_attempt_at: null, outcome: null })
    .where('id', '=', id)
    .returning('version')
    .executeTakeFirstOrThrow();
  await emitUpdated(tx, events, task, version);
  return task;
}

/** The task's row, locked until the transaction ends; null when it doesn't exist. */
async function lockTask(tx: OrgTransaction, id: CallTaskId): Promise<TaskRow | null> {
  const row = await db(tx).selectFrom('calls.tasks').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  return row ?? null;
}

/**
 * `call_task.updated`: the task was made, or its status, attempts or next attempt changed (10.9); and
 * the same change as `calls.task.updated.v1` for the other modules, at the row's `version` after it.
 */
async function emitUpdated(
  tx: OrgTransaction,
  events: EventSink<OrgTransaction>,
  task: CallTask,
  version: number | string,
): Promise<void> {
  await events.emit(tx, {
    type: 'call_task.updated',
    data: {
      task_id: task.id,
      campaign_id: task.campaignId,
      status: task.status,
      attempts: task.attempts,
      next_attempt_at: task.nextAttemptAt?.toISOString() ?? null,
    },
  });
  await emitTaskChange(tx, task, version, false);
}

/** The payload of `calls.task.updated.v1` (calls baseline header): IDs, codes, counts and times. */
export interface TaskUpdatedPayload {
  task_id: string;
  contact_id: string;
  purpose: OutboundPurpose;
  status: CallTaskStatus;
  attempts: number;
  next_attempt_at: string | null;
  last_call_id: string | null;
  outcome: TaskOutcome | null;
  campaign_id: string | null;
  subject: CallTaskSubject | null;
  /** True when the task was erased with its contact: no row is left. */
  deleted: boolean;
}

/** Writes `calls.task.updated.v1` to the calls outbox, inside the calls module. */
async function emitTaskChange(
  tx: OrgTransaction,
  task: CallTask,
  version: number | string,
  deleted: boolean,
): Promise<void> {
  const payload: TaskUpdatedPayload = {
    task_id: task.id,
    contact_id: task.contactId,
    purpose: task.purpose,
    status: task.status,
    attempts: task.attempts,
    next_attempt_at: task.nextAttemptAt?.toISOString() ?? null,
    last_call_id: task.lastCallId,
    outcome: task.outcome,
    campaign_id: task.campaignId,
    subject: task.subject === null ? null : { ...task.subject },
    deleted,
  };
  await emit(tx, {
    type: 'calls.task.updated.v1',
    aggregateType: 'task',
    aggregateId: task.id,
    aggregateVersion: version,
    payload: payload as unknown as Record<string, unknown>,
  });
}

/** A new task's fields; the counters and the last attempt start empty. */
function newTask(
  fields: Pick<
    CallTask,
    | 'id'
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
    ...fields,
    subject: fields.subject === null ? null : { ...fields.subject },
    notBefore: new Date(fields.notBefore.getTime()),
    notAfter: fields.notAfter === null ? null : new Date(fields.notAfter.getTime()),
    nextAttemptAt: fields.nextAttemptAt === null ? null : new Date(fields.nextAttemptAt.getTime()),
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

/** A row as the contracts' CallTask; the stored codes are checked, so a bad row fails loudly. */
export function toTask(row: TaskRow): CallTask {
  return {
    id: row.id,
    contactId: row.contact_id,
    phone: row.phone as E164,
    purpose: OutboundPurposeSchema.parse(row.purpose),
    goal: row.goal,
    subject: row.subject_ref === null ? null : CallTaskSubjectSchema.parse(row.subject_ref),
    campaignId: row.campaign_id,
    notBefore: row.not_before,
    notAfter: row.not_after,
    allowTransfer: row.allow_transfer,
    status: CallTaskStatusSchema.parse(row.status),
    attempts: row.attempts,
    routeFailures: row.route_failures,
    nextAttemptAt: row.next_attempt_at,
    lastAttemptAt: row.last_attempt_at,
    lastAttemptOutcome: row.last_attempt_outcome === null ? null : TaskOutcomeSchema.parse(row.last_attempt_outcome),
    lastCallId: row.last_call_id,
    lastReason: row.last_reason === null ? null : CallTaskReasonSchema.parse(row.last_reason),
    agentOutcome: row.agent_outcome === null ? null : SetTaskOutcomeInputSchema.shape.outcome.parse(row.agent_outcome),
    note: row.note,
    outcome: row.outcome === null ? null : TaskOutcomeSchema.parse(row.outcome),
    createdAt: row.created_at,
  };
}

/** The task as mayCall reads it. No campaign is read until W5-CAMP: only `selling` sells (contracts Q163; L-6). */
function mayCallTaskOf(task: CallTask): MayCallTask {
  return {
    id: task.id,
    contactId: task.contactId,
    phone: task.phone,
    purpose: task.purpose,
    subject: task.subject === null ? null : { ...task.subject },
    campaignId: task.campaignId,
    attempts: task.attempts,
    lastAttemptAt: task.lastAttemptAt,
    lastAttemptOutcome: task.lastAttemptOutcome,
    notBefore: new Date(task.notBefore.getTime()),
    notAfter: task.notAfter === null ? null : new Date(task.notAfter.getTime()),
    selling: task.purpose === 'selling',
  };
}

function standingReason(answer: MayCallResult): MayCallStandingReason | null {
  if (answer.allow || !STANDING_REASONS.has(answer.reason)) return null;
  return answer.reason as MayCallStandingReason;
}

/**
 * Whether a callback may be promised as automatic on this answer (TaskService.createCallback;
 * contracts Q18, Q231): mayCall allows it, or refuses for a reason that isn't standing and names a
 * next time to try.
 */
function canRunUnattended(answer: MayCallResult): boolean {
  if (answer.allow) return true;
  return !STANDING_REASONS.has(answer.reason) && answer.nextAttemptAt !== null;
}

/** Ends the task in `status` with `outcome` (OUT-4; 11.2 step 7); it has no next attempt. */
function end(task: CallTask, status: CallTaskStatus, outcome: TaskOutcome | null): void {
  task.status = status;
  task.outcome = outcome;
  task.nextAttemptAt = null;
}

/** A voice withdrawal for any purpose: "stop calling me" (11.3; L-2). */
function isStopCalling(record: ConsentRecord): boolean {
  return record.channel === 'voice' && record.purpose === 'any' && record.status === 'withdrawn';
}

function isFromCall(record: ConsentRecord, callId: CallId): boolean {
  return record.source.kind === 'call' && record.source.ref === callId;
}

function assertE164(phone: string): void {
  if (!E164Schema.safeParse(phone).success) throw new TypeError(`not an E.164 number: ${phone}`);
}

/** In-process inputs that break their own types are the caller's bug (contracts Q24, Q193). */
function assertAttemptResult(result: CallTaskAttemptResult): void {
  if (result.kind === 'skipped') {
    if (!CallTaskReasonSchema.safeParse(result.reason).success) {
      throw new TypeError(`not a task reason: ${result.reason}`);
    }
    if (result.nextAttemptAt !== null && Number.isNaN(result.nextAttemptAt.getTime())) {
      throw new TypeError('nextAttemptAt is a valid Date or null');
    }
    if (result.nextAttemptAt === null && WAITING_REASONS.has(result.reason)) {
      throw new TypeError(
        `${result.reason} waits: finish it with the time to check again, never null (contracts Q193)`,
      );
    }
    return;
  }
  if (result.kind === 'called') {
    if (!TaskOutcomeSchema.safeParse(result.observed).success) {
      throw new TypeError(`not an outcome: ${result.observed}`);
    }
    if (result.callId.length === 0) throw new TypeError('a call was placed, so it has an ID');
    return;
  }
  throw new TypeError('an attempt is skipped or called (9.2)');
}

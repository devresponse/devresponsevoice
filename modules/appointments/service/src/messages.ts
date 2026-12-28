// Messages the agent takes on a call (W1-APPT; design 10.3 takeMessage, IN-3; contracts
// MessageService, QUESTIONS.md Q18 and Q234), with the callback the caller asked for made through
// TaskService.createCallback (20.5 W1-APPT; OUT-8). The message is written first, because the task's
// subject is the message, then the callback runs inside a savepoint of the same transaction: when it
// fails, whatever it throws, only its own writes are undone, the message stays with `not_arranged`, and
// the error is reported (QUESTIONS.md Q11). `message.created` is emitted, and the call's staff email
// queued, in the same transaction.
//
// recordVoicemail stores a voicemail the safety net recorded (IN-10; contracts Q147, Q266) as a
// `voicemail` message with no call, emits `message.created`, and queues the voicemail's own staff
// email, all in W1-SAFE's import transaction (QUESTIONS.md Q19). recordChatMessage stores what a visitor
// of the text chat left for the team; the chat sends that staff email itself (contracts Q276).

import {
  type CallContext,
  type ChatMessageInput,
  type E164,
  E164Schema,
  type MessageCallback,
  type MessageId,
  type MessageRecord,
  type MessageService,
  type MessageSource,
  type OrgTransaction,
  type TakeMessageInput,
  type TakeMessageOutput,
  type VoicemailMessageInput,
  voicemailMessageBody,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { orgDb, type VoiceDatabase } from '@devresponse/voice-db';
import { type Selectable, sql } from 'kysely';
import { requireSameOrg } from './appointments.ts';
import type { AppointmentDeps } from './deps.ts';
import { queueStaffEmail, queueVoicemailEmail } from './staff-emails.ts';
import type { AppointmentTables, MessagesTable } from './tables.ts';

type Db = AppointmentTables & VoiceDatabase;

/** What a failed callback is reported with, besides the error log line (QUESTIONS.md Q11). */
export interface CallbackFailureReport {
  orgId: string;
  messageId: MessageId;
  callId: string | null;
}

export interface MessageServiceOptions {
  deps: AppointmentDeps;
  /**
   * Called with each createCallback error the service caught, as thrown, after the error line is
   * logged: the hook for an error tracker (15; QUESTIONS.md Q11). Default: the log line alone.
   */
  onCallbackFailure?: (error: unknown, report: CallbackFailureReport) => void;
}

export class PostgresMessageService implements MessageService {
  readonly #deps: AppointmentDeps;
  readonly #onCallbackFailure: (error: unknown, report: CallbackFailureReport) => void;

  constructor(options: MessageServiceOptions) {
    this.#deps = options.deps;
    this.#onCallbackFailure = options.onCallbackFailure ?? (() => {});
  }

  async takeMessage(tx: OrgTransaction, ctx: CallContext, input: TakeMessageInput): Promise<TakeMessageOutput> {
    requireSameOrg(tx, ctx);
    const db = orgDb<Db>(tx);
    const now = this.#deps.now();
    const id: MessageId = newId('message', now.getTime());
    const callbackNumber: E164 | null = input.callback_number ?? ctx.phone;
    const contact = ctx.phone === null ? null : await this.#deps.contacts().findByNumber(tx, ctx.phone);
    const name = input.name?.trim() || null;
    await db
      .insertInto('messages')
      .values({
        id,
        org_id: tx.orgId,
        call_id: ctx.callId,
        contact_id: contact?.id ?? null,
        from_number: ctx.phone,
        name,
        callback_number: callbackNumber,
        body: input.body,
        urgent: input.urgent ?? false,
        callback: 'not_requested',
        callback_task_id: null,
        created_at: now,
        updated_at: now,
      })
      .execute();

    let callback: MessageCallback = 'not_requested';
    let taskId: string | null = null;
    if (input.wants_callback === true) {
      if (callbackNumber === null) {
        callback = 'not_possible';
      } else {
        const made = await this.#callback(tx, {
          id,
          callId: ctx.callId,
          phone: callbackNumber,
          name,
          body: input.body,
        });
        callback = made.callback;
        taskId = made.taskId;
      }
      if (callback !== 'not_requested') {
        await db.updateTable('messages').set({ callback, callback_task_id: taskId }).where('id', '=', id).execute();
      }
    }
    await this.#deps.events().emit(tx, {
      type: 'message.created',
      data: { message_id: id, call_id: ctx.callId, urgent: input.urgent ?? false, callback_task_id: taskId },
    });
    await queueStaffEmail(this.#deps.jobs(), tx, ctx.callId);
    return { message_id: id, callback, callback_task_id: taskId };
  }

  async recordVoicemail(tx: OrgTransaction, input: VoicemailMessageInput): Promise<MessageRecord> {
    if (input.from !== null && !E164Schema.safeParse(input.from).success) {
      throw new TypeError(`not an E.164 number: ${input.from}`);
    }
    if (!(input.receivedAt instanceof Date) || Number.isNaN(input.receivedAt.getTime())) {
      throw new TypeError('a voicemail has the time it was received (receivedAt)');
    }
    // Throws a RangeError for a bad length, before anything is written.
    const body = voicemailMessageBody(input.durationSeconds);
    const db = orgDb<Db>(tx);
    const now = this.#deps.now();
    // The ID carries the time the caller called, as `created_at` does, so the list stays in order.
    const id: MessageId = newId('message', Math.max(0, input.receivedAt.getTime()));
    const contact = input.from === null ? null : await this.#deps.contacts().findByNumber(tx, input.from);
    const row = await db
      .insertInto('messages')
      .values({
        id,
        org_id: tx.orgId,
        call_id: null,
        contact_id: contact?.id ?? null,
        from_number: input.from,
        name: null,
        callback_number: input.from,
        body,
        urgent: false,
        callback: 'not_requested',
        callback_task_id: null,
        source: 'voicemail',
        created_at: input.receivedAt,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.#deps.events().emit(tx, {
      type: 'message.created',
      data: { message_id: id, call_id: null, urgent: false, callback_task_id: null },
    });
    await queueVoicemailEmail(this.#deps.jobs(), tx, id);
    return messageRecord(row);
  }

  async recordChatMessage(tx: OrgTransaction, input: ChatMessageInput): Promise<MessageRecord> {
    if (input.phone !== null && !E164Schema.safeParse(input.phone).success) {
      throw new TypeError('the phone number a chat gives is E.164');
    }
    if (input.phone === null && input.email === null) throw new TypeError('a chat message has a phone or an email');
    const now = this.#deps.now();
    const id: MessageId = newId('message', now.getTime());
    const row = await orgDb<Db>(tx)
      .insertInto('messages')
      .values({
        id,
        org_id: tx.orgId,
        call_id: null,
        // The number isn't verified, so the message isn't filed under the contact it may belong to.
        contact_id: null,
        from_number: null,
        name: input.name,
        callback_number: input.phone,
        body: input.body,
        urgent: false,
        callback: 'not_requested',
        callback_task_id: null,
        source: 'chat',
        chat_conversation_id: input.conversationId,
        email: input.email,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.#deps.events().emit(tx, {
      type: 'message.created',
      data: { message_id: id, call_id: null, urgent: false, callback_task_id: null },
    });
    return messageRecord(row);
  }

  async get(tx: OrgTransaction, id: MessageId): Promise<MessageRecord | null> {
    const row = await orgDb<Db>(tx).selectFrom('messages').selectAll().where('id', '=', id).executeTakeFirst();
    return row === undefined ? null : messageRecord(row);
  }

  /**
   * createCallback in a savepoint, so that its failure undoes only its own writes (QUESTIONS.md Q234).
   * Any error becomes `not_arranged`, and is reported, never swallowed.
   */
  async #callback(
    tx: OrgTransaction,
    message: { id: MessageId; callId: string | null; phone: E164; name: string | null; body: string },
  ): Promise<{ callback: MessageCallback; taskId: string | null }> {
    const db = orgDb(tx);
    await sql`savepoint messages_callback`.execute(db);
    try {
      const made = await this.#deps.tasks().createCallback(tx, {
        messageId: message.id,
        phone: message.phone,
        name: message.name,
        goal: callbackGoal(message.body),
      });
      await sql`release savepoint messages_callback`.execute(db);
      return { callback: made.callback, taskId: made.task.id };
    } catch (error) {
      await sql`rollback to savepoint messages_callback`.execute(db);
      const report: CallbackFailureReport = { orgId: tx.orgId, messageId: message.id, callId: message.callId };
      this.#deps.logger().error('a callback a caller asked for could not be arranged; the message was kept', {
        ...report,
        error,
      });
      this.#onCallbackFailure(error, report);
      return { callback: 'not_arranged', taskId: null };
    }
  }
}

/**
 * The callback task's goal, for the agent's instructions on the callback call (10.4 `goal`). The
 * design gives no wording: it quotes the message, which the caller left for this purpose.
 */
export function callbackGoal(body: string): string {
  return `Call back the person who left this message: ${body}`;
}

export function messageRecord(row: Selectable<MessagesTable>): MessageRecord {
  return {
    id: row.id,
    source: row.source as MessageSource,
    callId: row.call_id,
    conversationId: row.chat_conversation_id,
    from: row.from_number,
    name: row.name,
    callbackNumber: row.callback_number,
    email: row.email,
    body: row.body,
    urgent: row.urgent,
    callback: row.callback as MessageCallback,
    callbackTaskId: row.callback_task_id,
    createdAt: row.created_at,
  };
}

// Messages the agent takes on a call (W1-APPT; design 10.3 takeMessage, IN-3; contracts
// MessageService, QUESTIONS.md Q18 and Q234), kept in the calls module (`calls.callback_requests`),
// with the callback the caller asked for made through TaskService.createCallback (20.5 W1-APPT; OUT-8).
// The message is written first, because the task's subject is the message, then the callback runs
// inside a savepoint of the same transaction: when it fails, whatever it throws, only its own writes
// are undone, the message stays with `not_arranged`, and the error is reported (QUESTIONS.md Q11).
// calls.callback.requested.v1 and the public `message.created` are emitted in the same transaction;
// the appointments module queues the call's staff email from the first (its consumer
// appointments_call_messages).
//
// recordVoicemail makes a voicemail the safety net recorded (IN-10; contracts Q147, Q266) a message:
// the `calls.voicemails` row (source `safety_net`, no call) is the message, with the same ID. The
// safety net stores that row first, with its carrier fields, and passes its ID (`voicemailId`):
// recordVoicemail links the caller's contact, sets `imported_at`, emits `message.created` and queues
// the voicemail's own staff email, all in W1-SAFE's import transaction (QUESTIONS.md Q19); the safety
// net emits calls.voicemail.received.v1 itself. Without `voicemailId` it stores a new row, marked
// imported, and emits calls.voicemail.received.v1 too.
//
// recordChatMessage stores what a visitor of the text chat left for the team as the chat module's
// hand-off (chat-handoffs.ts); the chat sends that staff email itself (contracts Q276).
// Every method runs as the calls module (db.ts).

import {
  type CallContext,
  type ChatMessageInput,
  type E164,
  E164Schema,
  type MessageCallback,
  type MessageId,
  type MessageRecord,
  type MessageService,
  type OrgTransaction,
  type TakeMessageInput,
  type TakeMessageOutput,
  type VoicemailMessageInput,
  voicemailMessageBody,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { emit } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { insertChatHandoff, readChatHandoff } from './chat-handoffs.ts';
import { callsDb, requireSameOrg, scoped } from './db.ts';
import type { MessageDeps } from './deps.ts';
import { callbackRow, handoffRow, type MessageRow, messageRecord, type VoicemailRow, voicemailRow } from './rows.ts';
import { queueVoicemailEmail } from './voicemail-email.ts';

/** What a failed callback is reported with, besides the error log line (QUESTIONS.md Q11). */
export interface CallbackFailureReport {
  orgId: string;
  messageId: MessageId;
  callId: string | null;
}

export interface MessageServiceOptions {
  deps: MessageDeps;
  /**
   * Called with each createCallback error the service caught, as thrown, after the error line is
   * logged: the hook for an error tracker (15; QUESTIONS.md Q11). Default: the log line alone.
   */
  onCallbackFailure?: (error: unknown, report: CallbackFailureReport) => void;
}

export class PostgresMessageService implements MessageService {
  readonly #deps: MessageDeps;
  readonly #onCallbackFailure: (error: unknown, report: CallbackFailureReport) => void;

  constructor(options: MessageServiceOptions) {
    this.#deps = options.deps;
    this.#onCallbackFailure = options.onCallbackFailure ?? (() => {});
  }

  takeMessage(tx: OrgTransaction, ctx: CallContext, input: TakeMessageInput): Promise<TakeMessageOutput> {
    return scoped(tx, () => this.#takeMessage(tx, ctx, input));
  }

  async #takeMessage(tx: OrgTransaction, ctx: CallContext, input: TakeMessageInput): Promise<TakeMessageOutput> {
    requireSameOrg(tx, ctx);
    const db = callsDb(tx);
    const now = this.#deps.now();
    const id: MessageId = newId('message', now.getTime());
    const callbackNumber: E164 | null = input.callback_number ?? ctx.phone;
    const contact = ctx.phone === null ? null : await this.#deps.contacts().findByNumber(tx, ctx.phone);
    const name = input.name?.trim() || null;
    const urgent = input.urgent ?? false;
    await db
      .insertInto('calls.callback_requests')
      .values({
        id,
        org_id: tx.orgId,
        call_id: ctx.callId,
        contact_id: contact?.id ?? null,
        from_number: ctx.phone,
        name,
        callback_number: callbackNumber,
        body: input.body,
        urgent,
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
        await db
          .updateTable('calls.callback_requests')
          .set({ callback, callback_task_id: taskId })
          .where('org_id', '=', tx.orgId)
          .where('id', '=', id)
          .execute();
      }
    }
    const row = await db
      .selectFrom('calls.callback_requests')
      .select('version')
      .where('org_id', '=', tx.orgId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    await emit(tx, {
      type: 'calls.callback.requested.v1',
      aggregateType: 'callback_request',
      aggregateId: id,
      aggregateVersion: Number(row.version),
      payload: {
        message_id: id,
        call_id: ctx.callId,
        contact_id: contact?.id ?? null,
        urgent,
        callback,
        callback_task_id: taskId,
        created_at: now.toISOString(),
      },
    });
    await this.#deps.events().emit(tx, {
      type: 'message.created',
      data: { message_id: id, call_id: ctx.callId, urgent, callback_task_id: taskId },
    });
    return { message_id: id, callback, callback_task_id: taskId };
  }

  recordVoicemail(tx: OrgTransaction, input: VoicemailMessageInput): Promise<MessageRecord> {
    if (input.from !== null && !E164Schema.safeParse(input.from).success) {
      throw new TypeError(`not an E.164 number: ${input.from}`);
    }
    if (!(input.receivedAt instanceof Date) || Number.isNaN(input.receivedAt.getTime())) {
      throw new TypeError('a voicemail has the time it was received (receivedAt)');
    }
    // Throws a RangeError for a bad length, before anything is written.
    voicemailMessageBody(input.durationSeconds);
    return scoped(tx, () => this.#recordVoicemail(tx, input));
  }

  async #recordVoicemail(tx: OrgTransaction, input: VoicemailMessageInput): Promise<MessageRecord> {
    if (input.voicemailId !== undefined) return this.#importVoicemail(tx, input.voicemailId);
    const now = this.#deps.now();
    // The ID carries the time the caller called, as `created_at` does, so the list stays in order.
    const id: MessageId = newId('message', Math.max(0, input.receivedAt.getTime()));
    const contact = input.from === null ? null : await this.#deps.contacts().findByNumber(tx, input.from);
    const row = await callsDb(tx)
      .insertInto('calls.voicemails')
      .values({
        id,
        org_id: tx.orgId,
        call_id: null,
        contact_id: contact?.id ?? null,
        source: 'safety_net',
        from_number: input.from,
        duration_seconds: input.durationSeconds,
        received_at: input.receivedAt,
        imported_at: now,
        created_at: input.receivedAt,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await emit(tx, {
      type: 'calls.voicemail.received.v1',
      aggregateType: 'voicemail',
      aggregateId: id,
      aggregateVersion: Number(row.version),
      payload: {
        voicemail_id: id,
        message_id: id,
        source: 'safety_net',
        call_id: null,
        contact_id: row.contact_id,
        from: row.from_number,
        duration_seconds: row.duration_seconds,
        received_at: row.received_at.toISOString(),
      },
    });
    return this.#announceVoicemail(tx, row);
  }

  /**
   * Turns the voicemail row the safety net stored into the message: links the caller's contact when
   * the row has none, sets `imported_at`. The safety net emits its own calls.voicemail.received.v1,
   * with its carrier fields and recording, so none is emitted here.
   */
  async #importVoicemail(tx: OrgTransaction, voicemailId: string): Promise<MessageRecord> {
    const db = callsDb(tx);
    const stored = await db
      .selectFrom('calls.voicemails')
      .selectAll()
      .where('org_id', '=', tx.orgId)
      .where('id', '=', voicemailId)
      .forUpdate()
      .executeTakeFirst();
    if (stored === undefined) throw new Error(`there is no voicemail ${voicemailId} to record as a message`);
    if (stored.source !== 'safety_net') throw new Error(`voicemail ${voicemailId} is not the safety net's`);
    if (stored.imported_at !== null) throw new Error(`voicemail ${voicemailId} is already a message`);
    const contactId =
      stored.contact_id ??
      (stored.from_number === null
        ? null
        : ((await this.#deps.contacts().findByNumber(tx, stored.from_number as E164))?.id ?? null));
    const row = await db
      .updateTable('calls.voicemails')
      .set({ contact_id: contactId, imported_at: this.#deps.now() })
      .where('org_id', '=', tx.orgId)
      .where('id', '=', voicemailId)
      .returningAll()
      .executeTakeFirstOrThrow();
    return this.#announceVoicemail(tx, row);
  }

  /** The public `message.created` and the voicemail's staff email, in the import's transaction. */
  async #announceVoicemail(tx: OrgTransaction, row: VoicemailRow): Promise<MessageRecord> {
    await this.#deps.events().emit(tx, {
      type: 'message.created',
      data: { message_id: row.id, call_id: null, urgent: false, callback_task_id: null },
    });
    await queueVoicemailEmail(this.#deps.jobs(), tx, row.id);
    return messageRecord(voicemailRow(row));
  }

  async recordChatMessage(tx: OrgTransaction, input: ChatMessageInput): Promise<MessageRecord> {
    if (input.phone !== null && !E164Schema.safeParse(input.phone).success) {
      throw new TypeError('the phone number a chat gives is E.164');
    }
    if (input.phone === null && input.email === null) throw new TypeError('a chat message has a phone or an email');
    return scoped(tx, async () => {
      const now = this.#deps.now();
      const id: MessageId = newId('message', now.getTime());
      const row = await insertChatHandoff(tx, {
        id,
        conversationId: input.conversationId,
        name: input.name,
        phone: input.phone,
        email: input.email,
        body: input.body,
        at: now,
      });
      await this.#deps.events().emit(tx, {
        type: 'message.created',
        data: { message_id: id, call_id: null, urgent: false, callback_task_id: null },
      });
      return messageRecord(handoffRow(row));
    });
  }

  get(tx: OrgTransaction, id: MessageId): Promise<MessageRecord | null> {
    return scoped(tx, async () => {
      const row = await findMessage(tx, id);
      return row === null ? null : messageRecord(row);
    });
  }

  /**
   * createCallback in a savepoint, so that its failure undoes only its own writes (QUESTIONS.md Q234).
   * Any error becomes `not_arranged`, and is reported, never swallowed.
   */
  async #callback(
    tx: OrgTransaction,
    message: { id: MessageId; callId: string | null; phone: E164; name: string | null; body: string },
  ): Promise<{ callback: MessageCallback; taskId: string | null }> {
    const db = callsDb(tx);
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

/**
 * The message with this ID, from whichever table holds it (rows.ts), or null. Runs as the calls
 * module; a chat hand-off is read through chat-handoffs.ts. `lock` takes the row for an update.
 */
export async function findMessage(tx: OrgTransaction, id: string, lock = false): Promise<MessageRow | null> {
  const db = callsDb(tx);
  let callback = db
    .selectFrom('calls.callback_requests')
    .selectAll()
    .where('org_id', '=', tx.orgId)
    .where('id', '=', id);
  if (lock) callback = callback.forUpdate();
  const taken = await callback.executeTakeFirst();
  if (taken !== undefined) return callbackRow(taken);
  let voicemail = db
    .selectFrom('calls.voicemails')
    .selectAll()
    .where('org_id', '=', tx.orgId)
    .where('id', '=', id)
    .where('source', '=', 'safety_net')
    .where('imported_at', 'is not', null);
  if (lock) voicemail = voicemail.forUpdate();
  const recorded = await voicemail.executeTakeFirst();
  if (recorded !== undefined) return voicemailRow(recorded);
  const handoff = await readChatHandoff(tx, id, lock);
  return handoff === undefined ? null : handoffRow(handoff);
}

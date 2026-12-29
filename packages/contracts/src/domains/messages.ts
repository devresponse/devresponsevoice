// Messages the agent takes for the organization (W1-APPT; 10.3 takeMessage; IN-3), with callback
// requests (OUT-8; QUESTIONS.md Q18). A callback request becomes a call task through the TaskService
// interface (20.5 W1-APPT), in the same transaction as the message. A callback that can't be made
// never costs the caller their message (QUESTIONS.md Q234). A voicemail the safety net recorded while
// Voice couldn't answer becomes a message too, with no call (IN-10; QUESTIONS.md Q147, Q266), and so does
// what a visitor of the text chat leaves for the team (21.1 level 3; QUESTIONS.md Q276).

import { z } from 'zod';
import type { CallContext, CallId, CallTaskId, E164, MessageId, OrgTransaction } from '../common.ts';
import type { MessageCallback, TakeMessageInput, TakeMessageOutput } from '../tools.ts';

/**
 * Where a message came from (8 `messages.source`; QUESTIONS.md Q266): `call`, taken by the agent on a
 * call (takeMessage), `voicemail`, a voicemail the safety net recorded while Voice couldn't answer
 * and its import job turned into a message (recordVoicemail; IN-10), or `chat`, left in a text chat
 * (recordChatMessage; 21.1; Q276). A voicemail and a chat's message never have a call; a
 * call's message loses its call when the call is deleted (8), so `callId` alone can't tell them apart.
 */
export const MessageSourceSchema = z.enum(['call', 'voicemail', 'chat']);
export type MessageSource = z.infer<typeof MessageSourceSchema>;

/** A message, in process (8 `messages`). */
export interface MessageRecord {
  id: MessageId;
  /** `call` for a message taken on a call, `voicemail` for a safety-net voicemail (Q266), `chat` for a text chat's (Q276). */
  source: MessageSource;
  /**
   * The call it was taken on; null for a voicemail the safety net recorded while Voice couldn't
   * answer (IN-10; 9.1), and for a call's message once the call is deleted (8: the message stays).
   */
  callId: CallId | null;
  /** The text chat it was left in (`chat_conversations.id`); null for any other source. */
  conversationId: string | null;
  /** The number the caller called from; null when withheld, and for a chat's message. */
  from: E164 | null;
  /** The caller's name, if they gave it. */
  name: string | null;
  /** The number to call back: the one the caller gave, else their own; null when there is neither. */
  callbackNumber: E164 | null;
  /** The email address a chat's visitor gave; null for any other source. */
  email: string | null;
  /** The message, with every detail the caller wants passed on. */
  body: string;
  urgent: boolean;
  /** What happened to the callback, as the agent was told (QUESTIONS.md Q18). */
  callback: MessageCallback;
  /** The callback task: set exactly when `callback` is `automatic` or `staff_will_call`. */
  callbackTaskId: CallTaskId | null;
  /** When the message was taken; for a voicemail, when the carrier recorded it. */
  createdAt: Date;
}

/** A voicemail the safety net recorded, as its import job gives it to recordVoicemail (W1-SAFE; IN-10). */
export interface VoicemailMessageInput {
  /** The caller's number; null when it was withheld or isn't a phone number (the import job decides). */
  from: E164 | null;
  /** When the carrier recorded the voicemail: the message's `createdAt`. */
  receivedAt: Date;
  /** The recording's length in whole seconds, 0 or more; null when the carrier didn't give it. */
  durationSeconds: number | null;
  /**
   * The `calls.voicemails` row the safety net already stored for this voicemail (its carrier fields,
   * found again by its carrier call). recordVoicemail turns that row into the message, with the row's
   * ID as the message's, instead of storing a new row. Without it a new row is stored.
   */
  voicemailId?: string;
}

/** What a visitor of the text chat left for the team, as the chat gives it to recordChatMessage (21.1; Q276). */
export interface ChatMessageInput {
  /** The conversation it was left in, one of the organization's. */
  conversationId: string;
  name: string;
  /** How to reach the visitor: at least one of the two. Neither is verified. */
  phone: E164 | null;
  email: string | null;
  body: string;
}

/**
 * A safety-net voicemail's message body (IN-10; QUESTIONS.md Q266): what staff read in the list of
 * messages. It says that a voicemail was left and how long it is; what the caller said is in the
 * recording. In English, like the staff emails (10.4 "Staff emails"). Throws a RangeError for a length
 * that isn't a whole number of seconds, 0 or more.
 */
export function voicemailMessageBody(durationSeconds: number | null): string {
  const lead = 'The caller left a voicemail';
  const tail = 'while the agent could not take the call.';
  if (durationSeconds === null) return `${lead} ${tail}`;
  if (!Number.isSafeInteger(durationSeconds) || durationSeconds < 0) {
    throw new RangeError(`a voicemail's length is a whole number of seconds, 0 or more: ${durationSeconds}`);
  }
  return `${lead} of ${spokenLength(durationSeconds)} ${tail}`;
}

/** 42 seconds, 1 minute, 2 minutes 5 seconds. */
function spokenLength(seconds: number): string {
  const unit = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes === 0) return unit(rest, 'second');
  return rest === 0 ? unit(minutes, 'minute') : `${unit(minutes, 'minute')} ${unit(rest, 'second')}`;
}

/**
 * Messages (W1-APPT; 10.3, IN-3, IN-10). Every method runs in the organization's transaction and sees
 * only its messages: another organization's message doesn't exist for it (12). The `message.created`
 * event and the staff emails are the implementation's (W1-EVT; 10.4 "Staff emails").
 */
export interface MessageService {
  /**
   * takeMessage (10.3; IN-3): stores the message with the call (`ctx.callId`), the caller's number
   * (`ctx.phone`), and `callback_number`, or else the caller's number, as the number to call back.
   * Then the callback (QUESTIONS.md Q18):
   * - without `wants_callback`: `not_requested`, and no task;
   * - with it but no number to call back (withheld, and none given): `not_possible`, and no task;
   * - with it and a number: TaskService.createCallback makes the task, and its answer says
   *   `automatic` or `staff_will_call`; `callback_task_id` is the task's ID.
   * - with it and a number, when createCallback fails, whatever it throws: `not_arranged`, and no
   *   task. The message is kept, with the number to call back, and the answer is returned, not
   *   thrown: the agent tells the caller the message is passed on and promises no call. The service
   *   runs createCallback so that its failure undoes only the callback's own writes, such as inside a
   *   savepoint of the organization's transaction, because a failed statement would otherwise undo
   *   the message with it (10.3 "one transaction per tool"; QUESTIONS.md Q234). The service never
   *   swallows what it caught: it reports the error, with the organization and the message's ID, as
   *   an error to the log and the error tracker (15), so a broken task service, or a bug in the
   *   service's own wiring, leaves a trace and is not taken for callbacks nobody could arrange.
   * Refuses nothing. Called by W1-TOOLS, on inbound and outbound calls.
   */
  takeMessage(tx: OrgTransaction, ctx: CallContext, input: TakeMessageInput): Promise<TakeMessageOutput>;

  /**
   * recordVoicemail (IN-10; 9.1 "Safety net"; QUESTIONS.md Q147, Q266): stores a voicemail the safety
   * net recorded as a message with `source` `voicemail` and no call. `from` is the caller's number and
   * also the number to call back; there is no name, it isn't urgent, its callback is `not_requested`
   * with no task (nobody asked the caller), its body is `voicemailMessageBody(durationSeconds)`, and its
   * `createdAt` is `receivedAt`, so it sits in the list of messages at the time the caller called. It
   * emits `message.created` (with `call_id` null) and sends the staff email for the voicemail (10.4
   * "Staff emails": "for each voicemail the safety net records"), both in this transaction.
   *
   * Without `voicemailId`, each call stores a new message. The import job (W1-SAFE) stores its own
   * voicemail row first, found again by its unique carrier call, and passes its ID as `voicemailId`:
   * that row becomes the message (once; a second import of it throws), so a voicemail is never
   * imported twice. Throws a TypeError for a `from` that isn't E.164 or a `receivedAt`
   * that isn't a valid time, and a RangeError for a `durationSeconds` that isn't a whole number of 0
   * or more: the import job's bugs, before anything is written. Refuses nothing else. Called by
   * W1-SAFE's import job.
   */
  recordVoicemail(tx: OrgTransaction, input: VoicemailMessageInput): Promise<MessageRecord>;

  /**
   * recordChatMessage (21.1 level 3; QUESTIONS.md Q276): stores what a visitor left in a text chat as a
   * message with `source` `chat`, its conversation, no call and no `from`; `phone` is the number to call
   * back. It isn't urgent, and its callback is `not_requested` with no task: nobody verified the number,
   * so a visitor can't make the agent dial it. It emits `message.created` (with `call_id` null), in this
   * transaction. The staff email is the chat's own, because it also tells staff of a visitor who waits
   * for the team's next answer. When the conversation is erased, the message goes with it.
   *
   * Throws a TypeError for a `phone` that isn't E.164, or for neither a phone nor an email: the chat's
   * bugs, before anything is written. Refuses nothing else. Called by W2-CHAT.
   */
  recordChatMessage(tx: OrgTransaction, input: ChatMessageInput): Promise<MessageRecord>;

  /**
   * The message, or null when it doesn't exist (or is another organization's). Refuses nothing.
   * Called by TaskService to check a task's subject (10.4) and by W2-DIAL for a callback's
   * instructions.
   */
  get(tx: OrgTransaction, id: MessageId): Promise<MessageRecord | null>;
}

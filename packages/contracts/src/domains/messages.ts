// Messages the agent takes for the organization (W1-APPT; 10.3 takeMessage; IN-3), with callback
// requests (OUT-8; QUESTIONS.md Q18). A callback request becomes a call task through the TaskService
// interface (20.5 W1-APPT), in the same transaction as the message. A callback that can't be made
// never costs the caller their message (QUESTIONS.md Q234).

import type { CallContext, CallId, CallTaskId, E164, MessageId, OrgTransaction } from '../common.ts';
import type { MessageCallback, TakeMessageInput, TakeMessageOutput } from '../tools.ts';

/** A message, in process (8 `messages`). */
export interface MessageRecord {
  id: MessageId;
  /**
   * The call it was taken on; null for a voicemail the safety net recorded while Voice couldn't
   * answer (IN-10; 9.1).
   */
  callId: CallId | null;
  /** The number the caller called from; null when withheld. */
  from: E164 | null;
  /** The caller's name, if they gave it. */
  name: string | null;
  /** The number to call back: the one the caller gave, else their own; null when there is neither. */
  callbackNumber: E164 | null;
  /** The message, with every detail the caller wants passed on. */
  body: string;
  urgent: boolean;
  /** What happened to the callback, as the agent was told (QUESTIONS.md Q18). */
  callback: MessageCallback;
  /** The callback task: set exactly when `callback` is `automatic` or `staff_will_call`. */
  callbackTaskId: CallTaskId | null;
  createdAt: Date;
}

/**
 * Messages (W1-APPT; 10.3, IN-3). Every method runs in the organization's transaction and sees only
 * its messages: another organization's message doesn't exist for it (12). The `message.created`
 * event is the implementation's (W1-EVT).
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
   * The message, or null when it doesn't exist (or is another organization's). Refuses nothing.
   * Called by TaskService to check a task's subject (10.4) and by W2-DIAL for a callback's
   * instructions.
   */
  get(tx: OrgTransaction, id: MessageId): Promise<MessageRecord | null>;
}

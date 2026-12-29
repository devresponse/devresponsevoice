// An in-memory MessageService (W1-APPT; 10.3 takeMessage; IN-3; IN-10) for the tests of the tool
// server, the dialer, the safety net and every package that reads messages. A callback request goes to the TaskService it is
// given, as W1-APPT's does (20.5 W1-APPT; OUT-8; QUESTIONS.md Q18). Deterministic: IDs come from a
// counter (`msg_1`, `msg_2`…) and times from the clock it is given, which stands still at
// 2026-01-01T00:00:00Z when none is. Messages are kept per organization (`tx.orgId`), so another
// organization's message doesn't exist for a transaction (12).

import {
  type CallContext,
  type CallId,
  type CallTaskId,
  type E164,
  E164Schema,
  type MessageId,
  type OrgId,
  type OrgTransaction,
} from '../common.ts';
import {
  type ChatMessageInput,
  type MessageRecord,
  type MessageService,
  type MessageSource,
  type VoicemailMessageInput,
  voicemailMessageBody,
} from '../domains/messages.ts';
import type { TaskService } from '../domains/tasks.ts';
import type { MessageCallback, TakeMessageInput, TakeMessageOutput } from '../tools.ts';

/** What FakeMessageService takes. */
export interface FakeMessageServiceOptions {
  /**
   * Makes the callback tasks callers ask for (TaskService.createCallback; OUT-8, QUESTIONS.md Q18):
   * any implementation, such as W2-TASK's FakeTaskService or a test's own stub. Its answer says
   * whether the callback is `automatic` (auto-callback is on and mayCall's standing checks pass for the
   * number) or `staff_will_call` (the task is held for staff), and the fake tells the agent exactly that.
   */
  tasks: TaskService;
  /**
   * Stamps each message (`createdAt`). Default: stopped at 2026-01-01T00:00:00Z, so that runs are
   * deterministic (README "Fakes"); a test that tells messages apart by time gives a clock it can move.
   */
  now?: () => Date;
}

/** The default clock's time: it never moves. */
const FAKE_MESSAGES_EPOCH_MS = Date.UTC(2026, 0, 1);

/**
 * A message in any state, for `FakeMessageService.seedMessage`: one the interface can't make as it
 * stands, such as a callback task already given, or a message another package's test needs as a
 * task's subject (11.1). Absent fields take the defaults named.
 */
export interface FakeMessageSeed {
  /** Default `voicemail` without a call, `call` with one (QUESTIONS.md Q266). A voicemail has no call. */
  source?: MessageSource;
  /** Default null: a safety-net voicemail has no Voice call (IN-10), and a deleted call leaves none. */
  callId?: CallId | null;
  /** Default null (withheld). */
  from?: E164 | null;
  /** Default null. */
  name?: string | null;
  /** Default `from`. */
  callbackNumber?: E164 | null;
  body: string;
  /** Default false. */
  urgent?: boolean;
  /** Default `not_requested`. */
  callback?: MessageCallback;
  /** Set exactly when `callback` is `automatic` or `staff_will_call` (QUESTIONS.md Q18). Default null. */
  callbackTaskId?: CallTaskId | null;
  /** Default: now, by the fake's clock. */
  createdAt?: Date;
}

/** A createCallback failure FakeMessageService caught and reported (`callbackFailures`; QUESTIONS.md Q234). */
export interface FakeCallbackFailure {
  /** The message that was kept, with `callback` `not_arranged`. */
  messageId: MessageId;
  /** What createCallback threw, as thrown. */
  error: unknown;
}

/**
 * MessageService in memory (W1-APPT). takeMessage follows QUESTIONS.md Q18 exactly:
 * - the number to call back is `callback_number`, else the caller's number (`ctx.phone`);
 * - without `wants_callback` the callback is `not_requested`, and no task is made;
 * - with it and no number to call back, `not_possible`, and no task;
 * - with it and a number, `tasks.createCallback` makes the task for that number, and its answer is the
 *   callback: `automatic`, or `staff_will_call` when auto-callback is off or a standing check stops calls
 *   to the number (do-not-call, outbound off…). A number the checks stop still gets a task, held for
 *   staff, so the callback is never `not_possible` for it (MessageCallbackSchema).
 *
 * The message is stored before the task is made, because the task's subject is the message (11.1)
 * and TaskService refuses a message that doesn't exist. Both happen in one transaction (W1-APPT). When
 * createCallback throws, whatever the error, the message stays, its callback is `not_arranged` with no
 * task, and that answer is returned: a caller's message is never lost because its callback couldn't be
 * made (MessageService.takeMessage; QUESTIONS.md Q234). A call context naming another organization than the transaction is a caller's bug and
 * throws a TypeError (QUESTIONS.md Q24).
 *
 * The error is reported, as the interface requires: the fake keeps it for `callbackFailures`.
 *
 * recordVoicemail stores a `voicemail` message as the interface says (QUESTIONS.md Q266), with
 * `createdAt` the voicemail's `receivedAt`, not the clock's time, and the given `voicemailId` as its ID
 * (refusing one it already made a message). The fake has no events or staff emails.
 *
 * Test controls: `messagesOf`, `callbackFailures`, `seedMessage`.
 */
export class FakeMessageService implements MessageService {
  readonly #tasks: TaskService;
  readonly #now: () => Date;
  #nextId = 1;
  readonly #byOrg = new Map<OrgId, Map<MessageId, MessageRecord>>();
  readonly #failures: Array<{ orgId: OrgId } & FakeCallbackFailure> = [];

  constructor(options: FakeMessageServiceOptions) {
    this.#tasks = options.tasks;
    this.#now = options.now ?? (() => new Date(FAKE_MESSAGES_EPOCH_MS));
  }

  async takeMessage(tx: OrgTransaction, ctx: CallContext, input: TakeMessageInput): Promise<TakeMessageOutput> {
    assertContextInTransaction(tx, ctx);
    const callbackNumber = input.callback_number ?? ctx.phone;
    const message: MessageRecord = {
      id: this.#newId(),
      source: 'call',
      callId: ctx.callId,
      conversationId: null,
      from: ctx.phone,
      name: input.name ?? null,
      callbackNumber,
      email: null,
      body: input.body,
      urgent: input.urgent ?? false,
      callback: 'not_requested',
      callbackTaskId: null,
      createdAt: new Date(this.#now().getTime()),
    };
    const messages = this.#messages(tx.orgId);
    messages.set(message.id, message);
    if (input.wants_callback === true) {
      if (callbackNumber === null) {
        message.callback = 'not_possible';
      } else {
        try {
          const made = await this.#tasks.createCallback(tx, {
            messageId: message.id,
            phone: callbackNumber,
            name: message.name,
            goal: callbackGoal(message.body),
          });
          message.callback = made.callback;
          message.callbackTaskId = made.task.id;
        } catch (error) {
          // Whatever failed, the message is kept and the agent is told no callback was set up (Q234).
          // The error is reported, never swallowed, so a test sees a bug in its own wiring.
          message.callback = 'not_arranged';
          this.#failures.push({ orgId: tx.orgId, messageId: message.id, error });
        }
      }
    }
    return { message_id: message.id, callback: message.callback, callback_task_id: message.callbackTaskId };
  }

  async recordVoicemail(tx: OrgTransaction, input: VoicemailMessageInput): Promise<MessageRecord> {
    if (input.from !== null && !E164Schema.safeParse(input.from).success) {
      throw new TypeError(`not an E.164 number: ${input.from}`);
    }
    if (!(input.receivedAt instanceof Date) || Number.isNaN(input.receivedAt.getTime())) {
      throw new TypeError('a voicemail has the time it was received (receivedAt)');
    }
    const body = voicemailMessageBody(input.durationSeconds);
    // A row the import job stored is the message, with its ID, and becomes one once.
    const given = input.voicemailId as MessageId | undefined;
    if (given !== undefined && this.#messages(tx.orgId).has(given)) {
      throw new Error(`voicemail ${given} is already a message`);
    }
    const message: MessageRecord = {
      id: given ?? this.#newId(),
      source: 'voicemail',
      callId: null,
      conversationId: null,
      from: input.from,
      name: null,
      callbackNumber: input.from,
      email: null,
      body,
      urgent: false,
      callback: 'not_requested',
      callbackTaskId: null,
      createdAt: new Date(input.receivedAt.getTime()),
    };
    this.#messages(tx.orgId).set(message.id, message);
    return structuredClone(message);
  }

  async recordChatMessage(tx: OrgTransaction, input: ChatMessageInput): Promise<MessageRecord> {
    if (input.phone !== null && !E164Schema.safeParse(input.phone).success) {
      throw new TypeError('the phone number a chat gives is E.164');
    }
    if (input.phone === null && input.email === null) throw new TypeError('a chat message has a phone or an email');
    const message: MessageRecord = {
      id: this.#newId(),
      source: 'chat',
      callId: null,
      conversationId: input.conversationId,
      from: null,
      name: input.name,
      callbackNumber: input.phone,
      email: input.email,
      body: input.body,
      urgent: false,
      callback: 'not_requested',
      callbackTaskId: null,
      createdAt: new Date(this.#now().getTime()),
    };
    this.#messages(tx.orgId).set(message.id, message);
    return structuredClone(message);
  }

  async get(tx: OrgTransaction, id: MessageId): Promise<MessageRecord | null> {
    const message = this.#byOrg.get(tx.orgId)?.get(id);
    return message === undefined ? null : structuredClone(message);
  }

  /** Test control: the organization's messages, oldest first. Copies. */
  messagesOf(orgId: OrgId): MessageRecord[] {
    return [...(this.#byOrg.get(orgId)?.values() ?? [])].map((message) => structuredClone(message));
  }

  /**
   * Test control: the createCallback failures the fake caught for the organization, oldest first, each
   * with the message it kept. It stands for the report the interface requires of a real service
   * (MessageService.takeMessage). A test that expects every callback to be made checks that it is
   * empty: a stub wired wrongly shows here, where the answer alone would only say `not_arranged`.
   */
  callbackFailures(orgId: OrgId): FakeCallbackFailure[] {
    return this.#failures.flatMap((failure) =>
      failure.orgId === orgId ? [{ messageId: failure.messageId, error: failure.error }] : [],
    );
  }

  /**
   * Test control: stores a message in any state (FakeMessageSeed), with the next ID, and answers it.
   * Throws a TypeError for a number that isn't E.164, an empty body, a callback task that doesn't match
   * `callback` (QUESTIONS.md Q18), or a voicemail with a call (QUESTIONS.md Q266).
   */
  seedMessage(orgId: OrgId, seed: FakeMessageSeed): MessageRecord {
    const callId = seed.callId ?? null;
    const source = seed.source ?? (callId === null ? 'voicemail' : 'call');
    if (source !== 'call' && callId !== null) throw new TypeError(`a ${source} message has no call (Q266, Q276)`);
    const from = seed.from ?? null;
    const callbackNumber = seed.callbackNumber === undefined ? from : seed.callbackNumber;
    for (const number of [from, callbackNumber]) {
      if (number !== null && !E164Schema.safeParse(number).success) {
        throw new TypeError(`not an E.164 number: ${number}`);
      }
    }
    if (seed.body.trim().length === 0) throw new TypeError('a message has a body (8 `messages`)');
    const callback = seed.callback ?? 'not_requested';
    const callbackTaskId = seed.callbackTaskId ?? null;
    if ((callbackTaskId !== null) !== (callback === 'automatic' || callback === 'staff_will_call')) {
      throw new TypeError('a callback task exists exactly when the callback is automatic or staff_will_call (Q18)');
    }
    const message: MessageRecord = {
      id: this.#newId(),
      source,
      callId,
      conversationId: null,
      from,
      name: seed.name ?? null,
      callbackNumber,
      email: null,
      body: seed.body,
      urgent: seed.urgent ?? false,
      callback,
      callbackTaskId,
      createdAt: new Date((seed.createdAt ?? this.#now()).getTime()),
    };
    this.#messages(orgId).set(message.id, message);
    return structuredClone(message);
  }

  #newId(): MessageId {
    const id = `msg_${this.#nextId}`;
    this.#nextId += 1;
    return id;
  }

  #messages(orgId: OrgId): Map<MessageId, MessageRecord> {
    let messages = this.#byOrg.get(orgId);
    if (messages === undefined) {
      messages = new Map();
      this.#byOrg.set(orgId, messages);
    }
    return messages;
  }
}

/**
 * The callback task's goal, for the agent's instructions on the callback call (10.4 `goal`). The
 * design gives no wording; the fake quotes the message, which the caller left for this purpose.
 */
function callbackGoal(body: string): string {
  return `Call back the person who left this message: ${body}`;
}

/** The call context and the transaction name one organization (QUESTIONS.md Q24). */
function assertContextInTransaction(tx: OrgTransaction, ctx: CallContext): void {
  if (ctx.orgId !== tx.orgId) {
    throw new TypeError(`the call context is for ${ctx.orgId} but the transaction runs as ${tx.orgId} (Q24)`);
  }
}

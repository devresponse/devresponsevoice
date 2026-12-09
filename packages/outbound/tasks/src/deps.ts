// What the TaskService reads from other packages, resolved when a method runs (AGENTS.md "Services").
// The message service calls this one from takeMessage, and this one reads messages, so neither is
// built by the other: apps/server wires both into one `Services`, and each reaches the other through
// `domain(services, key)` at call time. Tests pass the contracts' fakes, or stand-ins over the test
// database, directly.

import { domain, type Services } from '@devresponse/voice-api-kit';
import type {
  AppointmentId,
  ConsentService,
  ContactId,
  ContactService,
  EventSink,
  MessageId,
  MessageRecord,
  OrgTransaction,
} from '@devresponse/voice-contracts';

/** What the service reads of a message: whether it exists, and its callback request (11.1). */
export type TaskMessage = Pick<MessageRecord, 'callbackNumber' | 'callback'>;

export interface TaskDeps {
  /** The clock (`Services.now`): every time the service stores or compares. */
  now(): Date;
  /** W1-API: the task's contact, and the contact a callback makes for a number it doesn't know. */
  contacts(): Pick<ContactService, 'get' | 'findOrCreate'>;
  /** W1-APPT: a message subject (MessageService.get). */
  messages(): { get(tx: OrgTransaction, id: MessageId): Promise<TaskMessage | null> };
  /** W1-APPT: an appointment subject and its contact (AppointmentService.get). */
  appointments(): { get(tx: OrgTransaction, id: AppointmentId): Promise<{ contactId: ContactId } | null> };
  /** W2-CONS: setTaskOutcome's `opted_out`, recorded as "stop calling me". */
  consent(): Pick<ConsentService, 'recordFromCall' | 'history'>;
  /** W1-EVT: the `call_task.*` events, in the change's own transaction. */
  events(): EventSink<OrgTransaction>;
}

/** The dependencies as the server wires them: every one read from `services` when it is used. */
export function depsFromServices(services: Services): TaskDeps {
  return {
    now: () => services.now(),
    contacts: () => domain(services, 'contacts'),
    messages: () => domain(services, 'messages'),
    appointments: () => domain(services, 'appointments'),
    consent: () => domain(services, 'consent'),
    events: () => domain(services, 'events'),
  };
}

// What this package's services read from other packages, resolved when a method runs (AGENTS.md
// "Services"). apps/server builds one `Services` per process and wires this package's services into
// it, and they reach the others through `domain(services, key)` at call time, so the order the
// server wires them in doesn't matter: verification reads appointments (to know whose an appointment
// is), and appointments read verification's state. Tests pass the contracts' fakes directly.

import { domain, type Services } from '@devresponse/voice-api-kit';
import type {
  AppointmentService,
  ConsentService,
  ContactService,
  EventSink,
  OrgTransaction,
  SmsService,
  TaskService,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { JobSender } from '@devresponse/voice-jobs';
import { postgresCodeCap, type VerificationCodeCap } from './code-cap.ts';

export interface MessageDeps {
  /** The clock (`Services.now`). */
  now(): Date;
  logger(): Logger;
  /** W1-API: contacts. */
  contacts(): Pick<ContactService, 'get' | 'findByNumber'>;
  /** The appointments module (contracts AppointmentService): whose an appointment is (`get`). */
  appointments(): Pick<AppointmentService, 'get'>;
  /** W2-TASK: an outbound call's task, for its subject, and the callbacks messages ask for. */
  tasks(): Pick<TaskService, 'get' | 'createCallback'>;
  /** W1-EVT: the organization's public events (`message.created`), sent inside inModule(tx, 'calls'). */
  events(): EventSink<OrgTransaction>;
  /** W2-CONSENT: whether a person opted out, before a code is texted. */
  consent(): Pick<ConsentService, 'optedOut'>;
  /**
   * W2-SMS (contracts SmsService): whether a text can go from the number on the call, and the code
   * text itself, through the carrier and account that hold that number, with its segments counted.
   */
  sms(): Pick<SmsService, 'canSend' | 'send'>;
  /** Where each texted code counts toward the per-contact cap, committed before the send (code-cap.ts). */
  codeCap(): VerificationCodeCap;
  /** The jobs (`Services.jobs`): the voicemail email is queued in recordVoicemail's transaction. */
  jobs(): { send: JobSender };
}

/** The dependencies as the server wires them: every one read from `services` when it is used. */
export function depsFromServices(services: Services): MessageDeps {
  return {
    now: () => services.now(),
    logger: () => services.logger,
    contacts: () => domain(services, 'contacts'),
    appointments: () => domain(services, 'appointments'),
    tasks: () => domain(services, 'tasks'),
    events: () => domain(services, 'events'),
    consent: () => domain(services, 'consent'),
    sms: () => domain(services, 'sms'),
    codeCap: () => postgresCodeCap(services.db),
    jobs: () => services.jobs,
  };
}

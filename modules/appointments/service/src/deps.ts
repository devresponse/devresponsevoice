// What this package's services read from other packages, resolved when a method runs (AGENTS.md
// "Services"). apps/server builds one `Services` per process and wires this package's services into
// it, and they reach the others through `domain(services, key)` at call time, so the order the
// server wires them in doesn't matter: appointments read verification's state (calls module,
// @devresponse/voice-calls-messages), and verification reads appointments. Tests pass the contracts'
// fakes directly.

import { domain, type Services } from '@devresponse/voice-api-kit';
import type {
  CallerVerification,
  ContactService,
  EventSink,
  KnowledgeService,
  OrgTransaction,
  TaskService,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { JobSender } from '@devresponse/voice-jobs';

export interface AppointmentDeps {
  /** The clock (`Services.now`). */
  now(): Date;
  logger(): Logger;
  /**
   * The knowledge module: the closures (`openingHours`), which stay in knowledge.facts (contracts
   * interface, brief rule 3 (a)). Services are this module's own (`appointments.services`).
   */
  knowledge(): Pick<KnowledgeService, 'openingHours'>;
  /** W1-API: contacts. */
  contacts(): Pick<ContactService, 'get' | 'findByNumber' | 'findOrCreate'>;
  /** What a call has verified (CallerVerification, in @devresponse/voice-calls-messages). */
  verification(): Pick<CallerVerification, 'state'>;
  /** W2-TASK: an outbound call's task, for its subject. */
  tasks(): Pick<TaskService, 'get'>;
  /** W1-EVT: the organization's public events (webhooks); sent inside inModule(tx, 'appointments'). */
  events(): EventSink<OrgTransaction>;
  /** The jobs (`Services.jobs`): the staff email is queued in the change's own transaction. */
  jobs(): { send: JobSender };
}

/** The dependencies as the server wires them: every one read from `services` when it is used. */
export function depsFromServices(services: Services): AppointmentDeps {
  return {
    now: () => services.now(),
    logger: () => services.logger,
    knowledge: () => domain(services, 'knowledge'),
    contacts: () => domain(services, 'contacts'),
    verification: () => domain(services, 'verification'),
    tasks: () => domain(services, 'tasks'),
    events: () => domain(services, 'events'),
    jobs: () => services.jobs,
  };
}

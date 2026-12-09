// What this package's services read from other packages, resolved when a method runs (AGENTS.md
// "Services"). apps/server builds one `Services` per process and wires this package's services into
// it, and they reach the others through `domain(services, key)` at call time, so the order the
// server wires them in doesn't matter: appointments read verification's state, and verification
// reads appointments. Tests pass the contracts' fakes directly.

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

export interface AppointmentDeps {
  /** The clock (`Services.now`). */
  now(): Date;
  logger(): Logger;
  /** W1-KNOW: services (`findService`) and closures (`openingHours`). */
  knowledge(): Pick<KnowledgeService, 'findService' | 'openingHours'>;
  /** W1-API: contacts. */
  contacts(): Pick<ContactService, 'get' | 'findByNumber' | 'findOrCreate'>;
  /** What a call has verified (this package's CallerVerification, once wired). */
  verification(): Pick<CallerVerification, 'state'>;
  /** W2-TASK: an outbound call's task, for its subject, and the callbacks messages ask for. */
  tasks(): Pick<TaskService, 'get' | 'createCallback'>;
  /** W1-EVT: the organization's events. */
  events(): EventSink<OrgTransaction>;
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
  };
}

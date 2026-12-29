// What the ConsentService reads from other packages, resolved when a method runs (AGENTS.md
// "Services"). The verification service asks this one before it texts a code, and this one asks it
// before a grant on an outbound call, so neither constructs the other: the server builds each once and
// both reach the other through `domain(services, key)` at call time. Tests pass the contracts' fakes.

import { domain, type Services } from '@devresponse/voice-api-kit';
import type { CallerVerification, ContactService, EventSink, OrgTransaction } from '@devresponse/voice-contracts';

export interface ConsentDeps {
  /** The clock (`Services.now`): every time this package stores comes from it, never the database's. */
  now(): Date;
  /** W1-APPT: whether the callee confirmed who they are on the call (OUT-6, 11.3). */
  verification(): Pick<CallerVerification, 'state'>;
  /** W1-API: the organization's contact for a number, the `contact_id` of `consent.changed`. */
  contacts(): Pick<ContactService, 'findByNumber'>;
  /** W1-EVT: the organization's events. */
  events(): EventSink<OrgTransaction>;
}

/** The dependencies as the server wires them: every one read from `services` when it is used. */
export function depsFromServices(services: Services): ConsentDeps {
  return {
    now: () => services.now(),
    verification: () => domain(services, 'verification'),
    contacts: () => domain(services, 'contacts'),
    events: () => domain(services, 'events'),
  };
}

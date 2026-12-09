// What this package needs from the composition root (apps/server), handed over once at start:
// `configureEvents({ db, keyWrapper, hub })`. Routes and jobs are discovered as modules (AGENTS.md
// rule 4), so they read it here; until it is set, the routes answer 503 and the jobs fail their
// attempt (and are retried), and the edge still starts and answers /healthz.

import { DomainError, type KeyWrapper } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { VoiceDatabase } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import type { EventHub } from './hub.ts';
import type { HostLookup } from './url-guard.ts';

export interface EventsRuntime {
  db: Kysely<VoiceDatabase>;
  /** W1-CRED's KeyWrapper: it keeps every endpoint's signing secret encrypted (QUESTIONS.md Q3). */
  keyWrapper: KeyWrapper;
  /** The edge's hub; the runner has none. The streams answer 503 without one. */
  hub?: EventHub;
  logger?: Logger;
  /** Tests: the host lookup of the URL check, the fetch of deliveries, the clock. */
  lookup?: HostLookup;
  fetch?: typeof fetch;
  now?: () => Date;
}

let current: EventsRuntime | null = null;

/** Hands this package its dependencies. Call once per process, before serving or working jobs. */
export function configureEvents(runtime: EventsRuntime | null): void {
  current = runtime;
}

/** The configured dependencies; a 503 problem until `configureEvents` ran. */
export function eventsRuntime(): EventsRuntime {
  if (current === null) {
    throw new DomainError('unavailable', 'Events and webhooks are not ready on this server yet. Try again shortly.');
  }
  return current;
}

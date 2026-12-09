// What the safety net's jobs reach outside the package (AGENTS.md "Services"): the database, the
// adapter lookup, the credentials, the messages service, the clock and the logger come from the
// server's Services; `fetch` and `sleep` are the package's own, so tests pass their fakes.

import { domain, type Services } from '@devresponse/voice-api-kit';
import type { AdapterLookup, CredentialResolver, MessageService } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { VoiceDatabase } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import type { Fetch } from './twilio.ts';

export interface SafetyNetDeps {
  db: Kysely<VoiceDatabase>;
  adapters: AdapterLookup;
  /** W1-CRED: each Twilio account's keys, by credential ID (`byId`). */
  credentials: CredentialResolver;
  /** W1-APPT: a voicemail becomes a message (`recordVoicemail`). Read only by the import. */
  messages: () => MessageService;
  now: () => Date;
  logger: Logger;
  fetch: Fetch;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Fires when the job's attempt times out or the runner stops. */
  signal?: AbortSignal;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** The deps of a job's run, from the server's Services. */
export function depsFrom(services: Services, signal?: AbortSignal): SafetyNetDeps {
  return {
    db: services.db,
    adapters: services.adapters,
    credentials: domain(services, 'credentials'),
    messages: () => domain(services, 'messages'),
    now: services.now,
    logger: services.logger,
    fetch: (request) => fetch(request),
    sleep,
    ...(signal === undefined ? {} : { signal }),
  };
}

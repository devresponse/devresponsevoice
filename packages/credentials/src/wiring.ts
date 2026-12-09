// How the composition root hands this package what it needs (AGENTS.md rule 4: routes and jobs are
// discovered as module exports, so they can't take arguments). apps/server builds the service once
// at boot and calls `configureCredentials`; a route or job that runs before it fails loudly rather
// than guess (QUESTIONS.md Q7).

import type { AdapterLookup, PeopleDirectory } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { VoiceDatabase } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import type { OrgCredentials } from './service.ts';

export interface CredentialsRuntime {
  service: OrgCredentials;
  /** The Voice database, for the owners' email job. */
  db: Kysely<VoiceDatabase> | Kysely<unknown>;
  /** W1-API's people lookup: whom the owners' emails go to (contracts Q243). */
  people: PeopleDirectory;
  /** The adapter lookup: the `email` dependency's active adapter. */
  lookup: AdapterLookup;
  logger: Logger;
  now?: () => Date;
}

let runtime: CredentialsRuntime | null = null;

/** Called once at boot by apps/server (and by tests). A later call replaces the runtime. */
export function configureCredentials(value: CredentialsRuntime | null): void {
  runtime = value;
}

/** The runtime; throws when apps/server hasn't configured it. */
export function credentialsRuntime(): CredentialsRuntime {
  if (runtime === null) {
    throw new Error('The credentials package is not configured: apps/server calls configureCredentials at boot');
  }
  return runtime;
}

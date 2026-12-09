// The factories the composition root wires into `Services` (AGENTS.md "Services"; packages/api-kit
// README, "Reaching the database and other services"): `keys`, the KeyWrapper other packages' stored
// secrets use too, and `credentials`, the CredentialResolver. Routes and jobs read the service back
// with `orgCredentials(services)` (context.ts).

import type { AdapterLookup, BreakerState, EventSink, KeyWrapper, OrgTransaction } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { VoiceDatabase } from '@devresponse/voice-db';
import type { JobSender } from '@devresponse/voice-jobs';
import type { Kysely } from 'kysely';
import type { CredentialAlert } from './alerts.ts';
import { defaultCredentialsFromEnv } from './defaults.ts';
import type { CredentialsEnvValues } from './env.ts';
import { queueOwnerNoticeWith } from './jobs.ts';
import { localKeyWrapperFromEnv } from './local-wrapper.ts';
import { OrgCredentials } from './service.ts';

/**
 * The `keys` service: the AWS KMS adapter when `CREDENTIALS_KEY_WRAPPER` is `kms` (the default), else
 * the local wrapper, which refuses to start in production. `kms` is the KMS adapter's factory
 * (`kmsKeyWrapperFromEnv` from `@devresponse/voice-adapter-kms-aws`), passed in so a domain package
 * never imports an adapter.
 */
export function createKeyWrapper(values: CredentialsEnvValues, kms: () => KeyWrapper): KeyWrapper {
  return values.CREDENTIALS_KEY_WRAPPER === 'kms' ? kms() : localKeyWrapperFromEnv(values);
}

export interface CreateOrgCredentialsOptions {
  /** The Voice database (`Services.db`). */
  db: Kysely<VoiceDatabase>;
  /** The `keys` service (createKeyWrapper). */
  keys: KeyWrapper;
  /** This package's settings (`credentialsEnv.read()`): the operator's default keys. */
  values: CredentialsEnvValues;
  /** W1-FAIL's breakers on organizations' own accounts (7.3). */
  breakers: BreakerState;
  /** The adapter lookup (`Services.adapters`): the vendors that check a key. */
  adapters: AdapterLookup;
  /** W1-EVT's `events` service: `credential.invalid` (7.5). */
  events: EventSink<OrgTransaction>;
  /** The jobs' sender (`Services.jobs.send`): the owners' emails and the re-check after a failure. */
  send: JobSender;
  logger: Logger;
  /** The clock (`Services.now`). Default: the system's. */
  now?: () => Date;
  /** Called on each alert besides its log line and email, for tests. */
  onAlert?: (alert: CredentialAlert) => void;
}

/**
 * The `credentials` service. Build one per process, since it holds the caches, and have
 * `watchCredentialChanges` (or `listenForChanges`) clear them.
 */
export function createOrgCredentials(options: CreateOrgCredentialsOptions): OrgCredentials {
  return new OrgCredentials({
    db: options.db,
    wrapper: options.keys,
    defaults: defaultCredentialsFromEnv(options.values),
    breakers: options.breakers,
    lookup: options.adapters,
    events: options.events,
    queueOwnerNotice: queueOwnerNoticeWith(options.send),
    logger: options.logger,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.onAlert === undefined ? {} : { onAlert: options.onAlert }),
  });
}

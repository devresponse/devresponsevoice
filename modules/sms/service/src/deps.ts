// What the sms module reads from other packages, resolved when a method runs (AGENTS.md "Services"),
// so the order the server wires services in doesn't matter. Tests pass the contracts' fakes directly.

import { env as apiKitEnv, domain, type Services } from '@devresponse/voice-api-kit';
import type {
  AdapterLookup,
  BillingLimits,
  ConsentService,
  CredentialResolver,
  OrgTransaction,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { VoiceDatabase } from '@devresponse/voice-db';
import type { JobSender } from '@devresponse/voice-jobs';
import type { Kysely } from 'kysely';

export interface SmsDeps {
  db: Kysely<VoiceDatabase>;
  now(): Date;
  logger(): Logger;
  /** The adapter lookup: the carrier that holds the sending number, bound to its account. */
  adapters(): Pick<AdapterLookup, 'adapter'>;
  /** W1-CRED: the credential of the account that holds the number (`byId`, never `credentialFor`). */
  credentials(): Pick<CredentialResolver, 'byId'>;
  /** The billing module: whether the credits left pay for a text, and what each one costs (credits.ts). */
  limits(): Pick<BillingLimits, 'checkUse' | 'holdUse' | 'countUse' | 'releaseUse'>;
  /** W2-CONS: an opt-out word withdraws consent to texts. Null while consent isn't wired. */
  consent(): Pick<ConsentService, 'record'> | null;
  /** The jobs: `sms.send`, sent in the transaction that queued the text. */
  jobs(): { send: JobSender };
  /**
   * The platform's public origin (`VOICE_PUBLIC_ORIGIN`), for each text's status webhook (contracts
   * Q265). Undefined: texts go out with no status URL, and a warning is logged once.
   */
  publicOrigin(): string | undefined;
}

/** The dependencies as the server wires them: every one read from `services` when it is used. */
export function depsFromServices(services: Services, options: { publicOrigin?: string } = {}): SmsDeps {
  return {
    db: services.db,
    now: () => services.now(),
    logger: () => services.logger,
    adapters: () => services.adapters,
    credentials: () => domain(services, 'credentials'),
    limits: () => domain(services, 'limits'),
    consent: () => services.domains.consent ?? null,
    jobs: () => services.jobs,
    publicOrigin: () => options.publicOrigin ?? apiKitEnv.read().VOICE_PUBLIC_ORIGIN,
  };
}

export type { OrgTransaction };

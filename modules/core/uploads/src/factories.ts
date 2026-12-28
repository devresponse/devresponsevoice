// The factory the composition root wires into `Services` as `uploads` (AGENTS.md "Services";
// packages/api-kit README, "Reaching the database and other services"). Other packages read it as
// `domain(services, 'uploads')`, the contracts' UploadService; this package's routes and job read it
// back with `uploadsOf(services)` (context.ts).

import type { AdapterLookup } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { VoiceDatabase } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { Uploads } from './service.ts';

export interface CreateUploadServiceOptions {
  /** The Voice database (`Services.db`). */
  db: Kysely<VoiceDatabase>;
  /** The adapter lookup (`Services.adapters`): the object stores (`storage`). */
  adapters: AdapterLookup;
  /** The server's logger (`Services.logger`). */
  logger: Logger;
  /** The clock (`Services.now`). Default: the system's. */
  now?: () => Date;
}

/** The `uploads` service. It holds no state of its own, so one per process is enough. */
export function createUploadService(options: CreateUploadServiceOptions): Uploads {
  return new Uploads({
    db: options.db,
    adapters: options.adapters,
    logger: options.logger,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

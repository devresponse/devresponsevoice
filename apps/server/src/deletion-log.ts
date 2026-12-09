// The deletion log (7.7 "Restores"; contracts QUESTIONS.md Q245, Q254): the integrator's DeletionLog,
// over the log's own bucket, `voice-deletion-log-{environment}` (infra QUESTIONS.md Q1), never the
// files bucket `adapterFor('storage')` gives. The server builds one per process on the store made
// from the storage adapter's deletion log settings (`r2DeletionLogSettingsFromEnv`) and wires it as
// the `deletionLog` service, which W1-KNOW and W1-API write through. Infra's replay reads the bucket
// after a restore (infra/src/deletion-log.ts).

import {
  type BlobStore,
  type DeletionLog,
  type DeletionLogAppended,
  type DeletionRecord,
  DomainError,
  deletionLogEntry,
  deletionLogKey,
} from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';

export interface DeletionLogOptions {
  /** The deletion log's bucket, through a token allowed on that bucket only. */
  store: BlobStore;
  /** The service's clock. */
  now: () => Date;
  /** Where a write the bucket refused is reported, with the deletion's ID and the failure. */
  logger?: Logger;
}

const utf8 = new TextEncoder();

/**
 * Each entry is logged at the clock's time, or a millisecond after the entry before it when the
 * clock hasn't moved past that, so this process never writes a key twice and the bucket's lock, which
 * refuses an overwrite, never has to (contracts Q254). The time moves on before the write, so after a
 * write that failed once the bucket had taken it, the next entry still gets a key of its own.
 */
export function createDeletionLog(options: DeletionLogOptions): DeletionLog {
  let lastLoggedMs = Number.NEGATIVE_INFINITY;
  return {
    async append(record: DeletionRecord): Promise<DeletionLogAppended> {
      const loggedAt = new Date(Math.max(options.now().getTime(), lastLoggedMs + 1));
      // Both throw for a record the contracts refuse, before anything is written.
      const key = deletionLogKey(record, loggedAt);
      const body = utf8.encode(deletionLogEntry(record, loggedAt));
      lastLoggedMs = loggedAt.getTime();
      try {
        await options.store.put(key, streamOf(body), { contentType: 'application/json' });
      } catch (error) {
        options.logger?.warn('deletion log write failed', {
          deletion_id: record.id,
          status: record.status,
          error,
        });
        throw new DomainError(
          'unavailable',
          "The deletion couldn't be recorded right now. Try again in a few minutes.",
          {
            cause: error,
          },
        );
      }
      return { key, loggedAt };
    },
  };
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

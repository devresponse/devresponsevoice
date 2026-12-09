// FakeDeletionLog: the deletion log (7.7 "Restores"; QUESTIONS.md Q254) in memory, with the real
// one's keys, bodies and order. Other packages' tests read what was logged with `entries` and make the
// bucket refuse with `setUnavailable`; its own run drives it with the suite's driver methods, which
// are its controls.

import {
  type DeletionLogEntry,
  DeletionLogEntrySchema,
  type DeletionRecord,
  deletionLogEntry,
  deletionLogKey,
} from '../documents.ts';
import type { DeletionLog, DeletionLogAppended } from '../domains/deletion-log.ts';
import { DomainError } from '../domains/errors.ts';
import type { DeletionLogDriver, DeletionLogObject } from '../suites/deletion-log.ts';

/** Where the fake's default clock stands still: 2026-01-01T00:00:00Z. */
const FAKE_DELETION_LOG_EPOCH_MS = Date.UTC(2026, 0, 1);

export interface FakeDeletionLogOptions {
  /** The clock entries are logged by. Default: stopped at 2026-01-01T00:00:00Z. */
  now?: () => Date;
}

/**
 * Each entry is logged at the clock's time, or a millisecond after the one before when the clock
 * hasn't moved past it, so no key is written twice. A record the contracts refuse throws before
 * anything is written; while `setUnavailable(true)`, `append` throws DomainError('unavailable') and
 * writes nothing.
 *
 * Test controls: `entries`, `objects`, `setUnavailable`.
 */
export class FakeDeletionLog implements DeletionLog, Omit<DeletionLogDriver, 'setClock'> {
  readonly #now: () => Date;
  readonly #objects = new Map<string, string>();
  #lastLoggedMs = Number.NEGATIVE_INFINITY;
  #unavailable = false;

  constructor(options: FakeDeletionLogOptions = {}) {
    this.#now = options.now ?? (() => new Date(FAKE_DELETION_LOG_EPOCH_MS));
  }

  async append(record: DeletionRecord): Promise<DeletionLogAppended> {
    const loggedAt = new Date(Math.max(this.#now().getTime(), this.#lastLoggedMs + 1));
    const key = deletionLogKey(record, loggedAt);
    const body = deletionLogEntry(record, loggedAt);
    this.#lastLoggedMs = loggedAt.getTime();
    if (this.#unavailable) {
      throw new DomainError('unavailable', "The deletion couldn't be recorded right now. Try again in a few minutes.", {
        cause: new Error('the fake deletion log is unavailable (setUnavailable)'),
      });
    }
    if (this.#objects.has(key)) throw new Error(`the deletion log already holds ${key}, and never overwrites an entry`);
    this.#objects.set(key, body);
    return { key, loggedAt };
  }

  // Test controls ---------------------------------------------------------------------------------

  /** Test control: every entry logged so far, oldest first, as infra's replay reads them. */
  entries(): DeletionLogEntry[] {
    return this.objects().map(({ body }) => DeletionLogEntrySchema.parse(JSON.parse(body)));
  }

  /** Test control: every object in the fake's bucket, in key order, which is the order they were logged (DeletionLogDriver). */
  objects(): DeletionLogObject[] {
    return [...this.#objects.keys()].sort().map((key) => ({ key, body: this.#objects.get(key) as string }));
  }

  /** Test control: while true, `append` throws DomainError('unavailable') and writes nothing (DeletionLogDriver). */
  setUnavailable(unavailable: boolean): void {
    this.#unavailable = unavailable;
  }
}

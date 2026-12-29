// The heartbeat of one server copy (briefs QUESTIONS.md Q11): its row in `ops.instances`, written when
// it starts and refreshed every HEARTBEAT_INTERVAL_MS, so `GET /v1/ops/health` lists the copies seen
// within HEARTBEAT_SEEN_WITHIN_MS. A beat that fails is logged and the next one tries again: the
// heartbeat never stops the copy. Rows not seen for a day are deleted by the next beat of any copy.
// `ops.instances` is the ops module's platform table, written and read here in a nested
// `inModule(tx, 'ops', …)` (`opsInstances`; README.md "Other modules' tables").

import type { Logger } from '@devresponse/voice-core';
import { type AllTables, inModule, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely, Transaction } from 'kysely';

/** Runs `work` on `ops.instances` as the ops module's platform role, in its own platform transaction. */
function opsInstances<T>(db: Kysely<VoiceDatabase>, work: (trx: Transaction<AllTables>) => Promise<T>): Promise<T> {
  return withPlatform(db, (tx) => inModule(tx, 'ops', work));
}

export const HEARTBEAT_INTERVAL_MS = 30_000;
/** A copy is listed while its last beat is this recent: three beats, so one missed beat doesn't drop it. */
export const HEARTBEAT_SEEN_WITHIN_MS = 3 * HEARTBEAT_INTERVAL_MS;
/** Rows of copies gone this long are deleted. */
export const HEARTBEAT_FORGET_AFTER_MS = 86_400_000;

export interface CopyInfo {
  role: 'edge' | 'runner' | 'parser' | 'chat';
  runtime: 'bun' | 'node';
  /** The build's version, such as the image tag or commit. */
  version: string;
}

export interface Heartbeat {
  /** This copy's ID in `ops.instances`. */
  readonly id: string;
  /** Writes the row now and every HEARTBEAT_INTERVAL_MS after. */
  start(): Promise<void>;
  /** One beat: refreshes the row, and forgets copies gone a day. */
  beat(): Promise<void>;
  /** Stops beating and deletes this copy's row, so a stopped copy leaves the list at once. */
  stop(): Promise<void>;
}

export function createHeartbeat(options: {
  db: Kysely<VoiceDatabase>;
  copy: CopyInfo;
  now: () => Date;
  logger: Logger;
  /** Default: a random ID. */
  id?: string;
  intervalMs?: number;
}): Heartbeat {
  const id = options.id ?? `copy_${crypto.randomUUID()}`;
  const intervalMs = options.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  let startedAt: Date | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function beat(): Promise<void> {
    const now = options.now();
    startedAt ??= now;
    const started = startedAt;
    try {
      await opsInstances(options.db, async (db) => {
        await db
          .insertInto('ops.instances')
          .values({ id, ...options.copy, started_at: started, last_seen_at: now })
          .onConflict((oc) => oc.column('id').doUpdateSet({ last_seen_at: now }))
          .execute();
        await db
          .deleteFrom('ops.instances')
          .where('last_seen_at', '<', new Date(now.getTime() - HEARTBEAT_FORGET_AFTER_MS))
          .execute();
      });
    } catch (error) {
      options.logger.warn('heartbeat could not be written', { error: error instanceof Error ? error.name : 'unknown' });
    }
  }

  return {
    id,
    async start() {
      await beat();
      timer ??= setInterval(() => void beat(), intervalMs);
      // A heartbeat alone never keeps the process alive.
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref();
    },
    beat,
    async stop() {
      if (timer !== null) clearInterval(timer);
      timer = null;
      try {
        await opsInstances(options.db, (db) => db.deleteFrom('ops.instances').where('id', '=', id).execute());
      } catch (error) {
        options.logger.warn('heartbeat row could not be deleted', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    },
  };
}

/** The copies seen within HEARTBEAT_SEEN_WITHIN_MS of `now`, oldest start first. */
export async function seenCopies(db: Kysely<VoiceDatabase>, now: Date) {
  const rows = await opsInstances(db, (trx) =>
    trx
      .selectFrom('ops.instances')
      .select(['id', 'role', 'runtime', 'version', 'started_at', 'last_seen_at'])
      .where('last_seen_at', '>=', new Date(now.getTime() - HEARTBEAT_SEEN_WITHIN_MS))
      .orderBy('started_at')
      .orderBy('id')
      .execute(),
  );
  return rows as Array<Omit<(typeof rows)[number], 'role' | 'runtime'> & Pick<CopyInfo, 'role' | 'runtime'>>;
}

// A scan (design 22.2): where a printed code leads now, and one more in its count for the day. It keeps
// nothing about who scanned: no address, device or cookie.
//
// Anybody may scan, as often as they like, and the edge's one connection pool also serves the carriers'
// webhooks. So scans get a few of its connections and no more, each for a short time: `ScanLookups` reads
// where a code leads, and `ScanCounter` adds scans up in memory and writes them after the visitor has gone.

import type { OrgId } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { destination } from './codes.ts';
import { type QrTrx, scoped } from './scope.ts';

/** What scans may take of one process. */
export const SCAN_BUDGET = {
  /** Lookups at once, each on a connection of its own; the counter takes one more. */
  lookups: 3,
  /** Codes waiting for a lookup. More than these get the page that says to try again. */
  waiting: 500,
  /** How long a visitor waits for the lookup. */
  answerMs: 3_000,
  /** How long Postgres works on one statement, waiting for locks included. */
  statementMs: 2_000,
  /** How long scans are added up before they are written. */
  flushMs: 1_000,
  /** Codes whose scans wait to be written, per quarter of an hour. Scans of more aren't counted. */
  pending: 10_000,
  /** Times a count is tried. */
  attempts: 3,
} as const;

export interface Scanned {
  orgId: OrgId;
  codeId: string;
  opens: string;
}

const limitStatements = (trx: QrTrx) =>
  sql`SELECT set_config('statement_timeout', ${String(SCAN_BUDGET.statementMs)}, true)`.execute(trx);

/**
 * The code with this slug, looked up as the platform to find its organization. Null when it leads nowhere:
 * there is none, it is off, blocked or deleted, its organization is suspended or deleted, or it has no
 * public business page. Whoever scans isn't told which.
 */
export async function findScanned(db: Kysely<VoiceDatabase>, slug: string): Promise<Scanned | null> {
  const row = await withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      await limitStatements(trx);
      return trx
        .selectFrom('qr.codes as c')
        .innerJoin('core.orgs as o', 'o.id', 'c.org_id')
        .leftJoin('qr.org_settings as s', 's.org_id', 'c.org_id')
        .select(['c.id', 'c.org_id', 'c.target', 'c.target_url', 's.profile_url'])
        .where('c.slug', '=', slug)
        .where('c.enabled', '=', true)
        .where('c.blocked_at', 'is', null)
        .where('c.deleted_at', 'is', null)
        .where('o.kit_status', '=', 'active')
        .where('o.operator_suspended_at', 'is', null)
        .executeTakeFirst();
    }),
  );
  const opens = row === undefined ? null : destination(row);
  return row === undefined || opens === null ? null : { orgId: row.org_id as OrgId, codeId: row.id, opens };
}

/** Lookups, a few at a time. Scans of one code that come while it is looked up share that lookup. */
export class ScanLookups {
  readonly #running = new Map<string, Promise<Scanned | null>>();
  readonly #queue: (() => void)[] = [];
  #free: number = SCAN_BUDGET.lookups;

  /** Where the code leads. Rejects when Postgres fails, or doesn't answer in time. */
  async find(db: Kysely<VoiceDatabase>, slug: string): Promise<Scanned | null> {
    let lookup = this.#running.get(slug);
    if (lookup === undefined) {
      if (this.#free === 0 && this.#queue.length >= SCAN_BUDGET.waiting) throw new Error('too many scans at once');
      lookup = this.#inTurn(() => findScanned(db, slug)).finally(() => this.#running.delete(slug));
      this.#running.set(slug, lookup);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the lookup took too long')), SCAN_BUDGET.answerMs);
    });
    try {
      return await Promise.race([lookup, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #inTurn<T>(work: () => Promise<T>): Promise<T> {
    if (this.#free > 0) this.#free -= 1;
    else await new Promise<void>((resolve) => this.#queue.push(resolve));
    try {
      return await work();
    } finally {
      const next = this.#queue.shift();
      if (next === undefined) this.#free += 1;
      else next();
    }
  }
}

interface Pending {
  orgId: OrgId;
  codeId: string;
  scans: number;
  lastAt: Date;
  attempts: number;
}

/** Every time zone's midnight is on a quarter of an hour, so the scans of one quarter are of one day. */
const QUARTER_MS = 15 * 60_000;

/** Adds scans up and writes them a moment later, one code after the other. A crash loses that moment's. */
export class ScanCounter {
  readonly #db: Kysely<VoiceDatabase>;
  readonly #logger: Logger;
  #pending = new Map<string, Pending>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #writing: Promise<void> = Promise.resolve();

  constructor(db: Kysely<VoiceDatabase>, logger: Logger) {
    this.#db = db;
    this.#logger = logger;
  }

  add(scanned: Scanned, now: Date): void {
    this.#put({ orgId: scanned.orgId, codeId: scanned.codeId, scans: 1, lastAt: now, attempts: 0 });
  }

  /** Writes what is waiting. Never rejects. */
  flush(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#writing = this.#writing.then(() => this.#write());
    return this.#writing;
  }

  /** For the process's end: writes what is waiting, trying again what fails, and leaves no timer. */
  async stop(): Promise<void> {
    for (let i = 0; i < SCAN_BUDGET.attempts; i++) await this.flush();
    clearTimeout(this.#timer);
  }

  #put(entry: Pending): void {
    const key = `${entry.codeId} ${Math.floor(entry.lastAt.getTime() / QUARTER_MS)}`;
    const waiting = this.#pending.get(key);
    if (waiting !== undefined) {
      waiting.scans += entry.scans;
      if (entry.lastAt > waiting.lastAt) waiting.lastAt = entry.lastAt;
      waiting.attempts = Math.max(waiting.attempts, entry.attempts);
    } else if (this.#pending.size < SCAN_BUDGET.pending) {
      this.#pending.set(key, entry);
    } else {
      this.#lost(entry, 'too many codes wait');
      return;
    }
    if (this.#timer === undefined) {
      this.#timer = setTimeout(() => void this.flush(), SCAN_BUDGET.flushMs);
      this.#timer.unref();
    }
  }

  async #write(): Promise<void> {
    const batch = [...this.#pending.values()];
    this.#pending = new Map();
    for (const entry of batch) {
      try {
        await writeScans(this.#db, entry);
      } catch (error) {
        const attempts = entry.attempts + 1;
        if (attempts < SCAN_BUDGET.attempts) this.#put({ ...entry, attempts });
        else this.#lost(entry, String(error));
      }
    }
  }

  #lost(entry: Pending, error: string): void {
    this.#logger.warn('qr: scans were not counted', { code_id: entry.codeId, scans: entry.scans, error });
  }
}

async function writeScans(db: Kysely<VoiceDatabase>, { orgId, codeId, scans, lastAt }: Pending): Promise<void> {
  await withOrg(db, orgId, (tx) =>
    scoped(tx, async (trx) => {
      await limitStatements(trx);
      await sql`
        INSERT INTO qr.scan_days AS d (org_id, code_id, day, scans, last_at)
        SELECT id, ${codeId}, (${lastAt}::timestamptz AT TIME ZONE timezone)::date, ${scans}::bigint, ${lastAt}::timestamptz
          FROM core.orgs WHERE id = ${orgId}
        ON CONFLICT (org_id, code_id, day)
          DO UPDATE SET scans = d.scans + excluded.scans, last_at = greatest(d.last_at, excluded.last_at)`.execute(trx);
    }),
  );
}

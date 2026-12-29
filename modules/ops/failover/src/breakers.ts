// The breakers (design 7.3; contracts BREAKER_RULE, QUESTIONS.md Q6, Q69, Q70, Q195), kept in the
// Voice database so every process sees the same ones: the edge (call setup), the runner (jobs, W1-OPS's
// probes) and W1-CRED's `credentialFor`, which reads an organization account's breaker.
//
// A breaker belongs to an account: the platform's default account has one per dependency and adapter,
// and an organization account (one organization credential) one of its own, whatever adapter or
// dependency its samples came from. Every sample is an attempt, probes included; it is a failure when
// its kind counts toward the breaker (`countsTowardBreaker`), so 429s, refused credentials and our own
// mistakes never open one.
//
// Recording one sample is one platform transaction: lock the breaker's row, insert the `vendor_health`
// row, apply the rule, and, when the platform account's breaker opens, call `onPlatformOpen` in the same
// transaction (the automatic switch, which writes the binding and emits `vendor.failover`).
//
// - Closed: it opens at BREAKER_RULE.MIN_FAILURE_RATIO failures over at least MIN_ATTEMPTS attempts
//   younger than WINDOW_MS; on the platform account also at FAILED_PROBES_IN_A_ROW failed probes in a
//   row (a passing probe starts that count again; other samples neither add to it nor reset it); and on
//   an organization account at its first `quota` failure, without the minimum volume (Q6).
// - Open: for OPEN_MS, samples are stored but change nothing.
// - Half-open, once OPEN_MS has passed: PROBES_AFTER_OPEN callers are let through (`admit`), and the
//   first sample recorded decides, theirs or a W1-OPS probe's: a failure opens it for another OPEN_MS,
//   anything else closes it. A probe that reports nothing frees its place after OPEN_MS.
// Opening or closing starts the count again: the attempts are the account's samples recorded since.

import {
  BREAKER_RULE,
  type CredentialId,
  countsTowardBreaker,
  type Dependency,
  DependencySchema,
  type HealthAccount,
  type HealthSample,
  VENDOR_FAILURE_KINDS,
} from '@devresponse/voice-contracts';
import { type PlatformTransaction, transactionOf, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import type { SwitchDecision } from './alerts.ts';
import { scoped } from './tables.ts';

/** Where a breaker stands (7.3). `half_open`: OPEN_MS has passed, and a probe decides whether it closes. */
export type BreakerStatus = 'closed' | 'open' | 'half_open';

/** Whether work on a breaker may run now (Q69). */
export type BreakerGate =
  | { gate: 'pass' }
  /** One of the PROBES_AFTER_OPEN places after OPEN_MS; `release` it if the work reports no outcome. */
  | { gate: 'probe'; probeAt: Date }
  /** Refused: the breaker stays open at most this long. */
  | { gate: 'refuse'; retryAfterMs: number };

/** A breaker that opened (7.3; 13.4 "Vendor signals: breaker openings"). */
export interface BreakerOpening {
  dependency: Dependency;
  adapter: string;
  account: HealthAccount;
  at: Date;
}

/** The vendor-side failure kinds (`countsTowardBreaker`), as stored in `vendor_health.failure_kind`. */
const COUNTED_KINDS = VENDOR_FAILURE_KINDS.filter(countsTowardBreaker);

const KEY_SEPARATOR = '|';

/** The breaker of the platform's default account for one adapter of a dependency. */
export function platformBreakerKey(dependency: Dependency, adapter: string): string {
  return ['default', dependency, adapter].join(KEY_SEPARATOR);
}

/** The breaker of an organization account: one per credential (Q70). */
export function orgBreakerKey(credentialId: CredentialId): string {
  return ['org', credentialId].join(KEY_SEPARATOR);
}

/** The breaker a sample's account counts toward (7.3 "Breakers per account"). */
export function breakerKeyOf(dependency: Dependency, adapter: string, account: HealthAccount): string {
  return account.kind === 'default' ? platformBreakerKey(dependency, adapter) : orgBreakerKey(account.credentialId);
}

interface BreakerRow {
  breaker_key: string;
  opened_at: Date | null;
  counted_after_id: string;
  failed_probes_in_a_row: number;
  probes_in_flight: Date[];
}

export interface BreakersOptions {
  db: Kysely<VoiceDatabase>;
  now: () => Date;
  /**
   * Called in the recording transaction when the platform account's breaker on an adapter opens: the
   * automatic switch (7.3). It may write the binding and emit events in `tx`, and returns what it
   * decided, or null when the adapter isn't its binding's active one.
   */
  onPlatformOpen: (tx: PlatformTransaction, opening: BreakerOpening) => Promise<SwitchDecision | null>;
}

/** What recording a sample did: the breaker it opened, and the automatic switch's decision. */
export interface Recorded {
  opening: BreakerOpening | null;
  decision: SwitchDecision | null;
}

const NOTHING: Recorded = { opening: null, decision: null };

/** The breakers over `vendor_health` and `failover_breakers`. */
export class Breakers {
  readonly #db: Kysely<VoiceDatabase>;
  readonly #now: () => Date;
  readonly #onPlatformOpen: BreakersOptions['onPlatformOpen'];

  constructor(options: BreakersOptions) {
    this.#db = options.db;
    this.#now = options.now;
    this.#onPlatformOpen = options.onPlatformOpen;
  }

  /**
   * Stores the sample in `vendor_health` and applies the breaker rule to its account. Resolves to the
   * breaker it opened and what the automatic switch decided. A failed sample must name its failure.
   */
  async record(sample: HealthSample): Promise<Recorded> {
    const checked = checkedSample(sample);
    const key = breakerKeyOf(checked.dependency, checked.adapter, checked.account);
    return withPlatform(this.#db, async (tx) => {
      const breaker = await lockBreaker(tx, key, checked);
      const inserted = await scoped(tx, (db) =>
        db
          .insertInto('ops.vendor_health')
          .values({
            dependency: checked.dependency,
            adapter: checked.adapter,
            account_kind: checked.account.kind,
            org_id: checked.account.kind === 'org' ? checked.account.orgId : null,
            credential_id: checked.account.kind === 'org' ? checked.account.credentialId : null,
            ok: checked.ok,
            failure_kind: checked.ok ? null : checked.failure,
            latency_ms: Math.max(0, Math.round(checked.latencyMs)),
            probe: checked.probe,
            at: checked.at,
          })
          .returning('id')
          .executeTakeFirstOrThrow(),
      );
      const sampleId = String(inserted.id);
      const at = checked.at.getTime();
      const failed = !checked.ok && countsTowardBreaker(checked.failure);
      const opening: BreakerOpening = {
        dependency: checked.dependency,
        adapter: checked.adapter,
        account: checked.account,
        at: checked.at,
      };
      const open = async (): Promise<Recorded> => {
        await saveBreaker(tx, key, {
          opened_at: checked.at,
          counted_after_id: sampleId,
          failed_probes_in_a_row: 0,
          probes_in_flight: [],
        });
        const decision = checked.account.kind === 'default' ? await this.#switchInSavepoint(tx, opening) : null;
        return { opening, decision };
      };

      if (breaker.opened_at !== null) {
        // Open for the whole OPEN_MS, whatever is recorded meanwhile (Q69).
        if (at - breaker.opened_at.getTime() < BREAKER_RULE.OPEN_MS) return NOTHING;
        // Half-open: the first sample after OPEN_MS decides.
        if (failed) return open();
        await saveBreaker(tx, key, {
          opened_at: null,
          counted_after_id: sampleId,
          failed_probes_in_a_row: 0,
          probes_in_flight: [],
        });
        return NOTHING;
      }
      // An organization's exhausted quota opens its account's breaker at once (Q6).
      if (failed && checked.failure === 'quota' && checked.account.kind === 'org') return open();
      // Failed probes in a row on the platform's own account (review item 63; Q195).
      let failedProbes = breaker.failed_probes_in_a_row;
      if (checked.probe && checked.account.kind === 'default') {
        if (checked.ok) failedProbes = 0;
        else if (failed) failedProbes += 1;
        if (failedProbes >= BREAKER_RULE.FAILED_PROBES_IN_A_ROW) return open();
      }
      // The volume rule over the attempts younger than WINDOW_MS since the breaker last changed.
      const counts = await windowCounts(tx, checked, breaker.counted_after_id, sampleId);
      if (
        counts.attempts >= BREAKER_RULE.MIN_ATTEMPTS &&
        counts.failures >= BREAKER_RULE.MIN_FAILURE_RATIO * counts.attempts
      ) {
        return open();
      }
      if (failedProbes !== breaker.failed_probes_in_a_row) {
        await saveBreaker(tx, key, { failed_probes_in_a_row: failedProbes });
      }
      return NOTHING;
    });
  }

  /**
   * Runs the automatic switch in a savepoint of the recording transaction, so whatever it throws (the
   * capacity check, the event sink, a malformed binding row) undoes only the switch: the sample and the
   * opening still commit, and the decision `switch_failed` pages the operator (QUESTIONS.md Q15).
   */
  async #switchInSavepoint(tx: PlatformTransaction, opening: BreakerOpening): Promise<SwitchDecision | null> {
    // Savepoint statements touch no table, so they run on the transaction as it stands: a failed
    // statement in a nested module leaves it aborted, and only the rollback may run then (it also undoes
    // the role that module set).
    const trx = transactionOf(tx);
    await sql`savepoint failover_switch`.execute(trx);
    try {
      const decision = await this.#onPlatformOpen(tx, opening);
      await sql`release savepoint failover_switch`.execute(trx);
      return decision;
    } catch (error) {
      await sql`rollback to savepoint failover_switch`.execute(trx);
      await sql`release savepoint failover_switch`.execute(trx);
      return {
        dependency: opening.dependency,
        from: opening.adapter,
        to: null,
        outcome: 'switch_failed',
        at: this.#now(),
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Whether work on this breaker may run now (Q69): `pass` while closed; once OPEN_MS has passed, a
   * `probe` place for PROBES_AFTER_OPEN callers; otherwise `refuse`, with how long it stays open at
   * most: the rest of OPEN_MS, or while the probes are in flight, until the first frees its place.
   */
  async admit(key: string): Promise<BreakerGate> {
    // Most breakers are closed: answer those from a plain read, without taking the row's lock.
    const seen = await withPlatform(this.#db, (tx) =>
      scoped(tx, (db) =>
        db.selectFrom('ops.failover_breakers').select('opened_at').where('breaker_key', '=', key).executeTakeFirst(),
      ),
    );
    if (seen === undefined || seen.opened_at === null) return { gate: 'pass' };
    return withPlatform(this.#db, async (tx) => {
      const row = await scoped(tx, (db) =>
        db
          .selectFrom('ops.failover_breakers')
          .select(['breaker_key', 'opened_at', 'counted_after_id', 'failed_probes_in_a_row', 'probes_in_flight'])
          .where('breaker_key', '=', key)
          .forUpdate()
          .executeTakeFirst(),
      );
      if (row === undefined || row.opened_at === null) return { gate: 'pass' };
      const now = this.#now().getTime();
      const openFor = row.opened_at.getTime() + BREAKER_RULE.OPEN_MS - now;
      if (openFor > 0) return { gate: 'refuse', retryAfterMs: openFor };
      const probes = row.probes_in_flight.filter((probeAt) => now - probeAt.getTime() < BREAKER_RULE.OPEN_MS);
      if (probes.length >= BREAKER_RULE.PROBES_AFTER_OPEN) {
        const earliest = Math.min(...probes.map((probeAt) => probeAt.getTime()));
        return { gate: 'refuse', retryAfterMs: Math.max(1, earliest + BREAKER_RULE.OPEN_MS - now) };
      }
      const probeAt = new Date(now);
      await saveBreaker(tx, key, { probes_in_flight: [...probes, probeAt] });
      return { gate: 'probe', probeAt };
    });
  }

  /** Frees a probe place whose work reported no outcome (an error that isn't a VendorError). */
  async release(key: string, probeAt: Date): Promise<void> {
    await withPlatform(this.#db, async (tx) => {
      const row = await scoped(tx, (db) =>
        db
          .selectFrom('ops.failover_breakers')
          .select('probes_in_flight')
          .where('breaker_key', '=', key)
          .forUpdate()
          .executeTakeFirst(),
      );
      if (row === undefined) return;
      const index = row.probes_in_flight.findIndex((at) => at.getTime() === probeAt.getTime());
      if (index < 0) return;
      const probes = [...row.probes_in_flight];
      probes.splice(index, 1);
      await saveBreaker(tx, key, { probes_in_flight: probes });
    });
  }

  /** Where the breaker stands now, without taking a probe place. */
  async status(key: string): Promise<BreakerStatus> {
    const statuses = await this.statuses([key]);
    return statuses.get(key) ?? 'closed';
  }

  /** Where each breaker stands now, without taking a probe place; one read. */
  statuses(keys: readonly string[]): Promise<Map<string, BreakerStatus>> {
    return breakerStatuses(this.#db, this.#now, keys);
  }

  /** The platform breaker's status inside a transaction that already runs (the automatic switch). */
  static async statusIn(tx: PlatformTransaction, key: string): Promise<'closed' | 'not_closed'> {
    const row = await scoped(tx, (db) =>
      db.selectFrom('ops.failover_breakers').select('opened_at').where('breaker_key', '=', key).executeTakeFirst(),
    );
    return row === undefined || row.opened_at === null ? 'closed' : 'not_closed';
  }
}

/** Where each breaker stands now, without taking a probe place; one read. Unknown keys are `closed`. */
export async function breakerStatuses(
  db: Kysely<VoiceDatabase>,
  now: () => Date,
  keys: readonly string[],
): Promise<Map<string, BreakerStatus>> {
  if (keys.length === 0) return breakerStatusesIn(null, now, keys);
  return withPlatform(db, (tx) => breakerStatusesIn(tx, now, keys));
}

/** As breakerStatuses, inside a platform transaction that already runs. */
export async function breakerStatusesIn(
  tx: PlatformTransaction | null,
  now: () => Date,
  keys: readonly string[],
): Promise<Map<string, BreakerStatus>> {
  const out = new Map<string, BreakerStatus>();
  for (const key of keys) out.set(key, 'closed');
  if (keys.length === 0 || tx === null) return out;
  const rows = await scoped(tx, (db) =>
    db
      .selectFrom('ops.failover_breakers')
      .select(['breaker_key', 'opened_at'])
      .where('breaker_key', 'in', [...keys])
      .execute(),
  );
  const at = now().getTime();
  for (const row of rows) {
    if (row.opened_at === null) continue;
    out.set(row.breaker_key, at - row.opened_at.getTime() < BREAKER_RULE.OPEN_MS ? 'open' : 'half_open');
  }
  return out;
}

/** Creates the breaker's row when it has none, then locks it for this transaction. */
async function lockBreaker(tx: PlatformTransaction, key: string, sample: HealthSample): Promise<BreakerRow> {
  return scoped(tx, async (db) => {
    await db
      .insertInto('ops.failover_breakers')
      .values({
        breaker_key: key,
        account_kind: sample.account.kind,
        dependency: sample.account.kind === 'default' ? sample.dependency : null,
        adapter: sample.account.kind === 'default' ? sample.adapter : null,
        credential_id: sample.account.kind === 'org' ? sample.account.credentialId : null,
      })
      .onConflict((conflict) => conflict.column('breaker_key').doNothing())
      .execute();
    return db
      .selectFrom('ops.failover_breakers')
      .select(['breaker_key', 'opened_at', 'counted_after_id', 'failed_probes_in_a_row', 'probes_in_flight'])
      .where('breaker_key', '=', key)
      .forUpdate()
      .executeTakeFirstOrThrow();
  });
}

async function saveBreaker(
  tx: PlatformTransaction,
  key: string,
  changes: Partial<Omit<BreakerRow, 'breaker_key'>>,
): Promise<void> {
  await scoped(tx, (db) =>
    db.updateTable('ops.failover_breakers').set(changes).where('breaker_key', '=', key).execute(),
  );
}

/** The attempts and vendor-side failures of the sample's account younger than WINDOW_MS, counted since `after`. */
async function windowCounts(
  tx: PlatformTransaction,
  sample: HealthSample,
  after: string,
  upTo: string,
): Promise<{ attempts: number; failures: number }> {
  const from = new Date(sample.at.getTime() - BREAKER_RULE.WINDOW_MS);
  return scoped(tx, async (db) => {
    let query = db
      .selectFrom('ops.vendor_health')
      .select([
        sql<string>`count(*)`.as('attempts'),
        sql<string>`count(*) filter (where failure_kind in (${sql.join(COUNTED_KINDS)}))`.as('failures'),
      ])
      .where('id', '>', after)
      .where('id', '<=', upTo)
      .where('at', '>', from);
    if (sample.account.kind === 'default') {
      query = query
        .where('account_kind', '=', 'default')
        .where('dependency', '=', sample.dependency)
        .where('adapter', '=', sample.adapter);
    } else {
      query = query.where('account_kind', '=', 'org').where('credential_id', '=', sample.account.credentialId);
    }
    const row = await query.executeTakeFirstOrThrow();
    return { attempts: Number(row.attempts), failures: Number(row.failures) };
  });
}

function checkedSample(sample: HealthSample): HealthSample {
  if (!DependencySchema.safeParse(sample.dependency).success) {
    throw new TypeError(`${String(sample.dependency)} is not a dependency (7.2)`);
  }
  if (typeof sample.adapter !== 'string' || sample.adapter.length === 0)
    throw new TypeError('a sample names its adapter');
  if (!(sample.at instanceof Date) || Number.isNaN(sample.at.getTime())) throw new TypeError('a sample needs its time');
  if (!sample.ok && sample.failure === undefined) throw new TypeError('a failed sample names its failure (7.3)');
  const base = {
    dependency: sample.dependency,
    adapter: sample.adapter,
    account: { ...sample.account },
    latencyMs: Number.isFinite(sample.latencyMs) ? sample.latencyMs : 0,
    probe: sample.probe === true,
    at: new Date(sample.at),
  };
  return sample.ok ? { ...base, ok: true } : { ...base, ok: false, failure: sample.failure };
}

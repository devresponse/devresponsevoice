// Copies the catalog into the database (docs/design/billing-design.md, sections 2 and 8): new versions
// are added, `on_sale` follows the file, and a version already written keeps its terms for ever. A
// file that changes the terms of a written version is refused, whole. `billing.apply_catalog` runs it
// after each release; the operator's routes run it by hand.

import { DomainError } from '@devresponse/voice-contracts';
import { newPrefixedId } from '@devresponse/voice-core';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { type BillingTransaction, scoped } from '../tables.ts';
import { type Catalog, itemId } from './catalog.ts';

type Db = Kysely<VoiceDatabase> | Kysely<unknown>;

export interface CatalogDifferences {
  /** What the file has and the database doesn't. */
  added: string[];
  /** What goes on or off sale. */
  saleChanged: string[];
  /** Written versions whose terms the file changes: always a mistake. */
  conflicts: string[];
}

export interface CatalogRun {
  id: string;
  kind: 'plan' | 'apply' | 'verify';
  fileHash: string;
  status: 'running' | 'done' | 'failed';
  result: Record<string, unknown> | null;
  startedAt: Date;
  endedAt: Date | null;
}

interface Item {
  id: string;
  onSale: boolean | null;
  terms: Record<string, unknown>;
}

/** Everything in the catalog as one list, each with the terms that never change. */
function itemsOf(catalog: Catalog): Item[] {
  return [
    ...catalog.plans.map((plan) => ({
      id: `plan ${itemId(plan)}`,
      onSale: plan.onSale,
      terms: {
        credits_milli: plan.creditsMilli,
        features: [...plan.features].sort(),
        limits: plan.limits,
        call_limit_seconds: plan.callLimitSeconds,
        agreed: plan.agreed,
      },
    })),
    ...catalog.prices.map((price) => ({
      id: `price ${price.id}`,
      onSale: price.onSale,
      terms: {
        plan_key: price.plan?.key ?? null,
        plan_version: price.plan?.version ?? null,
        period: price.period,
        currency: price.currency,
        amount_minor: price.amountMinor,
      },
    })),
    ...catalog.packs.map((pack) => ({
      id: `pack ${pack.id}`,
      onSale: pack.onSale,
      terms: { credits_milli: pack.creditsMilli, currency: pack.currency, amount_minor: pack.amountMinor },
    })),
    ...catalog.file.rates.flatMap((rates) =>
      Object.entries(rates.events).map(([event, rate]) => ({
        id: `rate ${event}@${rates.version}`,
        onSale: null,
        terms: { milli: rate.milli, per: rate.per },
      })),
    ),
  ];
}

async function writtenItems(db: BillingTransaction): Promise<Item[]> {
  const number = (value: string | null): number | null => (value === null ? null : Number(value));
  const plans = await db
    .selectFrom('billing.plan_versions as v')
    .innerJoin('billing.plans as p', 'p.key', 'v.plan_key')
    .selectAll('v')
    .select('p.agreed')
    .execute();
  const prices = await db.selectFrom('billing.prices').selectAll().execute();
  const packs = await db.selectFrom('billing.packs').selectAll().execute();
  const rates = await db.selectFrom('billing.rates').selectAll().execute();
  return [
    ...plans.map((row) => ({
      id: `plan ${row.plan_key}@${row.version}`,
      onSale: row.on_sale,
      terms: {
        credits_milli: number(row.credits_milli),
        features: [...row.features].sort(),
        limits: row.limits,
        call_limit_seconds: row.call_limit_seconds,
        agreed: row.agreed,
      },
    })),
    ...prices.map((row) => ({
      id: `price ${row.id}`,
      onSale: row.on_sale,
      terms: {
        plan_key: row.plan_key,
        plan_version: row.plan_version,
        period: row.period,
        currency: row.currency,
        amount_minor: Number(row.amount_minor),
      },
    })),
    ...packs.map((row) => ({
      id: `pack ${row.id}`,
      onSale: row.on_sale,
      terms: {
        credits_milli: Number(row.credits_milli),
        currency: row.currency,
        amount_minor: Number(row.amount_minor),
      },
    })),
    ...rates.map((row) => ({
      id: `rate ${row.event}@${row.version}`,
      onSale: null,
      terms: { milli: Number(row.milli), per: row.per },
    })),
  ];
}

/** The same content whatever the order of its keys: jsonb doesn't keep the file's. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner) =>
    inner !== null && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)))
      : inner,
  );
}

/** What applying the catalog would change. A written version the file no longer has goes off sale. */
export async function catalogDifferences(db: BillingTransaction, catalog: Catalog): Promise<CatalogDifferences> {
  const written = new Map((await writtenItems(db)).map((item) => [item.id, item]));
  const wanted = new Map(itemsOf(catalog).map((item) => [item.id, item]));
  const differences: CatalogDifferences = { added: [], saleChanged: [], conflicts: [] };
  for (const [id, item] of wanted) {
    const before = written.get(id);
    if (before === undefined) differences.added.push(id);
    else if (canonical(before.terms) !== canonical(item.terms)) differences.conflicts.push(id);
    else if (before.onSale !== item.onSale) differences.saleChanged.push(id);
  }
  for (const [id, item] of written) {
    if (!wanted.has(id) && item.onSale === true) differences.saleChanged.push(id);
  }
  return differences;
}

/** Writes the catalog's rows; the caller holds the catalog's lock and found no conflict. */
async function writeCatalog(db: BillingTransaction, catalog: Catalog): Promise<void> {
  for (const [position, plan] of catalog.file.plans.entries()) {
    await db
      .insertInto('billing.plans')
      .values({ key: plan.key, name: plan.name, agreed: plan.agreed, position })
      .onConflict((oc) => oc.column('key').doUpdateSet({ name: plan.name, position }))
      .execute();
  }
  // Off sale first: one version of a tier at most is on sale at any moment.
  const onSale = {
    plans: catalog.plans.filter((plan) => plan.onSale).map(itemId),
    prices: catalog.prices.filter((price) => price.onSale).map(itemId),
    packs: catalog.packs.filter((pack) => pack.onSale).map(itemId),
  };
  const id = sql<string>`plan_key || '@' || version`;
  await db
    .updateTable('billing.plan_versions')
    .set({ on_sale: false })
    .where('on_sale', '=', true)
    .where(id, 'not in', atLeastOne(onSale.plans))
    .execute();
  for (const plan of catalog.plans) {
    await db
      .insertInto('billing.plan_versions')
      .values({
        plan_key: plan.key,
        version: plan.version,
        credits_milli: plan.creditsMilli,
        features: [...plan.features],
        limits: plan.limits === null ? null : JSON.stringify(plan.limits),
        call_limit_seconds: plan.callLimitSeconds,
        on_sale: plan.onSale,
      })
      .onConflict((oc) => oc.columns(['plan_key', 'version']).doUpdateSet({ on_sale: plan.onSale }))
      .execute();
  }
  await db
    .updateTable('billing.prices')
    .set({ on_sale: false })
    .where('on_sale', '=', true)
    .where('id', 'not in', atLeastOne(onSale.prices))
    .execute();
  for (const price of catalog.prices) {
    await db
      .insertInto('billing.prices')
      .values({
        id: price.id,
        key: price.key,
        version: price.version,
        plan_key: price.plan?.key ?? null,
        plan_version: price.plan?.version ?? null,
        period: price.period,
        currency: price.currency,
        amount_minor: price.amountMinor,
        on_sale: price.onSale,
      })
      .onConflict((oc) => oc.column('id').doUpdateSet({ on_sale: price.onSale }))
      .execute();
  }
  await db
    .updateTable('billing.packs')
    .set({ on_sale: false })
    .where('on_sale', '=', true)
    .where('id', 'not in', atLeastOne(onSale.packs))
    .execute();
  for (const pack of catalog.packs) {
    await db
      .insertInto('billing.packs')
      .values({
        id: pack.id,
        key: pack.key,
        version: pack.version,
        credits_milli: pack.creditsMilli,
        currency: pack.currency,
        amount_minor: pack.amountMinor,
        on_sale: pack.onSale,
      })
      .onConflict((oc) => oc.column('id').doUpdateSet({ on_sale: pack.onSale }))
      .execute();
  }
  for (const rates of catalog.file.rates) {
    for (const [event, rate] of Object.entries(rates.events)) {
      await db
        .insertInto('billing.rates')
        .values({ version: rates.version, event, milli: rate.milli, per: rate.per })
        .onConflict((oc) => oc.columns(['version', 'event']).doNothing())
        .execute();
    }
  }
}

const atLeastOne = (ids: string[]): string[] => (ids.length === 0 ? [''] : ids);

/**
 * Runs `plan` (says what applying would change), `verify` (the same, and fails when anything differs)
 * or `apply`, and records the run. One apply runs at a time. A conflict fails the run and changes
 * nothing.
 */
export async function runCatalog(
  database: Db,
  catalog: Catalog,
  input: { kind: CatalogRun['kind']; requestedBy: string | null; now: Date },
): Promise<CatalogRun> {
  return withPlatform(database, (tx) =>
    scoped(tx, async (db) => {
      await sql`select pg_advisory_xact_lock(hashtext('billing.catalog'))`.execute(db);
      const differences = await catalogDifferences(db, catalog);
      const { added, saleChanged, conflicts } = differences;
      const changes = added.length + saleChanged.length + conflicts.length;
      const ok = conflicts.length === 0 && (input.kind !== 'verify' || changes === 0);
      if (input.kind === 'apply' && ok) await writeCatalog(db, catalog);
      const run: CatalogRun = {
        id: newPrefixedId('catrun', input.now.getTime()),
        kind: input.kind,
        fileHash: catalog.hash,
        status: ok ? 'done' : 'failed',
        result: { added, sale_changed: saleChanged, conflicts },
        startedAt: input.now,
        endedAt: input.now,
      };
      await db
        .insertInto('billing.catalog_runs')
        .values({
          id: run.id,
          kind: run.kind,
          file_hash: run.fileHash,
          status: run.status,
          result: JSON.stringify(run.result),
          requested_by: input.requestedBy,
          started_at: run.startedAt,
          ended_at: run.endedAt,
        })
        .execute();
      return run;
    }),
  );
}

/** The newest run of a kind, or of any. */
export async function lastCatalogRun(database: Db, kind?: CatalogRun['kind']): Promise<CatalogRun | null> {
  const row = await withPlatform(database, (tx) =>
    scoped(tx, (db) => {
      let query = db.selectFrom('billing.catalog_runs').selectAll().orderBy('started_at', 'desc').orderBy('id', 'desc');
      if (kind !== undefined) query = query.where('kind', '=', kind);
      return query.limit(1).executeTakeFirst();
    }),
  );
  if (row === undefined) return null;
  return {
    id: row.id,
    kind: row.kind as CatalogRun['kind'],
    fileHash: row.file_hash,
    status: row.status as CatalogRun['status'],
    result: row.result as Record<string, unknown> | null,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
}

/**
 * Makes sure the database has this release's catalog: applies it unless the last apply was of the same
 * file. Throws `conflict` when the file changes what a written version says.
 */
export async function ensureCatalog(database: Db, catalog: Catalog, now: Date): Promise<'current' | 'applied'> {
  const last = await lastCatalogRun(database, 'apply');
  if (last !== null && last.status === 'done' && last.fileHash === catalog.hash) return 'current';
  const run = await runCatalog(database, catalog, { kind: 'apply', requestedBy: null, now });
  if (run.status !== 'done') {
    throw new DomainError(
      'conflict',
      `The billing catalog changes the terms of versions already written: ${JSON.stringify(run.result?.conflicts)}. Add new versions instead.`,
    );
  }
  return 'applied';
}

// The organization purge (design 7.7 "Organization purge"; 6.4; 12; briefs QUESTIONS.md Q14; contracts
// Q192, Q245, Q254; infra QUESTIONS.md Q2). An organization the kit deleted is purged once it has been
// deleted for its transcript retention, the longest period of its call content (its
// `transcript_retention_days`, or 1 calendar year), counted from `kit_status_at`.
//
// Starting a purge writes the `deletions` row as `running` and its deletion log entry before that
// transaction commits, and queues `orgs.purge` in the same transaction. The job then runs 7.7's steps,
// each safe to run twice, so a failed attempt is simply tried again:
// 1. the organization's numbers released at the carrier and account that hold them (QUESTIONS.md Q31);
// 2. its spaces in every external search index (`knowledgePurge.dropSpaces`), whose answer is the
//    record's `search_index` stores;
// 3. its objects, `orgs/{org}/` in every store, in a loop until a pass deletes nothing, then listed to
//    check nothing is left;
// 4. its rows, in batches, in every organization table the database's catalog lists, children before
//    parents, so a table added later is covered too; each table counted first and checked empty after;
// 5. the knowledge package's index rebuild (`knowledgePurge.afterPurge`, given the rows deleted);
// 6. the record `verified`, with each store's counts.
// It keeps the `orgs` row, scrubbed (QUESTIONS.md Q32), its `usage` (kept 7 years, 12) and its
// `deletions` record. Each store's counts are saved on the row as its step finishes, so a retry adds
// to them instead of forgetting them, and every change of the row is logged after it commits (Q245).
// The nightly sweep starts what is due and queues every `running` purge, including the ones a
// restore's replay wrote back (infra Q2).

import { domain, type Services } from '@devresponse/voice-api-kit';
import {
  type Credential,
  type DeletionRecord,
  DeletionRecordSchema,
  type DeletionStoreRecord,
  type OrgId,
  RETENTION_DEFAULTS,
  storesThatMayHold,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type DeletionsTable, type PlatformTransaction, platformDb, withPlatform } from '@devresponse/voice-db';
import { type Selectable, sql } from 'kysely';
import { releaseNumber } from './numbers.ts';

/** Rows deleted per statement, each in its own transaction, so none holds many locks for long. */
export const ORG_PURGE_BATCH = 1_000;

/** The organization tables the purge keeps: the organization's row, its usage and its deletion records. */
export const KEPT_TABLES: readonly string[] = ['orgs', 'usage', 'deletions'];

/** The actor of a purge the retention period started (6.4, 12; DeletionRecordSchema). */
const SYSTEM_ACTOR = 'system';

type DeletionRow = Selectable<DeletionsTable>;

/** Where an organization's objects live in every store (contracts `uploadFolder` and recordings). */
export function orgPrefix(orgId: string): string {
  return `orgs/${orgId}/`;
}

/** A `deletions` row as the contracts write it (DeletionRecordSchema). */
export function deletionRecord(row: DeletionRow): DeletionRecord {
  return DeletionRecordSchema.parse({
    id: row.id,
    org_id: row.org_id,
    subject: row.subject,
    subject_id: row.subject_id,
    actor: row.actor,
    status: row.status,
    requested_at: row.requested_at.toISOString(),
    verified_at: row.verified_at === null ? null : row.verified_at.toISOString(),
    stores: row.stores,
  });
}

/** The organizations whose purge is due and not started yet (briefs Q14). */
export async function duePurges(s: Services): Promise<string[]> {
  const now = s.now();
  const rows = await withPlatform(s.db, (tx) =>
    sql<{ id: string }>`
      select o.id from orgs o
      where o.kit_status = 'deleted'
        and o.kit_status_at is not null
        and o.kit_status_at <= case
          when o.transcript_retention_days is null
            then ${now}::timestamptz - make_interval(years => ${RETENTION_DEFAULTS.TRANSCRIPTS_YEARS})
          else ${now}::timestamptz - make_interval(days => o.transcript_retention_days)
        end
        and not exists (select 1 from deletions d where d.org_id = o.id and d.subject = 'org')
      order by o.id`.execute(platformDb(tx)),
  );
  return rows.rows.map((row) => row.id);
}

/** What the purge job is given: IDs only. */
export interface OrgPurgeTask {
  orgId: string;
  deletionId: string;
}

/** Queues `orgs.purge` in the transaction given; passed in so the job and tests choose the sender. */
export type QueuePurge = (tx: PlatformTransaction, task: OrgPurgeTask) => Promise<void>;

/**
 * Starts an organization's purge: the `deletions` row as `running`, its log entry written before the
 * transaction commits (a log that can't take it fails the start, and nothing commits; Q245), and the
 * job queued in the same transaction. Answers the deletion's ID, or null when one exists already.
 */
export async function startPurge(s: Services, orgId: string, queue: QueuePurge): Promise<string | null> {
  return withPlatform(s.db, async (tx) => {
    const db = platformDb(tx);
    // Locks the organization, so two sweeps never start two purges of it.
    await sql`select 1 from orgs where id = ${orgId} for update`.execute(db);
    const existing = await db
      .selectFrom('deletions')
      .select('id')
      .where('org_id', '=', orgId)
      .where('subject', '=', 'org')
      .executeTakeFirst();
    if (existing !== undefined) return null;
    const row = await db
      .insertInto('deletions')
      .values({
        id: newId('deletion', s.now().getTime()),
        org_id: orgId,
        subject: 'org',
        subject_id: orgId,
        actor: SYSTEM_ACTOR,
        requested_at: s.now(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await domain(s, 'deletionLog').append(deletionRecord(row));
    await queue(tx, { orgId, deletionId: row.id });
    return row.id;
  });
}

/** Every `running` organization purge: the sweep queues them all again (infra Q2). */
export async function runningPurges(s: Services): Promise<OrgPurgeTask[]> {
  const rows = await withPlatform(s.db, (tx) =>
    platformDb(tx)
      .selectFrom('deletions')
      .select(['id', 'org_id'])
      .where('subject', '=', 'org')
      .where('status', '=', 'running')
      .orderBy('id')
      .execute(),
  );
  return rows.map((row) => ({ orgId: row.org_id, deletionId: row.id }));
}

/** A purge step that left something behind: thrown so pg-boss tries the job again. */
export class OrgPurgeIncompleteError extends Error {
  override readonly name = 'OrgPurgeIncompleteError';
}

/**
 * Adds a store's evidence to the row, summing with what an earlier attempt saved (or, with `replace`,
 * putting it in place of it), and logs the change.
 */
async function saveStore(
  s: Services,
  deletionId: string,
  store: DeletionStoreRecord,
  replace = false,
): Promise<DeletionStoreRecord[]> {
  const row = await withPlatform(s.db, async (tx) => {
    const db = platformDb(tx);
    const current = await db
      .selectFrom('deletions')
      .selectAll()
      .where('id', '=', deletionId)
      .forUpdate()
      .executeTakeFirstOrThrow();
    const stores = (current.stores as DeletionStoreRecord[]).map((known) => ({ ...known }));
    const known = stores.find((entry) => entry.store === store.store && entry.adapter === store.adapter);
    if (known === undefined) stores.push(store);
    else if (replace) stores[stores.indexOf(known)] = store;
    else {
      for (const [item, count] of Object.entries(store.counts)) known.counts[item] = (known.counts[item] ?? 0) + count;
      known.verified_at = store.verified_at;
    }
    return db
      .updateTable('deletions')
      .set({ stores: JSON.stringify(stores) })
      .where('id', '=', deletionId)
      .returningAll()
      .executeTakeFirstOrThrow();
  });
  await domain(s, 'deletionLog').append(deletionRecord(row));
  return row.stores as DeletionStoreRecord[];
}

/**
 * Step 1 (QUESTIONS.md Q31): every number the organization still holds in the operator's carrier
 * account is released there; one in the organization's own account is theirs, possibly ported in, so
 * only its row goes (with the rows of step 4) and a log line says so.
 */
async function releaseNumbers(s: Services, orgId: string): Promise<{ released: number; kept: number }> {
  const numbers = await withPlatform(s.db, (tx) =>
    platformDb(tx)
      .selectFrom('phone_numbers')
      .select(['id', 'credential_id'])
      .where('org_id', '=', orgId)
      .orderBy('id')
      .execute(),
  );
  const credentials = domain(s, 'credentials');
  let released = 0;
  let kept = 0;
  for (const number of numbers) {
    const credential = await credentials.byId(number.credential_id as Credential['id']);
    if (credential?.source === 'default') {
      await releaseNumber(s, orgId, number.id);
      released += 1;
    } else {
      s.logger.info("organization purge left a number in the organization's own carrier account", {
        org: orgId,
        number: number.id,
      });
      kept += 1;
    }
  }
  return { released, kept };
}

/** Step 3: `orgs/{org}/` in every store, until a pass deletes nothing and a listing finds nothing. */
async function purgeObjects(s: Services, deletionId: string, orgId: string): Promise<void> {
  const prefix = orgPrefix(orgId);
  for (const { id, adapter } of storesThatMayHold(s.adapters)) {
    let objects = 0;
    for (;;) {
      const pass = await adapter.deletePrefix(prefix);
      if (pass.failedKeys.length > 0) {
        if (objects + pass.deleted > 0) {
          await saveStore(s, deletionId, {
            store: 'object_storage',
            adapter: id,
            counts: { objects: objects + pass.deleted },
            verified_at: null,
          });
        }
        throw new OrgPurgeIncompleteError(`${pass.failedKeys.length} objects in ${id} could not be deleted`);
      }
      objects += pass.deleted;
      if (pass.deleted === 0) break;
    }
    for await (const left of adapter.list(prefix)) {
      void left;
      throw new OrgPurgeIncompleteError(`objects are still listed under the organization's prefix in ${id}`);
    }
    await saveStore(s, deletionId, {
      store: 'object_storage',
      adapter: id,
      counts: { objects },
      verified_at: s.now().toISOString(),
    });
  }
}

/**
 * The organization tables the database's catalog lists (an `org_id` column in `public`), but those the
 * purge keeps, ordered children before parents by their foreign keys.
 */
export async function purgeTables(s: Services): Promise<string[]> {
  const { tables, edges } = await withPlatform(s.db, async (tx) => {
    const db = platformDb(tx);
    const tables = await sql<{ name: string }>`
      select c.relname as name
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attname = 'org_id' and not a.attisdropped
      where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition
      order by c.relname`.execute(db);
    const edges = await sql<{ child: string; parent: string }>`
      select child.relname as child, parent.relname as parent
      from pg_constraint k
      join pg_class child on child.oid = k.conrelid
      join pg_class parent on parent.oid = k.confrelid
      where k.contype = 'f' and k.connamespace = 'public'::regnamespace and k.conrelid <> k.confrelid`.execute(db);
    return { tables: tables.rows.map((row) => row.name), edges: edges.rows };
  });
  const purged = tables.filter((name) => !KEPT_TABLES.includes(name));
  const children = new Map<string, Set<string>>(purged.map((name) => [name, new Set<string>()]));
  for (const { child, parent } of edges) {
    if (children.has(child) && children.has(parent)) children.get(parent)?.add(child);
  }
  // Depth-first: a table comes after every table that refers to it.
  const ordered: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (name: string): void => {
    const seen = state.get(name);
    if (seen === 'done') return;
    if (seen === 'visiting') throw new Error(`foreign keys run in a circle through ${name}`);
    state.set(name, 'visiting');
    for (const child of [...(children.get(name) ?? [])].sort()) visit(child);
    state.set(name, 'done');
    ordered.push(name);
  };
  for (const name of purged) visit(name);
  return ordered;
}

async function countRows(s: Services, table: string, orgId: string): Promise<number> {
  const result = await withPlatform(s.db, (tx) =>
    sql<{ n: string }>`select count(*) as n from ${sql.table(table)} where org_id = ${orgId}`.execute(platformDb(tx)),
  );
  return Number(result.rows[0]?.n ?? 0);
}

/**
 * Step 4: the rows of every table, in batches, each table counted first and checked empty after. Each
 * table's count is saved on the record as soon as it is done (summed with an earlier attempt's), and
 * the store verified once the last is; answers the record's totals, every attempt included.
 */
async function purgeRows(s: Services, deletionId: string, orgId: string): Promise<Record<string, number>> {
  const database = { store: 'database' as const, adapter: 'postgres' };
  for (const table of await purgeTables(s)) {
    const counted = await countRows(s, table, orgId);
    let deleted = 0;
    while (counted > 0) {
      const result = await withPlatform(s.db, (tx) =>
        sql`delete from ${sql.table(table)} where (tableoid, ctid) in (
              select tableoid, ctid from ${sql.table(table)} where org_id = ${orgId} limit ${ORG_PURGE_BATCH})`.execute(
          platformDb(tx),
        ),
      );
      const n = Number(result.numAffectedRows ?? 0n);
      deleted += n;
      if (n === 0) break;
    }
    if (deleted > 0) await saveStore(s, deletionId, { ...database, counts: { [table]: deleted }, verified_at: null });
    // A delete that row-level security filtered away reports fewer rows than were counted (7.7 step 3).
    const left = await countRows(s, table, orgId);
    if (deleted < counted || left > 0) {
      throw new OrgPurgeIncompleteError(`${table}: counted ${counted}, deleted ${deleted}, ${left} left`);
    }
  }
  const stores = await saveStore(s, deletionId, { ...database, counts: {}, verified_at: s.now().toISOString() });
  const saved = stores.find((entry) => entry.store === 'database' && entry.adapter === 'postgres');
  return { ...(saved?.counts ?? {}) };
}

/** The `orgs` row kept for its usage, without what it says about the organization (QUESTIONS.md Q32). */
async function scrubOrg(s: Services, orgId: string): Promise<void> {
  await withPlatform(s.db, (tx) =>
    platformDb(tx).updateTable('orgs').set({ name: orgId, backup_number: null }).where('id', '=', orgId).execute(),
  );
}

export type OrgPurgeOutcome = 'verified' | 'not_running';

/**
 * Runs an organization's purge to the end (7.7). Every step is safe to run twice; a step that leaves
 * something behind throws, and the job tries again. Answers `not_running` for a deletion that isn't a
 * running organization purge, which the job then leaves alone.
 */
export async function purgeOrg(s: Services, task: OrgPurgeTask): Promise<OrgPurgeOutcome> {
  const { orgId, deletionId } = task;
  const row = await withPlatform(s.db, (tx) =>
    platformDb(tx)
      .selectFrom('deletions')
      .selectAll()
      .where('id', '=', deletionId)
      .where('org_id', '=', orgId)
      .where('subject', '=', 'org')
      .executeTakeFirst(),
  );
  if (row === undefined) return 'not_running';
  if (row.status === 'verified') {
    // A run whose `verified` entry the log didn't take: logging it again is harmless (Q245).
    await domain(s, 'deletionLog').append(deletionRecord(row));
    return 'verified';
  }
  if (row.status !== 'running') return 'not_running';

  const numbers = await releaseNumbers(s, orgId);
  if (numbers.released + numbers.kept > 0)
    s.logger.info('organization purge released its numbers', { org: orgId, ...numbers });

  const knowledge = domain(s, 'knowledgePurge');
  // Every call answers for every index, so the answer of the call that finishes replaces the last one.
  for (const space of await knowledge.dropSpaces(orgId as OrgId)) await saveStore(s, deletionId, space, true);

  await purgeObjects(s, deletionId, orgId);
  const deleted = await purgeRows(s, deletionId, orgId);
  await knowledge.afterPurge(orgId as OrgId, deleted);
  await scrubOrg(s, orgId);

  const verified = await withPlatform(s.db, (tx) =>
    platformDb(tx)
      .updateTable('deletions')
      .set({ status: 'verified', verified_at: s.now() })
      .where('id', '=', deletionId)
      .where('status', '=', 'running')
      .returningAll()
      .executeTakeFirst(),
  );
  if (verified !== undefined) await domain(s, 'deletionLog').append(deletionRecord(verified));
  return 'verified';
}

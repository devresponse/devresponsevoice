// What others keep a copy of. "The catalog file, the database and the provider agree on prices" and "the
// plan role in AUTH matches the tier in Voice".

import { type AdapterLookup, BILLING_CHECKS, type CatalogChange } from '@devresponse/voice-contracts';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { ensureCatalog } from '../catalog/apply.ts';
import type { Catalog } from '../catalog/catalog.ts';
import { runCatalogEverywhere } from '../catalog/providers.ts';
import { UNKNOWN_FEATURES } from '../plan-roles.ts';
import { scoped } from '../tables.ts';
import type { Finding, Looked } from './findings.ts';

interface CatalogDeps {
  db: Kysely<VoiceDatabase>;
  adapters: AdapterLookup;
  catalog: Catalog;
  now: Date;
}

/** A provider learns of an item when it first sells it, so one it lacks is no mismatch: another price is. */
export async function checkCatalog(deps: CatalogDeps): Promise<Looked> {
  const { db, catalog, now } = deps;
  await ensureCatalog(db, catalog, now);
  const { result } = await runCatalogEverywhere(deps, { kind: 'verify', by: null });
  const {
    conflicts,
    sale_changed: changed,
    providers,
  } = result as {
    conflicts: string[];
    sale_changed: string[];
    providers: Record<string, { changes: CatalogChange[] } | { error: string }>;
  };
  const found: Finding[] = [];
  if (conflicts.length > 0 || changed.length > 0) {
    const detail = { conflicts, sale_changed: changed };
    found.push({ kind: 'database_differs', subject: 'database', orgId: null, detail });
  }
  const silent: string[] = [];
  for (const [id, answer] of Object.entries(providers)) {
    if ('error' in answer) silent.push(`${id} doesn't answer (${answer.error})`);
    else {
      for (const change of answer.changes) {
        if (change.action !== 'differs') continue;
        const detail = { provider: id, item: change.itemId, differs: change.detail };
        found.push({ kind: 'price_differs', subject: `${id}:${change.itemId}`, orgId: null, detail });
      }
    }
  }
  return { found, since: now, unfinished: silent.length === 0 ? null : silent.join(', ') };
}

/** The tiers AUTH refuses, hasn't confirmed for two days, or lacks a permission of (plan-roles.ts sends them). */
export async function checkPlanRoles(db: Kysely<VoiceDatabase>, now: Date): Promise<Looked> {
  const late = new Date(now.getTime() - BILLING_CHECKS.PLAN_ROLE_LATE_MS);
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.accounts as a')
        .innerJoin('core.orgs as o', 'o.id', 'a.org_id')
        .leftJoin('billing.plan_pushes as p', 'p.org_id', 'a.org_id')
        .select(['a.org_id', 'p.plan_key', 'p.plan_version', 'p.last_error'])
        .where('o.kit_status', '<>', 'deleted')
        .where((eb) =>
          eb.or([
            eb.and([eb('p.org_id', 'is', null), eb('a.created_at', '<', late)]),
            eb('p.accepted_at', '<', late),
            eb('p.attempts', '>=', BILLING_CHECKS.PLAN_ROLE_TRIES),
            eb('p.last_error', '=', UNKNOWN_FEATURES),
          ]),
        )
        .orderBy('a.org_id')
        .execute(),
    ),
  );
  const found = rows.map((row): Finding => {
    const kind = row.last_error === UNKNOWN_FEATURES ? 'plan_role_incomplete' : 'plan_role_late';
    const detail = { plan: row.plan_key, version: row.plan_version, error: row.last_error };
    return { kind, subject: row.org_id, orgId: row.org_id, detail };
  });
  return { found, since: now, unfinished: null };
}

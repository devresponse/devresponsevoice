// The nightly check (docs/design/billing-design.md, section 9): five comparisons, one after the other.
// Nothing here repairs anything. What doesn't agree is kept as a finding, and as long as one is open the
// error log pages an operator each night.

import { type AdapterLookup, BILLING_CHECKS, type PlanRoles } from '@devresponse/voice-contracts';
import { type Logger, newPrefixedId } from '@devresponse/voice-core';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import type { Catalog } from '../catalog/catalog.ts';
import { scoped } from '../tables.ts';
import { checkBalances } from './balances.ts';
import { checkCatalog, checkPlanRoles } from './copies.ts';
import { type CheckName, keepFindings, type Looked, newestFindings, openFindings, topUpsPaused } from './findings.ts';
import { checkPayments } from './payments.ts';
import { checkUsage } from './usage.ts';

export interface CheckDeps {
  db: Kysely<VoiceDatabase>;
  adapters: AdapterLookup;
  catalog: Catalog;
  planRoles: PlanRoles;
  now: () => Date;
  logger: Logger;
}

/** The newest open findings an operator is shown at once. */
const SHOWN = 100;

interface CheckResult {
  name: CheckName;
  found: number;
  unfinished: string | null;
}

/** Runs every check, and answers what is open now. Throws at the end when one couldn't finish. */
export async function runChecks(deps: CheckDeps, by: string | null): Promise<void> {
  const { db, logger } = deps;
  const started = deps.now();
  const to = new Date(started.getTime() - BILLING_CHECKS.SETTLED_AFTER_MS);
  const uses = await meteredSince(db, new Date(started.getTime() - BILLING_CHECKS.USES_BACK_MS));
  const payments = new Date(started.getTime() - BILLING_CHECKS.PAYMENTS_BACK_MS);
  const checks: Array<[CheckName, () => Promise<Looked>]> = [
    ['balances', () => checkBalances(db, uses)],
    ['usage', () => checkUsage(db, uses, to)],
    ['payments', () => checkPayments(deps, payments, to)],
    ['catalog', () => checkCatalog({ ...deps, now: started })],
  ];
  if (deps.planRoles.configured) checks.push(['plan_roles', () => checkPlanRoles(db, started)]);

  const results: CheckResult[] = [];
  for (const [name, look] of checks) {
    const looked = await look();
    await keepFindings(db, name, looked, started);
    results.push({ name, found: looked.found.length, unfinished: looked.unfinished });
  }
  const id = newPrefixedId('bcheck', started.getTime());
  await writeDown(db, { id, by, started, ended: deps.now(), results });

  const open = await openFindings(db);
  if (Object.keys(open).length > 0) {
    logger.error('the nightly check of billing found something that does not agree', {
      alert: 'billing',
      check_id: id,
      open,
      top_ups_paused: await topUpsPaused(db),
    });
  } else logger.info('the nightly check of billing found nothing', { check_id: id });
  const unfinished = results.filter((result) => result.unfinished !== null);
  if (unfinished.length > 0) {
    const why = unfinished.map((result) => `${result.name}: ${result.unfinished}`).join('; ');
    throw new Error(`the nightly check of billing could not look at everything: ${why}`);
  }
}

/**
 * `since`, or when this server first had the catalog if that was later: what happened before it was
 * metered another way.
 */
async function meteredSince(db: Kysely<VoiceDatabase>, since: Date): Promise<Date> {
  const first = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.catalog_runs')
        .select('started_at')
        .where('kind', '=', 'apply')
        .where('status', '=', 'done')
        .orderBy('started_at')
        .limit(1)
        .executeTakeFirst(),
    ),
  );
  return first !== undefined && first.started_at > since ? first.started_at : since;
}

async function writeDown(
  db: Kysely<VoiceDatabase>,
  check: { id: string; by: string | null; started: Date; ended: Date; results: readonly CheckResult[] },
): Promise<void> {
  const { id, by, started, ended, results } = check;
  const old = new Date(started.getTime() - BILLING_CHECKS.KEEP_MS);
  await withPlatform(db, (tx) =>
    scoped(tx, async (trx) => {
      const result = JSON.stringify({ checks: results });
      await trx
        .insertInto('billing.checks')
        .values({ id, requested_by: by, started_at: started, ended_at: ended, result })
        .execute();
      await trx.deleteFrom('billing.checks').where('started_at', '<', old).execute();
      await trx.deleteFrom('billing.findings').where('gone_at', '<', old).execute();
    }),
  );
}

/** The last check and what is open, for the operator's page. */
export async function checksView(db: Kysely<VoiceDatabase>) {
  const last = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.checks')
        .selectAll()
        .orderBy('started_at', 'desc')
        .orderBy('id', 'desc')
        .limit(1)
        .executeTakeFirst(),
    ),
  );
  const open = Object.values(await openFindings(db)).reduce((sum, count) => sum + count, 0);
  return {
    last:
      last === undefined
        ? null
        : {
            id: last.id,
            requested_by: last.requested_by,
            started_at: last.started_at.toISOString(),
            ended_at: last.ended_at.toISOString(),
            checks: last.result.checks,
          },
    top_ups_paused: await topUpsPaused(db),
    open,
    findings: open === 0 ? [] : await newestFindings(db, SHOWN),
  };
}

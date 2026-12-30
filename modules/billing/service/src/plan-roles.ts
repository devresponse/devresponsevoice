// Telling AUTH which tier each organization is on (docs/design/billing-design.md, sections 3 and 13;
// contracts Q284). AUTH keeps the tier as a role that the organization holds, and leaves what
// the role lacks out of the permissions it answers with (its ADR-0006), but not out of a Voice token.
// Voice decides on its own terms, so a late copy changes what a screen of another product offers, never
// what somebody can do here.
//
// `billing.plan_pushes` keeps the last tier sent for each organization. An account that changed, a new
// catalog, a tier that ran out, or a version AUTH hasn't taken is found within a minute, and every
// organization is sent again once a day, so either side can be restored from a backup and catches up.

import {
  type OrgId,
  type PlanFeature,
  type PlanRole,
  PlanRoleError,
  type PlanRoles,
} from '@devresponse/voice-contracts';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { type LimitsAccount, outboundOf, parseAccount, planEndsAt, selectAccount, termsAt } from './account.ts';
import type { Catalog, PlanTerms } from './catalog/catalog.ts';
import { scoped } from './tables.ts';

/** The most organizations one run of `billing.send_plans` sends; the rest wait for the next run. */
export const PLANS_PER_RUN = 1_000;
/** How long after a try that failed the next one comes. */
export const PLAN_RETRY_MS = 5 * 60_000;
/** The same for an organization AUTH doesn't have: it may have been removed there. */
export const PLAN_UNKNOWN_RETRY_MS = 3_600_000;
/** How often a tier AUTH has taken is sent again. */
export const PLAN_RESEND_MS = 86_400_000;

/** The error kept for an organization AUTH doesn't have. */
const UNKNOWN_ORGANIZATION = 'unknown_organization';
/** The one kept when AUTH took the tier but has no permission for some feature: an older release. */
export const UNKNOWN_FEATURES = 'unknown_features';

const OUTBOUND_FEATURES: readonly PlanFeature[] = ['outbound', 'campaigns'];

/** What AUTH should hold for the account at `now`, but for its version. */
export function planRoleOf(account: LimitsAccount, terms: PlanTerms, now: Date): Omit<PlanRole, 'version'> {
  // Organizations on one version of a tier share a role, so an agreed tier whose operator switched
  // outbound off is a tier of its own there.
  const outboundOff = account.state === 'managed' && !account.managedOutbound && outboundOf(terms) !== 'off';
  return {
    plan: outboundOff
      ? {
          key: `${terms.key}-no-outbound`,
          version: terms.version,
          name: `${terms.name} without outbound calls`,
          features: terms.features.filter((feature) => !OUTBOUND_FEATURES.includes(feature)),
        }
      : { key: terms.key, version: terms.version, name: terms.name, features: [...terms.features] },
    endsAt: planEndsAt(account, now),
  };
}

/** The organizations to look at, the longest due first (as the platform). */
export async function plansToSend(
  db: Kysely<VoiceDatabase>,
  catalog: Catalog,
  now: Date,
  limit = PLANS_PER_RUN,
): Promise<OrgId[]> {
  const rows = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('billing.accounts as a')
        .innerJoin('core.orgs as o', 'o.id', 'a.org_id')
        .leftJoin('billing.plan_pushes as p', 'p.org_id', 'a.org_id')
        .select('a.org_id')
        .where('o.kit_status', '<>', 'deleted')
        .where((eb) =>
          eb.or([
            eb('p.org_id', 'is', null),
            eb('p.next_at', '<=', now),
            eb('p.catalog_hash', '<>', catalog.hash),
            eb('p.account_updated_at', 'is distinct from', eb.ref('a.updated_at')),
          ]),
        )
        .orderBy(sql`p.next_at asc nulls first`)
        .orderBy('a.org_id')
        .limit(limit)
        .execute(),
    ),
  );
  return rows.map((row) => row.org_id);
}

export type SendPlanOutcome =
  | { outcome: 'nothing' }
  | { outcome: 'taken' | 'behind'; plan: string; version: number; unknownFeatures: string[] }
  | { outcome: 'failed'; plan: string; version: number; reason: string };

/**
 * Sends the organization's tier to AUTH and records the answer. `behind` says AUTH holds a newer
 * version than Voice knew of, as after Voice's database was restored: the next run sends one past it.
 */
export async function sendPlan(
  deps: { db: Kysely<VoiceDatabase>; planRoles: PlanRoles; catalog: Catalog; now: () => Date },
  orgId: OrgId,
): Promise<SendPlanOutcome> {
  if (!deps.planRoles.configured) return { outcome: 'nothing' };
  const role = await prepare(deps, orgId);
  if (role === null) return { outcome: 'nothing' };
  const sent = { plan: `${role.plan.key}@${role.plan.version}`, version: role.version };

  let answer: Awaited<ReturnType<PlanRoles['set']>>;
  try {
    answer = await deps.planRoles.set(orgId, role);
  } catch (error) {
    if (!(error instanceof PlanRoleError)) throw error;
    await failed(deps, orgId, role.version, error.reason, PLAN_RETRY_MS);
    return { outcome: 'failed', ...sent, reason: error.reason };
  }
  if (!answer.known) {
    await failed(deps, orgId, role.version, UNKNOWN_ORGANIZATION, PLAN_UNKNOWN_RETRY_MS);
    return { outcome: 'failed', ...sent, reason: UNKNOWN_ORGANIZATION };
  }
  const { unknownFeatures } = answer;
  if (answer.version > role.version) {
    await record(deps.db, orgId, role.version, { version: answer.version + 1, accepted_at: null, next_at: deps.now() });
    return { outcome: 'behind', ...sent, unknownFeatures };
  }
  await record(deps.db, orgId, role.version, {
    accepted_at: deps.now(),
    attempts: 0,
    last_error: unknownFeatures.length > 0 ? UNKNOWN_FEATURES : null,
    next_at: nextLook(role, deps.now()),
  });
  return { outcome: 'taken', ...sent, unknownFeatures };
}

/** The version to send now, written down before it leaves; null for an organization with no account. */
async function prepare(
  deps: { db: Kysely<VoiceDatabase>; catalog: Catalog; now: () => Date },
  orgId: OrgId,
): Promise<PlanRole | null> {
  const now = deps.now();
  return withOrg(deps.db, orgId, (tx) =>
    scoped(tx, async (trx) => {
      const row = await selectAccount(trx, orgId, true);
      if (row === undefined) return null;
      const account = parseAccount(row);
      const wanted = planRoleOf(account, await termsAt(trx, deps.catalog, account, now), now);
      const known = await trx
        .selectFrom('billing.plan_pushes')
        .selectAll()
        .where('org_id', '=', orgId)
        .executeTakeFirst();
      const same =
        known !== undefined &&
        // AUTH takes a tier's features again only with a newer version; it may know them all by now.
        !(known.accepted_at !== null && known.last_error === UNKNOWN_FEATURES) &&
        known.plan_key === wanted.plan.key &&
        known.plan_version === wanted.plan.version &&
        known.plan_name === wanted.plan.name &&
        known.features.join() === wanted.plan.features.join() &&
        (known.ends_at?.getTime() ?? null) === (wanted.endsAt?.getTime() ?? null);
      const version = same ? Number(known.version) : Math.max(Number(known?.version ?? 0) + 1, now.getTime());
      const values = {
        version,
        plan_key: wanted.plan.key,
        plan_version: wanted.plan.version,
        plan_name: wanted.plan.name,
        features: [...wanted.plan.features],
        ends_at: wanted.endsAt,
        // Until the answer is written down, as if it never came.
        next_at: new Date(now.getTime() + PLAN_RETRY_MS),
        // As the database has it: a Date would drop its microseconds.
        account_updated_at: sql<Date>`(SELECT a.updated_at FROM billing.accounts a WHERE a.org_id = ${orgId})`,
        catalog_hash: deps.catalog.hash,
        ...(same ? {} : { accepted_at: null, attempts: 0, last_error: null }),
      };
      await trx
        .insertInto('billing.plan_pushes')
        .values({ org_id: orgId, ...values })
        .onConflict((oc) => oc.column('org_id').doUpdateSet(values))
        .execute();
      return { version, ...wanted };
    }),
  );
}

/** A day from now, or when the tier runs out if that is sooner. */
function nextLook(role: PlanRole, now: Date): Date {
  const daily = now.getTime() + PLAN_RESEND_MS;
  return new Date(role.endsAt === null ? daily : Math.min(daily, role.endsAt.getTime()));
}

async function failed(
  deps: { db: Kysely<VoiceDatabase>; now: () => Date },
  orgId: OrgId,
  version: number,
  reason: string,
  retryMs: number,
): Promise<void> {
  await record(deps.db, orgId, version, {
    attempts: sql<number>`attempts + 1`,
    last_error: reason.slice(0, 200),
    next_at: new Date(deps.now().getTime() + retryMs),
  });
}

/** Writes what came of sending `version`; nothing when a newer one was prepared since. */
async function record(
  db: Kysely<VoiceDatabase>,
  orgId: OrgId,
  version: number,
  values: {
    version?: number;
    accepted_at?: Date | null;
    attempts?: number | ReturnType<typeof sql<number>>;
    last_error?: string | null;
    next_at: Date;
  },
): Promise<void> {
  await withOrg(db, orgId, (tx) =>
    scoped(tx, (trx) =>
      trx
        .updateTable('billing.plan_pushes')
        .set(values)
        .where('org_id', '=', orgId)
        .where('version', '=', String(version))
        .execute(),
    ),
  );
}

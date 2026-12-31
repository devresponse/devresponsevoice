// The kit organization sync (design 6.4): every KIT_SYNC.ORG_SYNC_INTERVAL_MS, each organization with
// Voice enabled is read from the kit. An answer copies its name, sets `kit_synced_at`, and when the
// status changed sets `kit_status` and `kit_status_at`. It fails safe: only an explicit `suspended` or
// `deleted` (or `active` again) changes the status. A timeout, an error, a 404 (an ID the kit never
// had), a malformed answer or a missing setting changes nothing but the log, and after
// KIT_SYNC.ORG_SYNC_ALERT_AFTER_MS without a good read the operator is alerted: an error log line with
// a fixed message, which W1-OPS's alert rules watch. Either suspension column suspends the
// organization in Voice (contracts Q255).

import { KIT_SYNC, type OrgId } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { core } from './db.ts';
import type { KitPlatformClient } from './kit-client.ts';
import { KitLookupError } from './kit-http.ts';

/** The operator's alert, watched by W1-OPS's rules. Never change its wording without theirs. */
export const ORG_SYNC_ALERT = 'organization sync has had no good read from the kit for 30 minutes';
/** Organizations read from the kit at once. */
export const ORG_SYNC_CONCURRENCY = 4;
/** The most organizations one run reads: more than fit in its time, and few enough to hold in memory. */
export const ORG_SYNC_PER_RUN = 50_000;
/** How long a run starts new reads. The job's own limit is later, so a run ends by itself and says what it did. */
export const ORG_SYNC_RUN_MS = KIT_SYNC.ORG_SYNC_INTERVAL_MS * 0.7;

export type OrgSyncOutcome = 'unchanged' | 'renamed' | 'status_changed' | 'failed';

export interface OrgSyncDeps {
  db: Kysely<VoiceDatabase>;
  kit: KitPlatformClient;
  logger: Logger;
  now: () => Date;
}

interface SyncRow {
  id: string;
  name: string;
  kit_status: 'active' | 'suspended' | 'deleted';
  kit_synced_at: Date | null;
  created_at: Date;
}

/** Reads one organization from the kit and applies an explicit answer. Never throws for a failed read. */
export async function syncOrganization(deps: OrgSyncDeps, row: SyncRow): Promise<OrgSyncOutcome> {
  let failure: { reason: string; status: number | null } | null = null;
  try {
    const answer = await deps.kit.organization(row.id);
    if (answer.found) {
      const organization = answer.value;
      const now = deps.now();
      const statusChanged = organization.status !== row.kit_status;
      await withPlatform(deps.db, (tx) =>
        core(tx, (db) =>
          db
            .updateTable('core.orgs')
            .set({
              name: organization.name,
              kit_synced_at: now,
              ...(statusChanged ? { kit_status: organization.status, kit_status_at: now } : {}),
            })
            .where('id', '=', row.id)
            .execute(),
        ),
      );
      if (statusChanged) {
        deps.logger.warn('organization status changed in the kit', {
          org_id: row.id,
          from: row.kit_status,
          to: organization.status,
        });
        return 'status_changed';
      }
      return organization.name === row.name ? 'unchanged' : 'renamed';
    }
    // 6.4: a 404 is never a deletion. The kit answers `deleted` from its own record of one.
    failure = { reason: 'not_found', status: 404 };
  } catch (error) {
    failure =
      error instanceof KitLookupError
        ? { reason: error.reason, status: error.status }
        : { reason: 'error', status: null };
    if (!(error instanceof KitLookupError)) {
      deps.logger.error('organization sync failed unexpectedly', {
        org_id: row.id,
        error: error instanceof Error ? (error.stack ?? error.message) : String(error),
      });
    }
  }
  const lastGood = (row.kit_synced_at ?? row.created_at).getTime();
  const sinceMs = deps.now().getTime() - lastGood;
  deps.logger.warn('organization sync could not read the kit', {
    org_id: row.id,
    reason: failure.reason,
    status: failure.status,
  });
  if (sinceMs >= KIT_SYNC.ORG_SYNC_ALERT_AFTER_MS) {
    deps.logger.error(ORG_SYNC_ALERT, {
      alert: 'org_sync',
      org_id: row.id,
      reason: failure.reason,
      last_good_read_at: row.kit_synced_at?.toISOString() ?? null,
    });
  }
  return 'failed';
}

/**
 * Reads the organizations with Voice enabled, the one read longest ago first, and resolves with each one's
 * outcome. When there are more than a run has time for, the next run goes on with the others, so each has
 * its turn and none waits for ever.
 */
export async function syncOrganizations(deps: OrgSyncDeps): Promise<Map<OrgId, OrgSyncOutcome>> {
  const stopAt = deps.now().getTime() + ORG_SYNC_RUN_MS;
  const rows = await withPlatform(deps.db, (tx) =>
    core(tx, (db) =>
      db
        .selectFrom('core.orgs')
        .select(['id', 'name', 'kit_status', 'kit_synced_at', 'created_at'])
        .orderBy('kit_synced_at', (order) => order.asc().nullsFirst())
        .orderBy('id')
        .limit(ORG_SYNC_PER_RUN)
        .execute(),
    ),
  );
  const outcomes = new Map<OrgId, OrgSyncOutcome>();
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < rows.length && deps.now().getTime() < stopAt) {
      const row = rows[next] as SyncRow;
      next += 1;
      outcomes.set(row.id, await syncOrganization(deps, row));
    }
  };
  await Promise.all(Array.from({ length: Math.min(ORG_SYNC_CONCURRENCY, rows.length) }, worker));
  return outcomes;
}

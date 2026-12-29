// One pass of the map sync over every account (docs/briefs/QUESTIONS.md Q24, Q25): an account whose
// safety net isn't deployed, or runs code older than this build's, gets a deployment job; every account
// that has its Sync service gets its trunks pointed at its URL and its map pushed. One account's
// failure is logged and leaves the others to run.

import { inModule, reportDeadMansSwitch, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { accountRow, accountsInUse, pointTrunks } from './accounts.ts';
import type { SafetyNetDeps } from './deps.ts';
import { functionHash } from './function.ts';
import { syncMap } from './map-sync.ts';

export interface MapSyncPass {
  accounts: number;
  deploysRequested: string[];
  failed: string[];
}

export async function mapSyncPass(
  deps: SafetyNetDeps,
  requestDeploy: (credentialId: string) => Promise<void>,
): Promise<MapSyncPass> {
  const result: MapSyncPass = { accounts: 0, deploysRequested: [], failed: [] };
  const inUse = await accountsInUse(deps);
  for (const credentialId of inUse) {
    result.accounts++;
    try {
      const row = await accountRow(deps, credentialId);
      if (row === null || row.deployed_at === null || row.function_hash !== functionHash) {
        await requestDeploy(credentialId);
        result.deploysRequested.push(credentialId);
      }
      if (row === null || row.sync_service_sid === null) continue;
      if (row.url !== null) await pointTrunks(deps, row);
      await syncMap(deps, row);
    } catch (error) {
      result.failed.push(credentialId);
      deps.logger.error('safety-net map sync failed for an account', { credential_id: credentialId, error });
    }
  }
  // The ops module's ops.dead_mans_switches, through ops.report_switch in a platform transaction of its
  // own as the ops module (packages/db switches.ts).
  const age = await oldestMapAgeMs(deps.db, inUse);
  if (age !== null) await reportDeadMansSwitch(deps.db, 'safety_net_map', age);
  return result;
}

/**
 * The age of the oldest map among the accounts in use, by the database's clock (13.4; contracts
 * DEAD_MANS_SWITCHES `safety_net_map`): from `map_checked_at`, or from `created_at` for an account
 * never confirmed. An account in use with no row yet was found this minute and counts as 0. Never
 * throws: a failed read gives null and reports nothing, so the switch goes stale and pages.
 */
export async function oldestMapAgeMs(db: Kysely<VoiceDatabase>, accounts: readonly string[]): Promise<number | null> {
  if (accounts.length === 0) return 0;
  try {
    const row = await withPlatform(db, (tx) =>
      inModule(tx, 'calls', (trx) =>
        sql<{ age_ms: string | null }>`
          select max(greatest(0, extract(epoch from clock_timestamp() - coalesce(map_checked_at, created_at)) * 1000))::bigint as age_ms
            from calls.safety_net_accounts
           where credential_id = any(${[...accounts]}::text[])`.execute(trx),
      ),
    );
    return Number(row.rows[0]?.age_ms ?? 0);
  } catch {
    return null;
  }
}

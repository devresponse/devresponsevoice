// One pass of the map sync over every account (docs/briefs/QUESTIONS.md Q24, Q25): an account whose
// safety net isn't deployed, or runs code older than this build's, gets a deployment job; every account
// that has its Sync service gets its trunks pointed at its URL and its map pushed. One account's
// failure is logged and leaves the others to run.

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
  for (const credentialId of await accountsInUse(deps)) {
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
  return result;
}

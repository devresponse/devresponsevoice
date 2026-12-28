// The nightly purge of voicemail recordings (docs/briefs/W1-SAFE.md "Retention"; design 12): each
// organization's recordings older than its `recording_retention_days` (RETENTION_DEFAULTS when null)
// are deleted from every store that may hold them (contracts storesThatMayHold, Q268), then
// `recording_key` is set to null. A store that fails keeps the key, so the next night tries again, as
// W1-API's purge does for calls' recordings. The message stays. Ages count from `received_at`.

import { RETENTION_DEFAULTS, storesThatMayHold } from '@devresponse/voice-contracts';
import { platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import type { SafetyNetDeps } from './deps.ts';
import type { SafetyNetTables } from './tables.ts';

const DAY_MS = 86_400_000;
/** Rows handled per statement. */
export const PURGE_BATCH = 500;

type Db = Kysely<SafetyNetTables & VoiceDatabase>;

function tables(tx: Parameters<typeof platformDb>[0]): Db {
  return platformDb<SafetyNetTables & VoiceDatabase>(tx) as unknown as Db;
}

export interface PurgeCounts {
  recordings: number;
  kept: number;
}

/** Deletes one object from every store that may hold it; returns the IDs of the stores that failed. */
async function deleteEverywhere(deps: SafetyNetDeps, key: string): Promise<string[]> {
  const failed: string[] = [];
  for (const { id, adapter } of storesThatMayHold(deps.adapters)) {
    try {
      await adapter.delete(key);
    } catch (error) {
      failed.push(id);
      deps.logger.warn('a store could not delete a voicemail recording', { store: id, error });
    }
  }
  return failed;
}

export async function purgeVoicemailRecordings(deps: SafetyNetDeps): Promise<PurgeCounts> {
  const counts: PurgeCounts = { recordings: 0, kept: 0 };
  const orgs = await withPlatform(deps.db, (tx) =>
    tables(tx).selectFrom('orgs').select(['id', 'recording_retention_days']).orderBy('id').execute(),
  );
  for (const org of orgs) {
    const before = new Date(
      deps.now().getTime() - (org.recording_retention_days ?? RETENTION_DEFAULTS.RECORDINGS_DAYS) * DAY_MS,
    );
    // Keyset paging: rows a store couldn't delete stay behind the cursor until the next night.
    let after = '';
    let kept = 0;
    for (;;) {
      const batch = await withPlatform(deps.db, (tx) =>
        tables(tx)
          .selectFrom('safety_net_voicemails')
          .select(['id', 'recording_key'])
          .where('org_id', '=', org.id)
          .where('recording_key', 'is not', null)
          .where('received_at', '<', before)
          .where('id', '>', after)
          .orderBy('id')
          .limit(PURGE_BATCH)
          .execute(),
      );
      if (batch.length === 0) break;
      after = batch[batch.length - 1]?.id ?? after;
      const done: string[] = [];
      for (const voicemail of batch) {
        const failed = await deleteEverywhere(deps, voicemail.recording_key as string);
        if (failed.length === 0) done.push(voicemail.id);
        else kept++;
      }
      if (done.length > 0) {
        await withPlatform(deps.db, (tx) =>
          tables(tx)
            .updateTable('safety_net_voicemails')
            .set({ recording_key: null })
            .where('org_id', '=', org.id)
            .where('id', 'in', done)
            .execute(),
        );
      }
      counts.recordings += done.length;
    }
    counts.kept += kept;
  }
  if (counts.kept > 0) {
    deps.logger.error('voicemail purge left recordings a store could not delete: they are tried again tomorrow', {
      kept: counts.kept,
    });
  }
  if (counts.recordings > 0) deps.logger.info('voicemail recordings purged', { recordings: counts.recordings });
  return counts;
}

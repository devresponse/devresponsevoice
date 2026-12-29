// The nightly purge of voicemail recordings (docs/briefs/W1-SAFE.md "Retention"; design 12): each
// organization's safety-net recordings (`calls.voicemails`, source `safety_net`) older than its
// `calls.org_settings.recording_retention_days` (RETENTION_DEFAULTS when null or no row)
// are deleted from every store that may hold them (contracts storesThatMayHold, Q268), then
// `recording_key` is set to null. A store that fails keeps the key, so the next night tries again, as
// W1-API's purge does for calls' recordings. The message stays. Ages count from `received_at`.

import { RETENTION_DEFAULTS, storesThatMayHold } from '@devresponse/voice-contracts';
import { asCalls } from './accounts.ts';
import type { SafetyNetDeps } from './deps.ts';
import { SAFETY_NET_SOURCE } from './tables.ts';

const DAY_MS = 86_400_000;
/** Rows handled per statement. */
export const PURGE_BATCH = 500;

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
  // Every organization with a safety-net recording still stored, with its setting when it has one.
  const orgs = await asCalls(deps, (trx) =>
    trx
      .selectFrom('calls.voicemails as v')
      .leftJoin('calls.org_settings as s', 's.org_id', 'v.org_id')
      .select(['v.org_id as id', 's.recording_retention_days'])
      .where('v.source', '=', SAFETY_NET_SOURCE)
      .where('v.recording_key', 'is not', null)
      .distinct()
      .orderBy('v.org_id')
      .execute(),
  );
  for (const org of orgs) {
    const before = new Date(
      deps.now().getTime() - (org.recording_retention_days ?? RETENTION_DEFAULTS.RECORDINGS_DAYS) * DAY_MS,
    );
    // Keyset paging: rows a store couldn't delete stay behind the cursor until the next night.
    let after = '';
    let kept = 0;
    for (;;) {
      const batch = await asCalls(deps, (trx) =>
        trx
          .selectFrom('calls.voicemails')
          .select(['id', 'recording_key'])
          .where('org_id', '=', org.id)
          .where('source', '=', SAFETY_NET_SOURCE)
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
        await asCalls(deps, (trx) =>
          trx
            .updateTable('calls.voicemails')
            .set({ recording_key: null })
            .where('org_id', '=', org.id)
            .where('source', '=', SAFETY_NET_SOURCE)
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

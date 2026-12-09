// The map sync (design 9.1; docs/briefs/QUESTIONS.md Q25; 13.4 "the safety-net map sync"): every
// minute, each account's map is worked out from the database and only the items that changed since
// the last push are written to its Sync map. Once a day every item is written again and any item
// Voice didn't write is removed, so a map changed at Twilio by hand is put back. `map_checked_at`
// records when the account's map was last confirmed, for W1-OPS's dead man's switch.

import { createHash } from 'node:crypto';
import { platformDb, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { type AccountRow, accountClient, CARRIER, saveAccountRow, twilioCredential } from './accounts.ts';
import type { SafetyNetDeps } from './deps.ts';
import { SYNC_NAMES } from './function.ts';
import { mapItemFor, type SafetyNetMapItem } from './map.ts';
import type { SafetyNetTables } from './tables.ts';

const DAY_MS = 86_400_000;

type Db = Kysely<SafetyNetTables & VoiceDatabase>;

export interface MapSyncResult {
  written: number;
  removed: number;
  full: boolean;
}

export function itemHash(item: SafetyNetMapItem): string {
  return createHash('sha256')
    .update(JSON.stringify([item.mode, item.backup, item.language]))
    .digest('hex');
}

/** The map the account should hold: every number it holds at the carrier, with its organization's settings. */
export async function desiredMap(
  deps: Pick<SafetyNetDeps, 'db'>,
  credentialId: string,
): Promise<Map<string, SafetyNetMapItem>> {
  const rows = await withPlatform(deps.db, (tx) =>
    (platformDb<SafetyNetTables & VoiceDatabase>(tx) as unknown as Db)
      .selectFrom('phone_numbers as p')
      .innerJoin('orgs as o', 'o.id', 'p.org_id')
      .select(['p.e164', 'o.safety_net_mode', 'o.backup_number', 'o.locale'])
      .where('p.carrier', '=', CARRIER)
      .where('p.credential_id', '=', credentialId)
      .orderBy('p.e164')
      .execute(),
  );
  return new Map(rows.map((row) => [row.e164, mapItemFor(row)]));
}

/**
 * Pushes one account's map. An item that fails to write keeps its old hash, so the next minute tries it
 * again; any failure is thrown after the rest is written, and `map_checked_at` moves only when every
 * item is confirmed.
 */
export async function syncMap(deps: SafetyNetDeps, account: AccountRow): Promise<MapSyncResult> {
  const syncSid = account.sync_service_sid;
  if (syncSid === null) throw new Error(`the safety net in ${account.credential_id} has no Sync service yet`);
  const now = deps.now();
  const full = account.map_rewritten_at === null || now.getTime() - account.map_rewritten_at.getTime() >= DAY_MS;
  const wanted = await desiredMap(deps, account.credential_id);
  const pushed: Record<string, string> = { ...account.map_item_hashes };
  const twilio = accountClient(deps, await twilioCredential(deps, account.credential_id));

  const toRemove = new Set(Object.keys(pushed).filter((number) => !wanted.has(number)));
  if (full) {
    for (const key of await twilio.listMapKeys(syncSid, SYNC_NAMES.map)) if (!wanted.has(key)) toRemove.add(key);
  }

  let written = 0;
  let removed = 0;
  let failure: unknown = null;
  for (const [number, item] of wanted) {
    const hash = itemHash(item);
    if (!full && pushed[number] === hash) continue;
    try {
      await twilio.putMapItem(syncSid, SYNC_NAMES.map, number, item);
      pushed[number] = hash;
      written++;
    } catch (error) {
      failure ??= error;
    }
  }
  for (const number of toRemove) {
    try {
      await twilio.deleteMapItem(syncSid, SYNC_NAMES.map, number);
      delete pushed[number];
      removed++;
    } catch (error) {
      failure ??= error;
    }
  }

  await saveAccountRow(deps, account.credential_id, {
    map_item_hashes: JSON.stringify(pushed),
    ...(failure === null ? { map_checked_at: now, ...(full ? { map_rewritten_at: now } : {}) } : {}),
  });
  if (failure !== null) throw failure;
  if (written > 0 || removed > 0) {
    deps.logger.info('safety-net map pushed', { credential_id: account.credential_id, written, removed, full });
  }
  return { written, removed, full };
}

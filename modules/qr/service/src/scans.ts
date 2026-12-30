// A scan (design 22.2): where a printed code leads now, and one more in its count for the day. It keeps
// nothing about who scanned: no address, device or cookie.

import type { OrgId } from '@devresponse/voice-contracts';
import { type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import { type Kysely, sql } from 'kysely';
import { destination } from './codes.ts';
import { scoped } from './scope.ts';

export interface Scanned {
  orgId: OrgId;
  codeId: string;
  opens: string;
}

/**
 * The code with this slug, looked up as the platform to find its organization. Null when it leads nowhere:
 * there is none, it is off or deleted, its organization is suspended or deleted, or it has no public
 * business page. Whoever scans isn't told which.
 */
export async function findScanned(db: Kysely<VoiceDatabase>, slug: string): Promise<Scanned | null> {
  const row = await withPlatform(db, (tx) =>
    scoped(tx, (trx) =>
      trx
        .selectFrom('qr.codes as c')
        .innerJoin('core.orgs as o', 'o.id', 'c.org_id')
        .leftJoin('qr.org_settings as s', 's.org_id', 'c.org_id')
        .select(['c.id', 'c.org_id', 'c.target', 'c.target_url', 's.profile_url'])
        .where('c.slug', '=', slug)
        .where('c.enabled', '=', true)
        .where('c.deleted_at', 'is', null)
        .where('o.kit_status', '=', 'active')
        .where('o.operator_suspended_at', 'is', null)
        .executeTakeFirst(),
    ),
  );
  const opens = row === undefined ? null : destination(row);
  return row === undefined || opens === null ? null : { orgId: row.org_id as OrgId, codeId: row.id, opens };
}

export async function countScan(db: Kysely<VoiceDatabase>, scanned: Scanned, now: Date): Promise<void> {
  await withOrg(db, scanned.orgId, (tx) =>
    scoped(tx, (trx) =>
      sql`
        INSERT INTO qr.scan_days AS d (org_id, code_id, day, scans, last_at)
        SELECT id, ${scanned.codeId}, (${now}::timestamptz AT TIME ZONE timezone)::date, 1, ${now}::timestamptz
          FROM core.orgs WHERE id = ${scanned.orgId}
        ON CONFLICT (org_id, code_id, day)
          DO UPDATE SET scans = d.scans + 1, last_at = greatest(d.last_at, excluded.last_at)`.execute(trx),
    ),
  );
}

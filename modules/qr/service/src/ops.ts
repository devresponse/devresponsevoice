// What an operator does about a printed code somebody reports (design 22.3): finds whose it is, and
// blocks it. Its organization can change the code, but not lift the block.

import { DomainError, QR_SLUG } from '@devresponse/voice-contracts';
import { type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { destination, scanUrl } from './codes.ts';
import { scoped } from './scope.ts';

/** The code with this slug, also a deleted one; blocked or let go first when `block` says so. */
export async function operatorCode(
  db: Kysely<VoiceDatabase>,
  typed: string,
  origin: string,
  block?: { blocked: boolean; now: Date },
) {
  const slug = typed.toLowerCase();
  const row = !QR_SLUG.test(slug)
    ? undefined
    : await withPlatform(db, (tx) =>
        scoped(tx, async (trx) => {
          if (block !== undefined) {
            await trx
              .updateTable('qr.codes')
              .set({ blocked_at: block.blocked ? block.now : null })
              .where('slug', '=', slug)
              // Blocking it again keeps when it was blocked first.
              .where('blocked_at', block.blocked ? 'is' : 'is not', null)
              .execute();
          }
          return trx
            .selectFrom('qr.codes as c')
            .leftJoin('qr.org_settings as s', 's.org_id', 'c.org_id')
            .selectAll('c')
            .select('s.profile_url')
            .where('c.slug', '=', slug)
            .executeTakeFirst();
        }),
      );
  if (row === undefined) throw new DomainError('not_found', 'No QR code with that address.');
  return {
    id: row.id,
    org_id: row.org_id,
    name: row.name,
    scan_url: scanUrl(row, origin),
    opens_url: destination(row),
    enabled: row.enabled,
    blocked_at: row.blocked_at?.toISOString() ?? null,
    deleted_at: row.deleted_at?.toISOString() ?? null,
    created_at: row.created_at.toISOString(),
  };
}

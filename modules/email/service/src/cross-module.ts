// The email module's reads outside its own schema that no contracts interface offers (port brief rule
// 3, kind b): each a small function that enters the other module with a nested inModule, in the
// caller's transaction. Reading `core` needs none of this: every module reads it as itself.
//
// - calls.org_settings: the organization's transcript retention, which its mail follows (12
//   "Retention"), as knowledge's unanswered questions do.

import { type AnyTransaction, inModule } from '@devresponse/voice-db';

/**
 * The organization's transcript retention in days (`calls.org_settings.transcript_retention_days`),
 * null when it keeps the default, read as the calls module.
 */
export async function transcriptRetentionDays(tx: AnyTransaction, orgId: string): Promise<number | null> {
  const row = await inModule(tx, 'calls', (trx) =>
    trx
      .selectFrom('calls.org_settings')
      .select('transcript_retention_days')
      .where('org_id', '=', orgId)
      .executeTakeFirst(),
  );
  return row?.transcript_retention_days ?? null;
}

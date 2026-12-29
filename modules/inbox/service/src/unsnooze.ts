// Reopening snoozed conversations whose time has come (job inbox.unsnooze). Runs as the inbox's
// platform role over every organization, in batches; each reopened conversation emits
// inbox.conversation.updated.v1 (changed: status, snoozed_until; changed_by null) in the same
// transaction as the change.

import { inModule, type VoiceDatabase, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import { type ConversationRow, emitConversationUpdated } from './events.ts';

export const UNSNOOZE_BATCH = 500;

/** Reopens every conversation snoozed until `now` or before. Answers how many. */
export async function unsnoozeDue(db: Kysely<VoiceDatabase>, now: Date): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await withPlatform(db, (tx) =>
      inModule(tx, 'inbox', async (trx) => {
        const rows = (await trx
          .updateTable('inbox.conversations')
          .set({
            status: 'open',
            snoozed_until: null,
            status_changed_at: now,
          })
          .where('id', 'in', (eb) =>
            eb
              .selectFrom('inbox.conversations')
              .select('id')
              .where('status', '=', 'snoozed')
              .where('snoozed_until', '<=', now)
              .orderBy('snoozed_until')
              .limit(UNSNOOZE_BATCH)
              .forUpdate()
              .skipLocked(),
          )
          .returningAll()
          .execute()) as ConversationRow[];
        for (const row of rows) {
          await emitConversationUpdated(tx, row, { by: null, fields: ['status', 'snoozed_until'], at: now });
        }
        return rows.length;
      }),
    );
    total += n;
    if (n < UNSNOOZE_BATCH) return total;
  }
}

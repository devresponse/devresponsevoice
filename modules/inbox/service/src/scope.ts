// Running the inbox module's queries (db/README.md, "Rules"; packages/db transactions.ts): every query
// runs inside `inModule(tx, 'inbox', …)`, as voice_inbox in an organization's transaction and as
// voice_inbox_platform in a platform one, so it reaches only the inbox schema and reads core.

import { newPrefixedId } from '@devresponse/voice-core';
import { type AllTables, type AnyTransaction, inModule } from '@devresponse/voice-db';
import type { Transaction } from 'kysely';

export type InboxTrx = Transaction<AllTables>;

/** Runs `work` as the inbox module in `tx`. Calls nest, so a helper may call another that enters inbox too. */
export function scoped<T>(tx: AnyTransaction, work: (trx: InboxTrx) => Promise<T>): Promise<T> {
  return inModule<T, AllTables>(tx, 'inbox', work);
}

/** The inbox's own ID prefixes (core's ID_PREFIXES lists none of these). */
export const INBOX_ID_PREFIXES = {
  conversation: 'icv',
  item: 'itm',
  note: 'note',
  label: 'lbl',
  view: 'view',
  reply: 'irp',
  rebuild: 'irb',
} as const;

export function inboxId(kind: keyof typeof INBOX_ID_PREFIXES, now?: number): string {
  return newPrefixedId(INBOX_ID_PREFIXES[kind], now);
}

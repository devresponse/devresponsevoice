// Running the chat module's queries (db/README.md, "Rules"; packages/db transactions.ts): every query
// runs inside `inModule(tx, 'chat', …)`, as voice_chat in an organization's transaction and as
// voice_chat_platform in a platform one, so it reaches only the chat schema and reads core.

import { type AnyTransaction, inModule } from '@devresponse/voice-db';
import type { Transaction } from 'kysely';
import type { ChatDb } from './tables.ts';

export type ChatTrx = Transaction<ChatDb>;

/** Runs `work` as the chat module in `tx`. Calls nest, so a helper may call another that enters chat too. */
export function scoped<T>(tx: AnyTransaction, work: (trx: ChatTrx) => Promise<T>): Promise<T> {
  return inModule<T, ChatDb>(tx, 'chat', work);
}

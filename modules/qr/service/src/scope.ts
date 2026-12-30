// Running the QR module's queries (db/README.md, "Rules"): every query runs inside
// `inModule(tx, 'qr', …)`, so it reaches only the qr schema and reads core.

import { type AnyTransaction, inModule } from '@devresponse/voice-db';
import type { Transaction } from 'kysely';
import type { QrDb } from './tables.ts';

export type QrTrx = Transaction<QrDb>;

export function scoped<T>(tx: AnyTransaction, work: (trx: QrTrx) => Promise<T>): Promise<T> {
  return inModule(tx, 'qr', work);
}

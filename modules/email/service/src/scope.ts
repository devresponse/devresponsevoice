// Running the email module's queries (db/README.md, "Rules"; packages/db transactions.ts): every query
// runs inside `inModule(tx, 'email', …)`, as voice_email in an organization's transaction and as
// voice_email_platform in a platform one, so it reaches only the email schema and reads core.

import { type AnyTransaction, inModule, type ModuleTables } from '@devresponse/voice-db';
import type { Transaction } from 'kysely';

/** The email module's own tables and the core tables it reads (every module may read core). */
export type EmailDb = Pick<
  ModuleTables<'email'>,
  | 'email.mailboxes'
  | 'email.threads'
  | 'email.messages'
  | 'email.attachments'
  | 'email.suppressions'
  | 'email.outbox'
  | 'core.orgs'
  | 'core.contacts'
  | 'core.contact_identities'
>;

export type EmailTrx = Transaction<EmailDb>;

/** Runs `work` as the email module in `tx`. Calls nest, so a helper may call another that enters email too. */
export function scoped<T>(tx: AnyTransaction, work: (trx: EmailTrx) => Promise<T>): Promise<T> {
  return inModule(tx, 'email', work);
}

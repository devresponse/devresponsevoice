// The per-contact cap on texted codes (CALLER_VERIFICATION.TEXT_CODES_PER_CONTACT; review item 35).
// The sms module sends a code at once, inside the caller's transaction (verification.ts), so a row
// written in that transaction would go with a rollback (a refused write after the send, the tool's
// own transaction failing), while the text has already gone: the cap could then be passed by asking
// again. Each text about to go out is therefore recorded in a transaction of its own, committed before
// the send, and counts toward the cap whether the send then succeeds, fails or is rolled back (a
// carrier that times out may still deliver). The row holds no code: only who, which call and when.

import type { OrgId } from '@devresponse/voice-contracts';
import { inModule, type VoiceDatabase, withOrg } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';

export interface CodeTexted {
  contactId: string;
  callId: string;
  at: Date;
}

export interface VerificationCodeCap {
  /** Records a code about to be texted, committed on its own, whatever the caller's transaction does. */
  recordTexted(orgId: OrgId, entry: CodeTexted): Promise<void>;
}

/**
 * The cap's record in `calls.verification_codes`, written in its own organization transaction. It
 * takes a second connection while the caller's transaction holds one, so the pool needs room for
 * both (DATABASE_POOL_MAX is at least 2).
 */
export function postgresCodeCap(db: Kysely<VoiceDatabase>): VerificationCodeCap {
  return {
    async recordTexted(orgId, entry) {
      await withOrg(db, orgId, (tx) =>
        inModule(tx, 'calls', (trx) =>
          trx
            .insertInto('calls.verification_codes')
            .values({ org_id: orgId, contact_id: entry.contactId, call_id: entry.callId, sent_at: entry.at })
            .execute(),
        ),
      );
    },
  };
}

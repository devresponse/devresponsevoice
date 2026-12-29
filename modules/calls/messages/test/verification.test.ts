// PostgresCallerVerification against the CallerVerification contract suite (W1-APPT; 10.3
// verifyCaller, 10.2 keypad, IN-5, OUT-6; contracts Q21, Q131, Q134, Q239) on Postgres 18, each call
// in its own transaction. Codes go out through the harness's stub carrier (helpers.ts TextingWorld),
// bound to the credential of the account that holds the organization's number.

import { referenceNumberGuard } from '@devresponse/voice-contracts/fakes';
import { callerVerificationContract } from '@devresponse/voice-contracts/suites';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { PostgresCallerVerification } from '../src/verification.ts';
import { clearMessages, harness, TEST_PIN_LOG2_N, verificationDriver } from './helpers.ts';

const database = useTestDatabase();
const ATTEMPTS = 3;

callerVerificationContract('PostgresCallerVerification', {
  attemptsPerCall: ATTEMPTS,
  create: async () => {
    await database.ready();
    await clearMessages(database);
    const h = harness({ db: database.db });
    const verification = new PostgresCallerVerification({
      deps: h.deps,
      numberGuard: referenceNumberGuard,
      attemptsPerCall: ATTEMPTS,
      pinHashLog2N: TEST_PIN_LOG2_N,
    });
    return { subject: verification, driver: verificationDriver(database, h, verification) };
  },
});

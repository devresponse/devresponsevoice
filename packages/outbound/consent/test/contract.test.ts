// PostgresConsentService against the ConsentService contract suite (W2-CONS; L-1, L-2, L-6; 11.2,
// 11.3; contracts Q19, Q125, Q161, Q162, Q233) on Postgres 18, every feature on: `contacts` (the
// do-not-call list survives a contact's deletion), `stored-rows` (no number is stored) and
// `key-rotation` (lookups survive a new HMAC key).

import { consentServiceContract } from '@devresponse/voice-contracts/suites';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { clearConsent, consentDriver, harness } from './helpers.ts';

const database = useTestDatabase();

consentServiceContract('PostgresConsentService', {
  create: async () => {
    await database.ready();
    await clearConsent(database);
    const h = harness();
    return { subject: h.consent, driver: consentDriver(database, h) };
  },
});

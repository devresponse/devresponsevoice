// BillingLimitsService against the BillingLimits contract suite (W1-LIM; 14.4, 14.5) on Postgres 18,
// with each call in its own transaction, as the suite's concurrent reservations need (contracts
// Q117, Q127). No job rolls a seeded cycle over here: the suite calls rollCycle itself (Q236).

import { billingLimitsContract } from '@devresponse/voice-contracts/suites';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { clearLimits, driverFor, harness } from './helpers.ts';

const database = useTestDatabase();

billingLimitsContract('BillingLimitsService on Postgres', {
  create: async () => {
    await database.ready();
    await clearLimits(database);
    const h = harness();
    return { subject: h.limits, driver: driverFor(database, h) };
  },
});

// The suite reads the Free allowance from the subject, so another Free plan passes it too.
billingLimitsContract('BillingLimitsService on Postgres with a 60-minute Free plan', {
  create: async () => {
    await database.ready();
    await clearLimits(database);
    const h = harness({
      freePlan: { voiceMinutes: 60, textSegments: 20, transfers: 4, phoneNumbers: 0, callLimitSeconds: 1_800 },
    });
    return { subject: h.limits, driver: driverFor(database, h) };
  },
});

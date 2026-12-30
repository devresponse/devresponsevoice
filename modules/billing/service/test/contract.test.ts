// BillingLimitsService against the BillingLimits contract suite on Postgres 18, with each call in its own
// transaction, as the suite's calls at the same moment need (contracts Q117, Q127). No job opens the
// next month here: the suite calls rollCycle itself (Q236).

import { billingLimitsContract } from '@devresponse/voice-contracts/suites';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { Catalog, catalog } from '../src/catalog/catalog.ts';
import { clearLimits, driverFor, harness } from './helpers.ts';

const database = useTestDatabase();

function contractOn(applied: Catalog) {
  return {
    catalog: applied.file,
    create: async () => {
      await database.ready();
      await clearLimits(database);
      const h = harness({ catalog: applied });
      return { subject: h.limits, driver: driverFor(database, h) };
    },
  };
}

billingLimitsContract('BillingLimitsService on Postgres', contractOn(catalog));

// The suite reads tiers and prices from the catalog, so other credit prices pass it too.
const dearer = structuredClone(catalog.file);
for (const rate of Object.values(dearer.rates[0]?.events ?? {})) rate.milli += 700;
billingLimitsContract('BillingLimitsService with other credit prices', contractOn(new Catalog(dearer)));

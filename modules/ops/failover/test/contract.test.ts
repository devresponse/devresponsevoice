// W1-FAIL against the contracts' failoverContract (7.3, 7.5, 10.6): withFailover, HealthRecorder and
// BreakerState over a migrated Postgres, with F5's real lookup over `ops.vendor_bindings` and the
// contracts' fakes for the adapters, the credential resolver and the event sink.

import { failoverContract } from '@devresponse/voice-contracts/suites';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { createHarness, seedFor, storedBinding, storedSamples, writeBinding } from './helpers.ts';

const database = useTestDatabase();

failoverContract('VendorFailover over Postgres', {
  create: async () => {
    const harness = await createHarness(database);
    const { db } = await database.ready();
    return {
      subject: { failover: harness.failover, recorder: harness.failover, breakers: harness.failover },
      driver: {
        setBinding: (binding) => writeBinding(db, binding),
        binding: (dependency) => storedBinding(db, dependency),
        now: harness.clock.now,
        advance: (ms) => harness.advance(ms),
        saveOrgCredential: (orgId, vendor) => harness.credentials.save(seedFor(orgId, vendor)),
        samples: () => storedSamples(db),
        boundTo: harness.boundTo,
        setCapacityFits: (fits) => {
          harness.capacity.fits = fits;
        },
      },
      dispose: () => harness.dispose(),
    };
  },
});

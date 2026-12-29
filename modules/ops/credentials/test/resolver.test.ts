// OrgCredentials against the contracts' credentialResolverContract (7.5, 10.1; Q5, Q73, Q202), over
// Postgres 18 with the local key wrapper, the engine and carrier fakes checking each save.

import { BREAKER_RULE } from '@devresponse/voice-contracts';
import { credentialResolverContract } from '@devresponse/voice-contracts/suites';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll } from '@devresponse/voice-testing';
import { clearCredentials, harness } from './helpers.ts';

const database = useTestDatabase();

beforeAll(async () => {
  for (const org of ['org_cred_contract_a', 'org_cred_contract_b', 'org_cred_contract_none']) {
    await database.seedOrg(org);
  }
});

credentialResolverContract('OrgCredentials on Postgres', {
  create: async () => {
    await clearCredentials(database);
    const h = harness(database);
    return {
      subject: h.service,
      driver: {
        save: async (seed) => {
          const saved = await h.service.save(seed);
          return { id: saved.id };
        },
        setStatus: (id, status) => h.service.setStatus(id, status),
        status: (id) => h.service.status(id),
        setBreakerOpen: (id, open) => {
          h.breakers.halfOpen.delete(id);
          if (open) h.breakers.open.add(id);
          else h.breakers.open.delete(id);
        },
        setBreakerHalfOpen: (id) => {
          h.breakers.open.delete(id);
          h.breakers.halfOpen.set(id, BREAKER_RULE.PROBES_AFTER_OPEN);
        },
        remove: (id) => h.service.removeById(id),
        alerts: () => h.alerts.map((alert) => ({ ...alert })),
      },
      dispose: () => clearCredentials(database),
    };
  },
});

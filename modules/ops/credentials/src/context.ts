// How this package's routes and jobs reach their own service among the server's `Services`
// (AGENTS.md "Services"; factories.ts builds it).

import { domain, type Services, ServicesMissingError } from '@devresponse/voice-api-kit';
import { OrgCredentials } from './service.ts';

/**
 * The `credentials` service as this package's routes and jobs need it: with its management methods,
 * which the CredentialResolver interface leaves out. Throws when the server wired something else.
 */
export function orgCredentials(services: Services): OrgCredentials {
  const found = domain(services, 'credentials');
  if (!(found instanceof OrgCredentials)) {
    throw new ServicesMissingError(
      'the "credentials" service is not OrgCredentials: wire createOrgCredentials (modules/ops/credentials README)',
    );
  }
  return found;
}

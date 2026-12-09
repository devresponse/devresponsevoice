// How this package's routes and jobs reach their own service among the server's `Services`
// (AGENTS.md "Services"; factories.ts builds it).

import { domain, type Services, ServicesMissingError } from '@devresponse/voice-api-kit';
import { BillingLimitsService } from './service.ts';

/**
 * The `limits` service as this package's routes need it: with the snapshot the operator's account
 * view reads, which the BillingLimits interface leaves out. Throws when the server wired something else.
 */
export function limitsOf(services: Services): BillingLimitsService {
  const found = domain(services, 'limits');
  if (!(found instanceof BillingLimitsService)) {
    throw new ServicesMissingError(
      'the "limits" service is not BillingLimitsService: wire createBillingLimits (packages/billing-limits README)',
    );
  }
  return found;
}

// The factory the composition root wires into `Services` as `limits` (AGENTS.md "Services";
// packages/api-kit README, "Reaching the database and other services"). Call setup, the runner, the
// tools, the dialer and W1-API read it as `domain(services, 'limits')`, the contracts' BillingLimits.

import type { EventSink, OrgTransaction } from '@devresponse/voice-contracts';
import type { Catalog } from './catalog/catalog.ts';
import { BillingLimitsService } from './service.ts';

export interface CreateBillingLimitsOptions {
  /** W1-EVT's `events` service (`createOrgEventSink()`): the alerts about credits. */
  events: EventSink<OrgTransaction>;
  /** The clock (`Services.now`). Default: the system's. */
  now?: () => Date;
  /** The tiers and credit prices. Default: the catalog this release ships (catalog.json). */
  catalog?: Catalog;
}

/**
 * The `limits` service. It holds no state of its own, so one per process is enough; every method
 * runs in the transaction its caller passes.
 */
export function createBillingLimits(options: CreateBillingLimitsOptions): BillingLimitsService {
  return new BillingLimitsService({
    events: options.events,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
  });
}

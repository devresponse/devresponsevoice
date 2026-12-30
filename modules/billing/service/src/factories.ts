// The factories the composition root wires into `Services` as `limits`, `enrolments` and `productHolds` (AGENTS.md
// "Services"; packages/api-kit README, "Reaching the database and other services"). Call setup, the
// runner, the tools, the dialer and W1-API read the first as `domain(services, 'limits')`, the contracts'
// BillingLimits; the organization API reads the other two for a business another product verified.

import type { EventSink, OrgTransaction } from '@devresponse/voice-contracts';
import type { Catalog } from './catalog/catalog.ts';
import { EnrolmentService, type EnrolmentServiceOptions } from './enrolments.ts';
import { ProductHoldService, type ProductHoldServiceOptions } from './product-holds.ts';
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

/** The `enrolments` service, on the process's own `limits`. Stateless. */
export function createEnrolments(options: EnrolmentServiceOptions): EnrolmentService {
  return new EnrolmentService(options);
}

/** The `productHolds` service, on the process's own `limits`. Stateless. */
export function createProductHolds(options: ProductHoldServiceOptions): ProductHoldService {
  return new ProductHoldService(options);
}

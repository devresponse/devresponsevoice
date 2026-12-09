// What this package reads from the server's `Services` (packages/api-kit, "Services"): the database,
// the clock, the logger and W1-CRED's key wrapper (`domain(s, 'keys')`). Nothing is configured at
// module level. The hub is this package's own per-process state: one per `Services`, made on the
// first stream request, so only the edge ever makes one.

import { domain, type Services } from '@devresponse/voice-api-kit';
import type { KeyWrapper } from '@devresponse/voice-contracts';
import { EventHub, type EventWakeSource } from './hub.ts';
import type { HostLookup } from './url-guard.ts';

/**
 * Optional overrides for one `Services`: the wake-up source of the hub (QUESTIONS.md Q8; until the
 * server has one, streams poll once a second), and for tests a ready hub, the URL check's host lookup
 * and the fetch of deliveries.
 */
export interface EventsOverrides {
  wake?: EventWakeSource;
  hub?: EventHub;
  lookup?: HostLookup;
  fetch?: typeof fetch;
}

const overrides = new WeakMap<Services, EventsOverrides>();
const hubs = new WeakMap<Services, EventHub>();

/** Sets the overrides for `services`. Call before the first request that uses them. */
export function overrideEvents(services: Services, value: EventsOverrides): void {
  overrides.set(services, value);
}

export function eventsOverrides(services: Services): EventsOverrides {
  return overrides.get(services) ?? {};
}

/** The stream hub of `services`, made on first use. */
export function eventHubFor(services: Services): EventHub {
  const given = overrides.get(services)?.hub;
  if (given !== undefined) return given;
  let hub = hubs.get(services);
  if (hub === undefined) {
    const wake = overrides.get(services)?.wake;
    hub = new EventHub({ db: services.db, logger: services.logger, ...(wake === undefined ? {} : { wake }) });
    hubs.set(services, hub);
  }
  return hub;
}

/** Stops the hub of `services`, if one was made (the server's shutdown). */
export function stopEventHub(services: Services): void {
  const hub = hubs.get(services);
  if (hub === undefined) return;
  hubs.delete(services);
  hub.stop();
}

/** W1-CRED's key wrapper; `ServiceNotWiredError` (a logged 500) until the server wires it. */
export function keyWrapperOf(services: Services): KeyWrapper {
  return domain(services, 'keys');
}

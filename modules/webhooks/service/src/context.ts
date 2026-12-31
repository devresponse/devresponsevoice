// What this package reads from the server's `Services` (packages/api-kit, "Services"): the database,
// the clock, the logger and W1-CRED's key wrapper (`domain(s, 'keys')`). Nothing is configured at
// module level. The hub is this package's own per-process state: one per `Services`, made on the
// first stream request, so only the edge ever makes one.

import { domain, type Services } from '@devresponse/voice-api-kit';
import type { KeyWrapper } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import type { Notifications } from '@devresponse/voice-db';
import { EventHub, type EventWakeSource } from './hub.ts';
import type { WebhookFetch } from './pinned-fetch.ts';
import { EVENTS_NOTIFY_CHANNEL } from './sink.ts';
import type { HostLookup } from './url-guard.ts';

/** Optional overrides for one `Services`, for tests: a ready hub, the URL check's host lookup and the fetch of deliveries. */
export interface EventsOverrides {
  hub?: EventHub;
  lookup?: HostLookup;
  fetch?: WebhookFetch;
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
    hub = new EventHub({
      db: services.db,
      logger: services.logger,
      wake: notificationsWake(services.notifications, services.logger),
    });
    hubs.set(services, hub);
  }
  return hub;
}

/**
 * Ends every stream of `services`, and refuses new ones from then on (the server's shutdown): a stream
 * opened while the server closes would hold it open.
 */
export function stopEventHub(services: Services): void {
  eventHubFor(services).stop();
}

/** W1-CRED's key wrapper; `ServiceNotWiredError` (a logged 500) until the server wires it. */
export function keyWrapperOf(services: Services): KeyWrapper {
  return domain(services, 'keys');
}

/**
 * The hub's wake-up on `LISTEN events` (10.9 "Wake-up"; QUESTIONS.md Q8), through the server's one
 * listening connection. A reconnect wakes the hub too, since notifications sent while the connection
 * was down are lost; the hub then reads from its cursors. Until LISTEN is in force, or when it can't
 * be, streams still poll once a second.
 */
export function notificationsWake(notifications: Notifications, logger: Logger): EventWakeSource {
  return {
    subscribe(onWake) {
      let stopped = false;
      let stop: (() => Promise<void>) | undefined;
      notifications.listen(EVENTS_NOTIFY_CHANNEL, { onNotify: () => onWake(), onReconnect: () => onWake() }).then(
        (unlisten) => {
          if (stopped) void unlisten().catch(() => {});
          else stop = unlisten;
        },
        (error: unknown) => logger.warn('events wake-up unavailable; polling only', { error: String(error) }),
      );
      return () => {
        stopped = true;
        void stop?.().catch(() => {});
      };
    },
  };
}

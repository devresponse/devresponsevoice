// Which kit client a route or a job reads with. The server may register one per `Services`
// (`useKitClient`), so the people lookup and the sync share its token; otherwise one is built from
// this package's settings and the API kit's `KIT_URL` the first time it is needed, and kept for that
// `Services`. Nothing here is module-level configuration: the client belongs to the `Services` object.

import { env as apiKitEnv, type Services } from '@devresponse/voice-api-kit';
import { env } from './env.ts';
import { type KitPlatformClient, kitPlatformClientFromEnv } from './kit-client.ts';

const clients = new WeakMap<Services, KitPlatformClient>();

/** Registers the kit client for this set of services (apps/server, and tests). */
export function useKitClient(services: Services, client: KitPlatformClient): void {
  clients.set(services, client);
}

/** The kit client for this set of services. */
export function kitClientFor(services: Services): KitPlatformClient {
  let client = clients.get(services);
  if (client === undefined) {
    client = kitPlatformClientFromEnv(env.read(), apiKitEnv.read().KIT_URL, { now: services.now });
    clients.set(services, client);
  }
  return client;
}

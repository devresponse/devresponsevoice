// `LISTEN credentials_changed` (design 7.5 "Cache"): each process clears its cached credentials when
// another process changes them. The server's notifications (`Services.notifications`, packages/db)
// hold the process's one direct connection and reopen it by themselves; a notification is a hint, so
// one missed while the connection was down is made up for by clearing everything on `onReconnect`.
// While nothing listens, the cache's ORG_CREDENTIALS.CACHE_TTL_MS bounds how stale a process can be.

import type { OrgId } from '@devresponse/voice-contracts';
import { CREDENTIALS_CHANGED_CHANNEL } from './service.ts';

/**
 * The server's notifications (`Services.notifications`, packages/db `Notifications`), by the shape
 * this package uses.
 */
export interface ChangeNotifications {
  listen(
    channel: string,
    handlers: { onNotify(payload: string): void; onReconnect(): void },
  ): Promise<() => Promise<void> | void>;
}

/**
 * Clears `onChange`'s cache on each `NOTIFY credentials_changed`: one organization for a notification,
 * all of them at start and on a reconnect, since notifications may have been missed meanwhile.
 * Resolves to the function that stops listening.
 */
export async function watchCredentialChanges(
  notifications: ChangeNotifications,
  onChange: (orgId: OrgId | null) => void,
): Promise<() => Promise<void> | void> {
  const stop = await notifications.listen(CREDENTIALS_CHANGED_CHANNEL, {
    onNotify: (payload) => onChange(payload === '' ? null : payload),
    onReconnect: () => onChange(null),
  });
  // Anything changed before LISTEN took effect was missed.
  onChange(null);
  return stop;
}

// `LISTEN credentials_changed` (design 7.5 "Cache"): each process clears its cached credentials when
// another process changes them. LISTEN needs a direct connection that stays open, outside the pool
// and never through a transaction-mode pooler, so the composition root gives a `connect` that opens
// one (a domain package reaches the database through Kysely only). The listener never stops a role
// from starting: it connects in the background and keeps retrying, and while it can't listen, the
// cache's ORG_CREDENTIALS.CACHE_TTL_MS bounds how stale a process can be. Each (re)connection and
// each loss clears the whole cache, since notifications may have been missed meanwhile.

import type { OrgId } from '@devresponse/voice-contracts';
import type { Logger } from '@devresponse/voice-core';
import { CREDENTIALS_CHANGED_CHANNEL } from './service.ts';

/** One open connection that can LISTEN, as the composition root opens it (for example a `pg.Client`). */
export interface NotificationConnection {
  /** Runs `LISTEN <channel>`. */
  listen(channel: string): Promise<void>;
  /** Called with each notification's channel and payload. */
  onNotification(handler: (channel: string, payload: string | undefined) => void): void;
  /** Called once when the connection ends or fails. */
  onEnd(handler: (error?: unknown) => void): void;
  close(): Promise<void>;
}

export interface ChangeListenerOptions {
  connect: () => Promise<NotificationConnection>;
  /** Clears the cache: for one organization, or for all when null. */
  onChange: (orgId: OrgId | null) => void;
  logger: Logger;
  /** The first retry's delay; it doubles up to `maxRetryMs`. Default 1,000. */
  retryMs?: number;
  /** Default 30,000. */
  maxRetryMs?: number;
}

export interface ChangeListener {
  /** Whether it is listening now. */
  readonly listening: boolean;
  stop(): Promise<void>;
}

/** Starts listening in the background; returns at once. */
export function listenForChanges(options: ChangeListenerOptions): ChangeListener {
  const base = options.retryMs ?? 1_000;
  const max = options.maxRetryMs ?? 30_000;
  const logger = options.logger.child({ component: 'credentials-listener' });
  let stopped = false;
  let listening = false;
  let connection: NotificationConnection | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;

  const retry = (): void => {
    if (stopped) return;
    const delay = Math.min(max, base * 2 ** Math.min(failures, 16));
    failures += 1;
    timer = setTimeout(() => {
      timer = null;
      void attempt();
    }, delay);
  };

  const attempt = async (): Promise<void> => {
    if (stopped) return;
    let opened: NotificationConnection | null = null;
    try {
      opened = await options.connect();
      let ended = false;
      opened.onNotification((channel, payload) => {
        if (channel !== CREDENTIALS_CHANGED_CHANNEL) return;
        options.onChange(payload === undefined || payload === '' ? null : payload);
      });
      opened.onEnd((error) => {
        if (ended) return;
        ended = true;
        listening = false;
        connection = null;
        options.onChange(null);
        if (stopped) return;
        logger.warn('credentials listener lost its connection; retrying', {
          error: error instanceof Error ? error.message : error === undefined ? null : String(error),
        });
        retry();
      });
      await opened.listen(CREDENTIALS_CHANGED_CHANNEL);
      if (stopped || ended) {
        if (!ended) await opened.close().catch(() => {});
        return;
      }
      connection = opened;
      listening = true;
      failures = 0;
      // Anything changed before LISTEN took effect was missed.
      options.onChange(null);
    } catch (error) {
      if (opened !== null) await opened.close().catch(() => {});
      if (stopped) return;
      logger.warn('credentials listener could not listen; retrying', {
        error: error instanceof Error ? error.message : String(error),
      });
      retry();
    }
  };

  void attempt();
  return {
    get listening() {
      return listening;
    },
    async stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      listening = false;
      const open = connection;
      connection = null;
      if (open !== null) await open.close().catch(() => {});
    },
  };
}

/**
 * The server's notifications (`Services.notifications`, packages/db): one direct connection outside the
 * pool that reconnects by itself. Declared here by shape until it is on main.
 */
export interface ChangeNotifications {
  listen(
    channel: string,
    handlers: { onNotify(payload: string | undefined): void; onReconnect(): void },
  ): Promise<() => unknown>;
}

/**
 * Clears `onChange`'s cache on each `NOTIFY credentials_changed`, through the server's notifications:
 * one organization for a notification, all of them on a reconnect, since notifications may have been
 * missed meanwhile. Resolves to the function that stops listening.
 */
export async function watchCredentialChanges(
  notifications: ChangeNotifications,
  onChange: (orgId: OrgId | null) => void,
): Promise<() => unknown> {
  onChange(null);
  return notifications.listen(CREDENTIALS_CHANGED_CHANNEL, {
    onNotify: (payload) => onChange(payload === undefined || payload === '' ? null : payload),
    onReconnect: () => onChange(null),
  });
}

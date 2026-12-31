// LISTEN on one connection outside the pool (design 4.4: one wake-up NOTIFY per transaction, with
// polling behind it). A package that waits for a NOTIFY, such as the events stream's wake-up (W1-EVT,
// QUESTIONS.md Q8) or the credentials cache (W1-CRED, Q15), holds no database driver, so the server
// builds one `Notifications` per process with `createNotifications` and gives it to every route and
// job as `services(c).notifications` (packages/api-kit, "Reaching the database and other services").
//
// A notification sent while the connection is down is lost, and Postgres keeps no backlog for a
// listener that isn't connected. So a listener treats a notification as a hint to look, never as the
// data itself, and `onReconnect` tells it to look again after a gap. The connection starts in the
// voice_none role, which may LISTEN and nothing else (database.ts).

import { createLogger, type Logger } from '@devresponse/voice-core';
import pg from 'pg';
import { directUrl, env } from './env.ts';
import { DB_ROLES } from './roles.ts';

/** What a listener runs. Neither may block for long: they run on the connection's event loop turn. */
export interface NotificationHandlers {
  /** Each payload sent with `NOTIFY channel` (or `pg_notify`), in commit order; '' when none was sent. */
  onNotify(payload: string): void;
  /**
   * The connection came back after it dropped, and LISTEN is in force again. Notifications sent while
   * it was down are lost: catch up, for example by reading from the last position seen.
   */
  onReconnect?(): void;
}

/** LISTEN for the packages, on one connection per process (services(c).notifications). */
export interface Notifications {
  /**
   * Runs `LISTEN channel` and calls `handlers` until the returned function is called. Resolves once
   * LISTEN is in force, so a NOTIFY committed after that reaches the handlers. Rejects, keeping
   * nothing, when the database can't be reached now; after it has resolved, a dropped connection is
   * reopened on its own and `onReconnect` runs. A channel is a lower-case SQL identifier.
   */
  listen(channel: string, handlers: NotificationHandlers): Promise<() => Promise<void>>;
}

/** The server's handle: `Notifications`, and `close` at shutdown. */
export interface NotificationsHandle extends Notifications {
  /** Stops listening and closes the connection. Later `listen` calls reject. */
  close(): Promise<void>;
}

export interface NotificationsOptions {
  /** The Voice database, never through PgBouncer, which loses notifications. Default: `directUrl`. */
  connectionString?: string;
  /** The `application_name` Postgres shows for the connection, such as `voice-edge-listen`. */
  applicationName?: string;
  logger?: Logger;
  /** The wait before the first attempt to reopen a dropped connection; it doubles up to `maxRetryMs`. Default 1,000. */
  initialRetryMs?: number;
  /** Default 30,000. */
  maxRetryMs?: number;
}

const CHANNEL = /^[a-z_][a-z0-9_]{0,62}$/;

/** One LISTEN connection for this process, opened on the first `listen`. */
export function createNotifications(options: NotificationsOptions = {}): NotificationsHandle {
  return new PgNotifications(options);
}

class PgNotifications implements NotificationsHandle {
  readonly #connectionString: string | undefined;
  readonly #applicationName: string | undefined;
  readonly #logger: Logger;
  readonly #initialRetryMs: number;
  readonly #maxRetryMs: number;
  /** Every listener, by channel. A channel is in the map exactly while it has a listener. */
  readonly #handlers = new Map<string, Set<NotificationHandlers>>();
  /** The open connection, LISTENing on `#listening`; null while none is open. */
  #client: pg.Client | null = null;
  #listening = new Set<string>();
  #connecting: Promise<pg.Client> | null = null;
  /** True from a dropped connection until the next one opens: then every listener hears `onReconnect`. */
  #dropped = false;
  #retryMs: number;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: NotificationsOptions) {
    this.#connectionString = options.connectionString;
    this.#applicationName = options.applicationName;
    this.#logger = options.logger ?? createLogger();
    this.#initialRetryMs = options.initialRetryMs ?? 1_000;
    this.#maxRetryMs = options.maxRetryMs ?? 30_000;
    this.#retryMs = this.#initialRetryMs;
  }

  async listen(channel: string, handlers: NotificationHandlers): Promise<() => Promise<void>> {
    if (!CHANNEL.test(channel)) {
      throw new TypeError(`a notification channel is a lower-case SQL identifier; got ${JSON.stringify(channel)}`);
    }
    if (this.#closed) throw new Error('notifications are closed');
    // A copy, so the same handlers passed twice are two listeners, each removed by its own function.
    const listener: NotificationHandlers = { ...handlers };
    let listeners = this.#handlers.get(channel);
    if (listeners === undefined) {
      listeners = new Set();
      this.#handlers.set(channel, listeners);
    }
    listeners.add(listener);
    try {
      const client = await this.#connected();
      await this.#ensureListening(client, channel);
    } catch (error) {
      this.#remove(channel, listener);
      throw error;
    }
    let stopped = false;
    return async () => {
      if (stopped) return;
      stopped = true;
      if (!this.#remove(channel, listener)) return;
      const client = this.#client;
      if (client === null || !this.#listening.has(channel)) return;
      this.#listening.delete(channel);
      try {
        await client.query(`UNLISTEN "${channel}"`);
      } catch (error) {
        this.#logger.warn('notifications: UNLISTEN failed', { channel, error: describe(error) });
      }
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#handlers.clear();
    const client = this.#client ?? (await this.#connecting?.catch(() => null)) ?? null;
    this.#client = null;
    this.#listening = new Set();
    if (client !== null) await client.end().catch(() => {});
  }

  /** Removes one listener; true when it was the channel's last. */
  #remove(channel: string, listener: NotificationHandlers): boolean {
    const listeners = this.#handlers.get(channel);
    if (listeners === undefined || !listeners.delete(listener)) return false;
    if (listeners.size > 0) return false;
    this.#handlers.delete(channel);
    return true;
  }

  #connected(): Promise<pg.Client> {
    if (this.#client !== null) return Promise.resolve(this.#client);
    this.#connecting ??= this.#connect().finally(() => {
      this.#connecting = null;
    });
    return this.#connecting;
  }

  async #connect(): Promise<pg.Client> {
    const connectionString = this.#connectionString ?? directUrl(env.read());
    const client = new pg.Client({
      connectionString,
      options: `-c role=${DB_ROLES.none}`,
      ...(this.#applicationName === undefined ? {} : { application_name: this.#applicationName }),
    });
    client.on('notification', (message) => this.#dispatch(message.channel, message.payload ?? ''));
    client.on('error', (error) => this.#lost(client, error));
    client.on('end', () => this.#lost(client));
    try {
      await client.connect();
      const listening = new Set<string>();
      for (const channel of this.#handlers.keys()) {
        await client.query(`LISTEN "${channel}"`);
        listening.add(channel);
      }
      if (this.#closed) throw new Error('notifications are closed');
      this.#listening = listening;
    } catch (error) {
      client.removeAllListeners('notification');
      await client.end().catch(() => {});
      throw error;
    }
    this.#client = client;
    this.#retryMs = this.#initialRetryMs;
    if (this.#dropped) {
      this.#dropped = false;
      this.#logger.info('notifications: connection reopened', { channels: [...this.#listening] });
      for (const listeners of this.#handlers.values()) {
        for (const listener of [...listeners]) this.#call(() => listener.onReconnect?.(), 'onReconnect');
      }
    }
    return client;
  }

  async #ensureListening(client: pg.Client, channel: string): Promise<void> {
    if (client !== this.#client || this.#listening.has(channel)) return;
    this.#listening.add(channel);
    try {
      await client.query(`LISTEN "${channel}"`);
    } catch (error) {
      this.#listening.delete(channel);
      throw error;
    }
  }

  #dispatch(channel: string, payload: string): void {
    const listeners = this.#handlers.get(channel);
    if (listeners === undefined) return;
    for (const listener of [...listeners]) this.#call(() => listener.onNotify(payload), 'onNotify', channel);
  }

  #call(run: () => void, what: string, channel?: string): void {
    try {
      run();
    } catch (error) {
      this.#logger.error(`notifications: a listener's ${what} threw`, { channel, error: describe(error) });
    }
  }

  /** The open connection ended or failed: forget it and reopen it while anyone listens. */
  #lost(client: pg.Client, error?: unknown): void {
    if (client !== this.#client) return;
    this.#client = null;
    this.#listening = new Set();
    client.removeAllListeners('notification');
    void client.end().catch(() => {});
    if (this.#closed) return;
    this.#dropped = true;
    this.#logger.warn('notifications: connection lost; reopening', { error: describe(error) });
    this.#reopenLater();
  }

  #reopenLater(): void {
    if (this.#closed || this.#timer !== undefined) return;
    const wait = this.#retryMs;
    this.#retryMs = Math.min(this.#retryMs * 2, this.#maxRetryMs);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#closed || this.#client !== null || this.#handlers.size === 0) {
        // Nobody listens: the next `listen` opens a connection, and its listeners still hear onReconnect.
        return;
      }
      this.#connected().catch((reason: unknown) => {
        this.#logger.warn('notifications: reopening failed; trying again', { error: describe(reason) });
        this.#reopenLater();
      });
    }, wait);
  }
}

function describe(error: unknown): string | undefined {
  if (error === undefined) return undefined;
  return error instanceof Error ? error.message : String(error);
}

/**
 * Notifications without a database, for tests: `notify` delivers a payload to the channel's listeners
 * at once, and `drop` acts out a dropped and reopened connection (`onReconnect`, nothing delivered
 * in between).
 */
export class FakeNotifications implements Notifications {
  readonly #handlers = new Map<string, Set<NotificationHandlers>>();

  async listen(channel: string, handlers: NotificationHandlers): Promise<() => Promise<void>> {
    if (!CHANNEL.test(channel)) {
      throw new TypeError(`a notification channel is a lower-case SQL identifier; got ${JSON.stringify(channel)}`);
    }
    const listener: NotificationHandlers = { ...handlers };
    let listeners = this.#handlers.get(channel);
    if (listeners === undefined) {
      listeners = new Set();
      this.#handlers.set(channel, listeners);
    }
    listeners.add(listener);
    return async () => {
      this.#handlers.get(channel)?.delete(listener);
    };
  }

  /** Test control: delivers `payload` to every listener of `channel`, as a committed NOTIFY would. */
  notify(channel: string, payload = ''): void {
    for (const listener of [...(this.#handlers.get(channel) ?? [])]) listener.onNotify(payload);
  }

  /** Test control: the connection dropped and came back; every listener hears `onReconnect`. */
  drop(): void {
    for (const listeners of this.#handlers.values()) {
      for (const listener of [...listeners]) listener.onReconnect?.();
    }
  }

  /** Test control: how many listeners `channel` has. */
  listeners(channel: string): number {
    return this.#handlers.get(channel)?.size ?? 0;
  }
}

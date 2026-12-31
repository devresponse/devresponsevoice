// The edge's event hub (design 10.9 "Source", "Wake-up", "Load"): one per edge copy. It keeps every
// open stream's cursor, reads new events for all of them in one query per poll, and fans them out.
// It polls once a second while any stream is open (`EVENT_DELIVERY.STREAM_POLL_INTERVAL_MS`), and at
// once when a wake-up notification arrives, so a missed notification costs a second, never an event.
//
// The LISTEN connection itself is not here: a domain package may not hold a database driver
// (workspace-layout.json), so the composition root passes an `EventWakeSource` built on one direct
// connection outside the pool (QUESTIONS.md Q8). Without one, the hub works on polling alone.

import {
  DomainError,
  EVENT_CATALOG,
  EVENT_DELIVERY,
  type EventEnvelope,
  type EventId,
  type EventType,
  type OrgId,
} from '@devresponse/voice-contracts';
import { createLogger, type Logger } from '@devresponse/voice-core';
import { inModule, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import type { Kysely } from 'kysely';
import {
  asWebhooks,
  earlierOf,
  horizonPosition,
  isAfter,
  isPast,
  readAfter,
  resumePosition,
  type StreamPosition,
} from './reader.ts';

/**
 * Wake-ups from `LISTEN events` (10.9 "Wake-up"): `subscribe` calls `onWake` for each notification
 * and returns the function that stops it. Built by the composition root on one direct connection per
 * edge copy, never through a transaction-mode pooler; it reconnects on its own after a failure.
 */
export interface EventWakeSource {
  subscribe(onWake: () => void): () => void;
}

/** What one stream sees (10.9 "Scope"). */
export type StreamScope =
  | {
      kind: 'org';
      orgId: OrgId;
      /** Whether the stream's token may see this event type (contracts Q45; `streamEventRouteGroup`). */
      accepts(type: EventType): boolean;
    }
  | { kind: 'operator' };

/** Whether a stream of `scope` carries `envelope`. Another organization's event never passes. */
export function scopeCarries(scope: StreamScope, envelope: EventEnvelope): boolean {
  const definition = EVENT_CATALOG[envelope.type];
  if (scope.kind === 'operator') return definition.operatorStream;
  return (
    definition.audience === 'org' &&
    definition.orgStream &&
    envelope.org_id === scope.orgId &&
    scope.accepts(envelope.type)
  );
}

/** A stream's link to the hub. */
export interface HubSubscription {
  close(): void;
}

/** How an event reached a stream. */
export interface HubDelivery {
  /**
   * True for an event replayed after a reconnect: below the horizon when the stream opened with
   * Last-Event-ID, so old by design. False for a live one.
   */
  replay: boolean;
}

/**
 * Receives one event. Returns false when the stream can't keep up; the hub then drops the
 * subscription and the stream closes, and the client resumes with Last-Event-ID.
 */
export type HubListener = (envelope: EventEnvelope, delivery: HubDelivery) => boolean;

export interface EventHubOptions {
  db: Kysely<VoiceDatabase>;
  wake?: EventWakeSource;
  logger?: Logger;
  /** Default `EVENT_DELIVERY.STREAM_POLL_INTERVAL_MS`. */
  pollIntervalMs?: number;
  /** Rows per read; a full batch is followed by another read at once. Default 500. */
  batchSize?: number;
}

interface Subscriber {
  scope: StreamScope;
  position: StreamPosition;
  listener: HubListener;
  open: boolean;
  onStop: () => void;
  /** Set when opened with Last-Event-ID: the horizon then, below which every row is a replay. */
  replayUntil?: StreamPosition;
}

export class EventHub {
  readonly #db: Kysely<VoiceDatabase>;
  readonly #logger: Logger;
  readonly #pollIntervalMs: number;
  readonly #batchSize: number;
  readonly #wake: EventWakeSource | undefined;
  readonly #subscribers = new Set<Subscriber>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #unsubscribeWake: (() => void) | undefined;
  #polling: Promise<void> | undefined;
  #again = false;
  #stopped = false;

  constructor(options: EventHubOptions) {
    this.#db = options.db;
    this.#logger = options.logger ?? createLogger();
    this.#pollIntervalMs = options.pollIntervalMs ?? EVENT_DELIVERY.STREAM_POLL_INTERVAL_MS;
    this.#batchSize = options.batchSize ?? 500;
    this.#wake = options.wake;
  }

  /** Open streams on this hub. */
  get size(): number {
    return this.#subscribers.size;
  }

  /**
   * Opens a stream: from just after `lastEventId` when given (10.9 "Reconnect"), else from now. The
   * resume point is read in the stream's own scope: as the organization for its stream. `onStop` is
   * called once if the hub stops while the stream is open. `unavailable` once the hub has stopped: the
   * server is closing, and another copy takes the stream.
   */
  async open(
    scope: StreamScope,
    lastEventId: EventId | undefined,
    listener: HubListener,
    onStop: () => void = () => {},
  ): Promise<HubSubscription> {
    this.#assertRunning();
    const start = (tx: Parameters<typeof asWebhooks>[0]) =>
      asWebhooks(tx, async (trx): Promise<{ position: StreamPosition; replayUntil?: StreamPosition }> => {
        const horizon = await horizonPosition(trx);
        if (lastEventId === undefined) return { position: horizon };
        return { position: await resumePosition(trx, lastEventId), replayUntil: horizon };
      });
    const { position, replayUntil } =
      scope.kind === 'org' ? await withOrg(this.#db, scope.orgId, start) : await withPlatform(this.#db, start);
    this.#assertRunning();
    const subscriber: Subscriber = {
      scope,
      position,
      listener,
      open: true,
      onStop,
      ...(replayUntil === undefined ? {} : { replayUntil }),
    };
    this.#subscribers.add(subscriber);
    this.#ensureRunning();
    this.poke();
    return { close: () => this.#drop(subscriber) };
  }

  /** Reads now, as a wake-up does. Coalesces: a poke during a read runs one more read after it. */
  poke(): void {
    if (this.#stopped || this.#subscribers.size === 0) return;
    if (this.#polling !== undefined) {
      this.#again = true;
      return;
    }
    this.#polling = this.#pollLoop().finally(() => {
      this.#polling = undefined;
    });
  }

  /** Resolves once no read is running (tests). */
  async settled(): Promise<void> {
    while (this.#polling !== undefined) await this.#polling;
  }

  /** Stops polling and listening, and ends every stream. */
  stop(): void {
    this.#stopped = true;
    const subscribers = [...this.#subscribers];
    this.#subscribers.clear();
    this.#idle();
    for (const subscriber of subscribers) {
      subscriber.open = false;
      subscriber.onStop();
    }
  }

  #assertRunning(): void {
    if (this.#stopped) throw new DomainError('unavailable', 'This copy of the server is stopping; connect again.');
  }

  #drop(subscriber: Subscriber): void {
    subscriber.open = false;
    this.#subscribers.delete(subscriber);
    if (this.#subscribers.size === 0) this.#idle();
  }

  #ensureRunning(): void {
    if (this.#timer === undefined) {
      this.#timer = setInterval(() => this.poke(), this.#pollIntervalMs);
      unref(this.#timer);
    }
    if (this.#unsubscribeWake === undefined && this.#wake !== undefined) {
      try {
        this.#unsubscribeWake = this.#wake.subscribe(() => this.poke());
      } catch (error) {
        this.#logger.warn('events wake-up unavailable; polling only', { error: String(error) });
      }
    }
  }

  #idle(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#unsubscribeWake?.();
    this.#unsubscribeWake = undefined;
  }

  async #pollLoop(): Promise<void> {
    do {
      this.#again = false;
      try {
        while (await this.#readOnce()) {
          // A full batch: read again at once.
        }
      } catch (error) {
        // The database may be down or not migrated yet: keep the streams and try again next poll.
        this.#logger.warn('events read failed; retrying', { error: String(error) });
        return;
      }
    } while (this.#again && !this.#stopped);
  }

  /** One read for every open stream. Resolves true when the batch was full. */
  async #readOnce(): Promise<boolean> {
    const subscribers = [...this.#subscribers];
    if (subscribers.length === 0) return false;
    let from = subscribers[0]?.position as StreamPosition;
    for (const subscriber of subscribers.slice(1)) from = earlierOf(from, subscriber.position);
    const operator = subscribers.some((subscriber) => subscriber.scope.kind === 'operator');
    const orgIds = operator
      ? undefined
      : [...new Set(subscribers.map((subscriber) => (subscriber.scope as { orgId: OrgId }).orgId))];

    const { rows, horizon } = await withPlatform(this.#db, (tx) =>
      inModule(tx, 'webhooks', async (trx) => {
        // The horizon before the read: every row below it is in this read unless the batch is full.
        const before = await horizonPosition(trx);
        const read = await readAfter(trx, from, {
          ...(orgIds === undefined ? {} : { orgIds }),
          limit: this.#batchSize,
        });
        return { rows: read, horizon: before };
      }),
    );

    for (const row of rows) {
      for (const subscriber of subscribers) {
        if (!subscriber.open || !isAfter(row.position, subscriber.position)) continue;
        // The cursor moves past every later row, so a stream with a floor never holds the next read
        // back; the floor only decides whether the row is sent.
        const sendable = isPast(row.position, subscriber.position);
        subscriber.position = { ...subscriber.position, xid: row.position.xid, id: row.position.id };
        if (!sendable || row.envelope === null || !scopeCarries(subscriber.scope, row.envelope)) continue;
        let kept = false;
        try {
          const replay = subscriber.replayUntil !== undefined && !isAfter(row.position, subscriber.replayUntil);
          kept = subscriber.listener(row.envelope, { replay });
        } catch (error) {
          this.#logger.warn('events stream listener failed', { error: String(error) });
        }
        if (!kept) this.#drop(subscriber);
      }
    }

    const full = rows.length >= this.#batchSize;
    if (!full) {
      // Every row these streams could see up to the horizon was in this read: move them all there,
      // so a quiet stream doesn't hold the next read back.
      for (const subscriber of subscribers) {
        if (subscriber.open && isAfter(horizon, subscriber.position)) {
          subscriber.position = { ...subscriber.position, xid: horizon.xid, id: horizon.id };
        }
      }
    }
    return full;
  }
}

function unref(timer: unknown): void {
  (timer as { unref?: () => void }).unref?.();
}

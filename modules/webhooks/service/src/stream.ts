// One server-sent events response (design 10.9 "Live events stream"): each event as
// `id`/`event`/`data` (the EventEnvelope as JSON), a comment heartbeat every 15 seconds, and the end
// of the stream when the token expires, so the client reconnects with a fresh one. Web-standard
// streams only (design 5), so it runs the same on Bun and Node 24.

import { EVENT_DELIVERY, type EventEnvelope, type EventId, METRICS } from '@devresponse/voice-contracts';
import { recordDuration } from '@devresponse/voice-core';
import type { EventHub, HubSubscription, StreamScope } from './hub.ts';

/** Events a slow client may have waiting before its stream is closed; it resumes with Last-Event-ID. */
export const STREAM_MAX_QUEUED = 1_000;

export interface EventStreamOptions {
  hub: EventHub;
  scope: StreamScope;
  lastEventId?: EventId;
  /** When the token expires (10.9 "Auth"). */
  expiresAt: Date;
  now?: () => Date;
  /** Default `EVENT_DELIVERY.STREAM_HEARTBEAT_MS`. */
  heartbeatMs?: number;
  maxQueued?: number;
}

const encoder = new TextEncoder();

/** One event in the text/event-stream format. JSON never holds a raw newline, so `data` is one line. */
export function formatEvent(envelope: EventEnvelope): string {
  return `id: ${envelope.id}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`;
}

/** Opens the stream on the hub, then answers with it. Rejects when the hub can't open it. */
export async function eventStreamResponse(options: EventStreamOptions): Promise<Response> {
  const now = options.now ?? (() => new Date());
  const heartbeatMs = options.heartbeatMs ?? EVENT_DELIVERY.STREAM_HEARTBEAT_MS;
  const maxQueued = options.maxQueued ?? STREAM_MAX_QUEUED;

  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let subscription: HubSubscription | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const pending: string[] = [];

  const cleanUp = (): void => {
    closed = true;
    if (heartbeat !== undefined) clearInterval(heartbeat);
    if (expiry !== undefined) clearTimeout(expiry);
    subscription?.close();
  };
  const end = (): void => {
    if (closed) return;
    cleanUp();
    try {
      controller?.close();
    } catch {
      // Already closed by the client.
    }
  };
  const write = (chunk: string): boolean => {
    if (closed) return false;
    if (controller === undefined) {
      pending.push(chunk);
      return true;
    }
    if ((controller.desiredSize ?? 0) < -maxQueued) {
      end();
      return false;
    }
    controller.enqueue(encoder.encode(chunk));
    return true;
  };

  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      for (const chunk of pending.splice(0)) c.enqueue(encoder.encode(chunk));
    },
    cancel() {
      cleanUp();
    },
  });

  const remaining = options.expiresAt.getTime() - now().getTime();
  if (remaining <= 0) {
    end();
  } else {
    // A comment first, so proxies and the client see the stream open before any event.
    write(': connected\n\n');
    const streamKind = options.scope.kind === 'operator' ? 'ops' : 'org';
    subscription = await options.hub.open(
      options.scope,
      options.lastEventId,
      (envelope, delivery) => {
        const written = write(formatEvent(envelope));
        // Events stream lag (13.4): from the event's time to its write here, after any wait for the
        // safe horizon. A replay after a reconnect is old by design and isn't counted (QUESTIONS.md Q16).
        if (written && !delivery.replay) {
          recordDuration(METRICS.EVENTS_STREAM_LAG, now().getTime() - Date.parse(envelope.timestamp), {
            stream: streamKind,
          });
        }
        return written;
      },
      end,
    );
    if (closed) subscription.close();
    heartbeat = setInterval(() => write(': heartbeat\n\n'), heartbeatMs);
    expiry = setTimeout(end, remaining);
  }

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    },
  });
}

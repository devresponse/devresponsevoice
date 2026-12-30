// Test helpers: an API app with this package's routes and fixed callers, an SSE reader, and a
// lookup that resolves every name to a public documentation-free address.

import { type ApiAppOptions, createApiApp, type KitTokenVerifier, type Services } from '@devresponse/voice-api-kit';
import type {
  EventEnvelope,
  EventSink,
  KeyWrapper,
  KitCaller,
  OrgTransaction,
  VoicePermission,
} from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeBillingLimits } from '@devresponse/voice-contracts/fakes';
import { createLogger, type Logger } from '@devresponse/voice-core';
import {
  FakeNotifications,
  inModule,
  isOpenTransaction,
  type ModuleName,
  type ModuleTransaction,
  type PlatformTransaction,
  type VoiceDatabase,
  withOrg,
  withPlatform,
} from '@devresponse/voice-db';
import { sendNothing } from '@devresponse/voice-db/testing';
import type { Kysely } from 'kysely';
import { type EventsOverrides, overrideEvents } from '../src/context.ts';
import { routes } from '../src/routes.ts';
import { createEventSink, type EventSinkOptions } from '../src/sink.ts';
import type { HostLookup } from '../src/url-guard.ts';

export const silentLogger: Logger = createLogger({ write: () => {} });

/** Resolves every host to one public address (no network in tests). */
export const publicLookup: HostLookup = async () => ['93.184.215.14'];

export const ORG_A = 'org_a';
export const ORG_B = 'org_b';
export const OPERATOR_ORG = 'org_devresponse';

export function caller(
  permissions: VoicePermission[],
  options: { org?: string; expiresInMs?: number; now?: Date } = {},
): KitCaller {
  const now = options.now ?? new Date();
  return {
    userId: 'user_1',
    orgId: options.org ?? ORG_A,
    permissions,
    source: { kind: 'api_key', id: `key_${options.org ?? ORG_A}` },
    tokenId: 'tok_1',
    issuedAt: new Date(now.getTime() - 1_000),
    expiresAt: new Date(now.getTime() + (options.expiresInMs ?? 600_000)),
  };
}

/** Accepts exactly the tokens in `callers`; the map may change between requests. */
export function mapVerifier(callers: Record<string, KitCaller>): KitTokenVerifier {
  return {
    verify: async (token) => {
      const found = callers[token];
      if (found === undefined) throw new Error('unknown test token');
      return found;
    },
  };
}

/**
 * The server's `Services` as a test builds them (api-kit README, "Services"): the test database, the
 * key wrapper as W1-CRED's `keys` service (null: not wired), and this package's overrides.
 */
export function testServices(
  db: Kysely<VoiceDatabase>,
  options: {
    keys?: KeyWrapper | null;
    overrides?: EventsOverrides;
    now?: () => Date;
    notifications?: FakeNotifications;
  } = {},
): Services {
  const services: Services = {
    db,
    adapters: new FakeAdapterLookup({ bindings: [], adapters: {} }),
    jobs: {
      send: sendNothing(),
      retry: async () => false,
      cancel: async () => false,
      metrics: async () => [],
      list: async () => ({ items: [], next: null }),
      get: async () => null,
    },
    notifications: options.notifications ?? new FakeNotifications(),
    now: options.now ?? (() => new Date()),
    logger: silentLogger,
    domains: {
      // On Pro: webhooks are in the paid tiers only.
      limits: new FakeBillingLimits({ now: options.now, unseeded: { state: 'active' } }),
      ...(options.keys == null ? {} : { keys: options.keys }),
    },
  };
  if (options.overrides !== undefined) overrideEvents(services, options.overrides);
  return services;
}

export function eventsApp(
  callers: Record<string, KitCaller>,
  services: Services,
  options: Partial<ApiAppOptions> = {},
) {
  return createApiApp({
    verifier: mapVerifier(callers),
    logger: silentLogger,
    routers: [routes],
    services,
    ...options,
  });
}

let requestCounter = 0;

export function request(
  method: string,
  path: string,
  options: { token?: string; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal } = {},
): Request {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (method === 'POST' && headers['idempotency-key'] === undefined) {
    requestCounter += 1;
    headers['idempotency-key'] = `test-${requestCounter}-${Date.now()}`;
  }
  return new Request(`http://voice.test${path}`, {
    method,
    headers,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

/** Reads server-sent events from a response body, as a fetch-based client does. */
export class SseReader {
  readonly events: Array<{ id: string; event: string; data: EventEnvelope }> = [];
  comments = 0;
  ended = false;
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #decoder = new TextDecoder();
  #buffer = '';
  #reading: Promise<void>;

  constructor(response: Response) {
    if (response.body === null) throw new Error('no body');
    this.#reader = response.body.getReader();
    this.#reading = this.#pump();
  }

  async #pump(): Promise<void> {
    for (;;) {
      let chunk: { done: boolean; value?: Uint8Array | undefined };
      try {
        chunk = await this.#reader.read();
      } catch {
        this.ended = true;
        return;
      }
      if (chunk.done || chunk.value === undefined) {
        this.ended = true;
        return;
      }
      this.#buffer += this.#decoder.decode(chunk.value, { stream: true });
      let split = this.#buffer.indexOf('\n\n');
      while (split >= 0) {
        const block = this.#buffer.slice(0, split);
        this.#buffer = this.#buffer.slice(split + 2);
        this.#parse(block);
        split = this.#buffer.indexOf('\n\n');
      }
    }
  }

  #parse(block: string): void {
    const fields: Record<string, string> = {};
    let comment = false;
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) {
        comment = true;
        continue;
      }
      const colon = line.indexOf(':');
      fields[line.slice(0, colon)] = line.slice(colon + 1).trimStart();
    }
    if (fields.data !== undefined) {
      this.events.push({ id: fields.id ?? '', event: fields.event ?? '', data: JSON.parse(fields.data) });
    } else if (comment) {
      this.comments += 1;
    }
  }

  /** Waits until `predicate` holds, polling, or fails after `timeoutMs`. */
  async until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(this.events.map((e) => e.id))}`);
      await sleep(20);
    }
  }

  async close(): Promise<void> {
    await this.#reader.cancel().catch(() => {});
    await this.#reading;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * `createEventSink(options)` as a module's code calls it: inside that module's `inModule` (here
 * calls, whose outbox takes the event). A handle that isn't an open transaction goes straight to the
 * sink, which refuses it.
 */
export function emittingSink(options?: EventSinkOptions, module: ModuleName = 'calls'): EventSink<AnyTx> {
  const sink = createEventSink(options);
  return {
    emit: (tx, event) =>
      isOpenTransaction(tx)
        ? inModule(tx, module, () => sink.emit(tx as never, event as never))
        : sink.emit(tx as never, event as never),
  } as EventSink<AnyTx>;
}

/** Runs `work` as the webhooks module, as the platform: for a test's own reads and clean-ups. */
export function asPlatformWebhooks<T>(
  db: Kysely<VoiceDatabase>,
  work: (trx: ModuleTransaction<'webhooks'>) => Promise<T>,
): Promise<T> {
  return withPlatform(db, (tx) => inModule(tx, 'webhooks', work));
}

/** Runs `work` as the webhooks module, as `orgId`. */
export function asOrgWebhooks<T>(
  db: Kysely<VoiceDatabase>,
  orgId: string,
  work: (trx: ModuleTransaction<'webhooks'>) => Promise<T>,
): Promise<T> {
  return withOrg(db, orgId, (tx) => inModule(tx, 'webhooks', work));
}

type AnyTx = OrgTransaction | PlatformTransaction;

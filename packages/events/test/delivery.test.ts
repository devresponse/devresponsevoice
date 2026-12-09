// Outgoing webhooks against Postgres 18 (10.5): Standard Webhooks signatures, the payload copy,
// retries with backoff until 72 hours, no redirects, a time limit, the URL check before each attempt,
// the dispatcher's lease, and the purges.

import { EVENT_DELIVERY, STANDARD_WEBHOOK_HEADERS } from '@devresponse/voice-contracts';
import { FakeKeyWrapper } from '@devresponse/voice-contracts/fakes';
import { EVENT_PAYLOAD_SAMPLES } from '@devresponse/voice-contracts/suites';
import { platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { collectJobs } from '@devresponse/voice-jobs';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import {
  type DeliverOptions,
  deliverOnce,
  KEY_OUTAGE_RETRY_MS,
  retryDelayMs,
  takeDueDeliveries,
  WEBHOOK_BACKOFF_MAX_MS,
} from '../src/delivery.ts';
import { deliverWebhook, jobs, purgeExpired } from '../src/jobs.ts';
import { addOperatorWebhook } from '../src/operator.ts';
import { newSigningSecret, SECRET_PREFIX } from '../src/secrets.ts';
import { signWebhook, verifyWebhook } from '../src/signing.ts';
import { createEventSink } from '../src/sink.ts';
import type { EventsDatabase } from '../src/tables.ts';
import { checkWebhookUrl, isInternalAddress } from '../src/url-guard.ts';
import { createWebhookService } from '../src/webhooks.ts';
import { ORG_A, ORG_B, publicLookup, silentLogger, testServices } from './helpers.ts';

const database = useTestDatabase();
const keyWrapper = new FakeKeyWrapper();
const sink = createEventSink();

beforeAll(async () => {
  await database.ready();
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
});

beforeEach(async () => {
  await withPlatform(database.db, async (tx) => {
    await platformDb<EventsDatabase>(tx).deleteFrom('webhook_endpoints').execute();
    await platformDb<EventsDatabase>(tx).deleteFrom('events').execute();
  });
});

interface Sent {
  url: string;
  init: RequestInit;
  body: string;
  headers: Headers;
}

/** A fetch that records each request and answers with the statuses given, in turn. */
function recordingFetch(statuses: Array<number | Error>, otherwise = 200) {
  const sent: Sent[] = [];
  const fake = async (input: string | URL | Request, init: RequestInit = {}) => {
    sent.push({ url: String(input), init, body: String(init.body), headers: new Headers(init.headers) });
    const next = statuses.shift() ?? otherwise;
    if (next instanceof Error) throw next;
    return new Response(next === 204 ? null : 'ok', { status: next });
  };
  return { sent, fetch: fake as typeof fetch };
}

async function endpointFor(orgId: string, events?: string[]) {
  const service = createWebhookService({ keyWrapper, lookup: publicLookup });
  return withOrg(database.db, orgId, (tx) =>
    service.create(tx, { url: 'https://hooks.example.com/voice', ...(events === undefined ? {} : { events }) }),
  );
}

async function deliveries() {
  return withPlatform(database.db, (tx) =>
    platformDb<EventsDatabase>(tx)
      .selectFrom('webhook_deliveries')
      .selectAll()
      .select(sql<string>`event_id::text`.as('event_text'))
      .orderBy('created_at')
      .execute(),
  );
}

function options(fetchImpl: typeof fetch, now: () => Date = () => new Date()): DeliverOptions {
  return { db: database.db, keyWrapper, fetch: fetchImpl, lookup: publicLookup, now };
}

describe('Standard Webhooks signatures (10.5)', () => {
  it("is v1 and the base64 HMAC-SHA256 of id.timestamp.body, keyed with the secret's bytes", async () => {
    // Computed independently with Web Crypto, from a secret made at run time (no secret in the repository).
    const secret = newSigningSecret();
    const body = '{"type":"call.ended"}';
    const key = await crypto.subtle.importKey(
      'raw',
      Buffer.from(secret.slice(SECRET_PREFIX.length), 'base64'),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`42.1614265330.${body}`));
    const expected = `v1,${Buffer.from(mac).toString('base64')}`;
    expect(signWebhook(secret, '42', 1614265330, body)).toBe(expected);
    expect(verifyWebhook(secret, '42', 1614265330, body, `v1,bad ${expected}`)).toBe(true);
    expect(verifyWebhook(secret, '43', 1614265330, body, expected)).toBe(false);
    expect(verifyWebhook(newSigningSecret(), '42', 1614265330, body, expected)).toBe(false);
  });
});

describe('delivery', () => {
  it('sends the payload copy, signed, with the event ID as webhook-id; no redirects, a time limit', async () => {
    const { endpoint, secret } = await endpointFor(ORG_A);
    const eventId = await withOrg(database.db, ORG_A, (tx) =>
      sink.emit(tx, { type: 'call.ended', data: EVENT_PAYLOAD_SAMPLES['call.ended'] }),
    );
    const due = await takeDueDeliveries(database.db);
    expect(due).toHaveLength(1);
    expect(due[0]?.orgId).toBe(ORG_A);
    const receiver = recordingFetch([204]);
    const now = new Date('2026-12-09T12:00:00Z');
    const outcome = await deliverOnce(
      options(receiver.fetch, () => now),
      due[0] as never,
    );
    expect(outcome).toEqual({ kind: 'delivered', status: 204 });

    const [request] = receiver.sent;
    expect(request?.url).toBe(endpoint.url);
    expect(request?.init.method).toBe('POST');
    expect(request?.init.redirect).toBe('manual');
    expect(request?.init.signal).toBeInstanceOf(AbortSignal);
    const headers = request?.headers as Headers;
    expect(headers.get(STANDARD_WEBHOOK_HEADERS.id)).toBe(eventId);
    expect(headers.get(STANDARD_WEBHOOK_HEADERS.timestamp)).toBe(String(now.getTime() / 1000));
    expect(
      verifyWebhook(secret, eventId, now.getTime() / 1000, request?.body ?? '', headers.get('webhook-signature') ?? ''),
    ).toBe(true);
    const body = JSON.parse(request?.body ?? '{}');
    expect(body).toMatchObject({
      id: eventId,
      type: 'call.ended',
      org_id: ORG_A,
      data: EVENT_PAYLOAD_SAMPLES['call.ended'],
    });

    const [row] = await deliveries();
    expect(row).toMatchObject({ status: 'delivered', attempts: 1, last_status: 204, next_attempt_at: null });
    // Delivered: never handed out again.
    expect(await takeDueDeliveries(database.db)).toEqual([]);
  });

  it('keeps sending from its own copy after the event row is purged (10.5)', async () => {
    await endpointFor(ORG_A);
    await withOrg(database.db, ORG_A, (tx) =>
      sink.emit(tx, { type: 'message.created', data: EVENT_PAYLOAD_SAMPLES['message.created'] }),
    );
    await withPlatform(database.db, (tx) => platformDb<EventsDatabase>(tx).deleteFrom('events').execute());
    const receiver = recordingFetch([200]);
    const [due] = await takeDueDeliveries(database.db);
    expect((await deliverOnce(options(receiver.fetch), due as never)).kind).toBe('delivered');
    expect(JSON.parse(receiver.sent[0]?.body ?? '{}').type).toBe('message.created');
  });

  it('retries with growing waits, treating a redirect, an error and a timeout as failures, until 72 hours have passed', async () => {
    await endpointFor(ORG_A);
    await withOrg(database.db, ORG_A, (tx) =>
      sink.emit(tx, { type: 'call.started', data: EVENT_PAYLOAD_SAMPLES['call.started'] }),
    );
    const [due] = await takeDueDeliveries(database.db);
    const [created] = await deliveries();
    const start = created?.created_at.getTime() ?? 0;
    let clock = start;
    const receiver = recordingFetch(
      [302, 500, new DOMException('timed out', 'TimeoutError'), new TypeError('reset')],
      503,
    );
    const waits: number[] = [];
    for (;;) {
      const outcome = await deliverOnce(
        options(receiver.fetch, () => new Date(clock)),
        due as never,
      );
      if (outcome.kind !== 'retry') {
        expect(outcome.kind).toBe('failed');
        break;
      }
      waits.push(outcome.nextAttemptAt.getTime() - clock);
      clock = outcome.nextAttemptAt.getTime();
    }
    expect(waits.slice(0, 4)).toEqual([retryDelayMs(1), retryDelayMs(2), retryDelayMs(3), retryDelayMs(4)]);
    expect(waits[1]).toBe(2 * (waits[0] ?? 0));
    expect(Math.max(...waits)).toBeLessThanOrEqual(WEBHOOK_BACKOFF_MAX_MS);
    // Never past the window: the last attempt is within 72 hours of the delivery being queued.
    expect(clock - start).toBeLessThanOrEqual(EVENT_DELIVERY.WEBHOOK_RETRY_WINDOW_MS);
    expect(clock - start).toBeGreaterThan(EVENT_DELIVERY.WEBHOOK_RETRY_WINDOW_MS - WEBHOOK_BACKOFF_MAX_MS);
    const [row] = await deliveries();
    expect(row).toMatchObject({ status: 'failed', attempts: waits.length + 1, next_attempt_at: null });
    expect(row?.last_status).toBe(503);
  });

  it('refuses to send when the host now resolves inside (QUESTIONS.md Q7)', async () => {
    await endpointFor(ORG_A);
    await withOrg(database.db, ORG_A, (tx) =>
      sink.emit(tx, { type: 'call.started', data: EVENT_PAYLOAD_SAMPLES['call.started'] }),
    );
    const [due] = await takeDueDeliveries(database.db);
    const receiver = recordingFetch([200]);
    const outcome = await deliverOnce({ ...options(receiver.fetch), lookup: async () => ['10.0.0.7'] }, due as never);
    expect(outcome.kind).toBe('retry');
    expect(receiver.sent).toHaveLength(0);
  });

  it('leases what it hands out, skips disabled endpoints and fails what is past its window', async () => {
    const on = await endpointFor(ORG_A);
    const off = await endpointFor(ORG_B);
    await withOrg(database.db, ORG_A, (tx) =>
      sink.emit(tx, { type: 'call.started', data: EVENT_PAYLOAD_SAMPLES['call.started'] }),
    );
    await withOrg(database.db, ORG_B, (tx) =>
      sink.emit(tx, { type: 'call.started', data: EVENT_PAYLOAD_SAMPLES['call.started'] }),
    );
    await withOrg(database.db, ORG_B, (tx) =>
      createWebhookService({ keyWrapper, lookup: publicLookup }).update(tx, off.endpoint.id, { enabled: false }),
    );
    const first = await takeDueDeliveries(database.db);
    expect(first.map((due) => due.orgId)).toEqual([ORG_A]);
    // Leased: not handed out again while its job runs.
    expect(await takeDueDeliveries(database.db)).toEqual([]);

    await withPlatform(database.db, (tx) =>
      platformDb<EventsDatabase>(tx)
        .updateTable('webhook_deliveries')
        .set({ retry_until: sql<Date>`now() - interval '1 second'` })
        .execute(),
    );
    await takeDueDeliveries(database.db);
    const rows = await deliveries();
    expect(rows.map((row) => row.status)).toEqual(['failed', 'failed']);
    expect(rows.find((row) => row.endpoint_id === on.endpoint.id)?.status).toBe('failed');
  });

  it("defers without counting an attempt when the key service can't open the secret (QUESTIONS.md Q9)", async () => {
    await endpointFor(ORG_A);
    await withOrg(database.db, ORG_A, (tx) =>
      sink.emit(tx, { type: 'call.ended', data: EVENT_PAYLOAD_SAMPLES['call.ended'] }),
    );
    const [due] = await takeDueDeliveries(database.db);
    const down = {
      wrap: keyWrapper.wrap.bind(keyWrapper),
      unwrap: async () => {
        throw new Error('key service unavailable');
      },
    } as unknown as typeof keyWrapper;
    const receiver = recordingFetch([200]);
    const at = new Date();
    const outcome = await deliverOnce({ ...options(receiver.fetch, () => at), keyWrapper: down }, due as never);
    expect(outcome).toEqual({ kind: 'deferred', nextAttemptAt: new Date(at.getTime() + KEY_OUTAGE_RETRY_MS) });
    expect(receiver.sent).toEqual([]);
    const [row] = await deliveries();
    expect(row).toMatchObject({ status: 'pending', attempts: 0, last_status: null });
    expect(row?.next_attempt_at?.getTime()).toBe(at.getTime() + KEY_OUTAGE_RETRY_MS);
  });

  it("delivers operator events to the operator's endpoints only (contracts Q31)", async () => {
    await endpointFor(ORG_A);
    const { endpoint, secret } = await addOperatorWebhook(
      { db: database.db, keyWrapper, lookup: publicLookup },
      { url: 'https://ops.example.com/hook', events: ['job.dead'] },
    );
    const id = await withPlatform(database.db, (tx) =>
      sink.emit(tx, { type: 'job.dead', data: EVENT_PAYLOAD_SAMPLES['job.dead'] }),
    );
    const due = await takeDueDeliveries(database.db);
    expect(due).toHaveLength(1);
    expect(due[0]?.orgId).toBeNull();
    const receiver = recordingFetch([200]);
    expect((await deliverOnce(options(receiver.fetch), due[0] as never)).kind).toBe('delivered');
    expect(receiver.sent[0]?.url).toBe(endpoint.url);
    const sent = receiver.sent[0] as Sent;
    expect(
      verifyWebhook(
        secret,
        id,
        Number(sent.headers.get('webhook-timestamp')),
        sent.body,
        sent.headers.get('webhook-signature') ?? '',
      ),
    ).toBe(true);
  });
});

describe('where a webhook may point (QUESTIONS.md Q7)', () => {
  it('knows the internal ranges', () => {
    for (const address of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.5.4',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::1',
      '::',
      'fe80::1',
      'fd00::1',
      '::ffff:10.0.0.1',
      '::ffff:7f00:1',
      '64:ff9b::a00:1',
      '2002:a00:1::',
      '2001:db8::1',
    ]) {
      expect([address, isInternalAddress(address)]).toEqual([address, true]);
    }
    for (const address of ['93.184.215.14', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
      expect([address, isInternalAddress(address)]).toEqual([address, false]);
    }
  });

  it('refuses a name with any internal address, and one that does not resolve', async () => {
    await expect(
      checkWebhookUrl('https://a.example.com/', async () => ['93.184.215.14', '10.0.0.1']),
    ).rejects.toThrow();
    await expect(checkWebhookUrl('https://a.example.com/', async () => [])).rejects.toThrow();
    await expect(
      checkWebhookUrl('https://a.example.com/', async () => {
        throw new Error('ENOTFOUND');
      }),
    ).rejects.toThrow();
    expect((await checkWebhookUrl('https://a.example.com/x', publicLookup)).toString()).toBe('https://a.example.com/x');
  });
});

describe('jobs', () => {
  it('declares its jobs for the runner (packages/jobs)', () => {
    const collected = collectJobs([{ package: '@devresponse/voice-events', jobs }]);
    expect(collected.map((job) => job.name).sort()).toEqual([
      'events.purge',
      'events.webhook_deliver',
      'events.webhook_dispatch',
    ]);
  });

  it('delivers through the job, reading the key wrapper and overrides from the Services it ran with', async () => {
    const { endpoint } = await endpointFor(ORG_A);
    await withOrg(database.db, ORG_A, (tx) =>
      sink.emit(tx, { type: 'call.ended', data: EVENT_PAYLOAD_SAMPLES['call.ended'] }),
    );
    const [due] = await takeDueDeliveries(database.db);
    const receiver = recordingFetch([200]);
    const services = testServices(database.db, {
      keys: keyWrapper,
      overrides: { fetch: receiver.fetch, lookup: publicLookup },
    });
    const job = {
      data: { deliveryId: due?.deliveryId, orgId: ORG_A },
      db: database.db,
      logger: silentLogger,
      services,
    };
    await deliverWebhook.run(job as never);
    expect(receiver.sent.map((sent) => sent.url)).toEqual([endpoint.url]);
    expect((await deliveries())[0]?.status).toBe('delivered');
    // A runner started without services fails the attempt, and the row waits for its next lease.
    await expect(deliverWebhook.run({ ...job, services: undefined } as never)).rejects.toThrow();
  });

  it('purges events after 24 hours and finished deliveries after the log retention (8; QUESTIONS.md Q10)', async () => {
    await endpointFor(ORG_A);
    const first = await withOrg(database.db, ORG_A, (tx) =>
      sink.emit(tx, { type: 'call.started', data: EVENT_PAYLOAD_SAMPLES['call.started'] }),
    );
    const second = await withOrg(database.db, ORG_A, (tx) =>
      sink.emit(tx, { type: 'call.ended', data: EVENT_PAYLOAD_SAMPLES['call.ended'] }),
    );
    await withPlatform(database.db, (tx) =>
      platformDb<EventsDatabase>(tx)
        .updateTable('webhook_deliveries')
        .set({ status: 'delivered' })
        .where('event_id', '=', first)
        .execute(),
    );
    const hour = 3_600_000;
    expect(await purgeExpired(database.db)).toEqual({ events: 0, deliveries: 0 });
    expect(await purgeExpired(database.db, new Date(Date.now() + 23 * hour))).toEqual({ events: 0, deliveries: 0 });
    expect(await purgeExpired(database.db, new Date(Date.now() + 25 * hour))).toEqual({ events: 2, deliveries: 0 });
    // A delivery still pending is kept however old; a finished one goes after 30 days.
    expect(await purgeExpired(database.db, new Date(Date.now() + 31 * 24 * hour))).toEqual({
      events: 0,
      deliveries: 1,
    });
    expect((await deliveries()).map((row) => row.event_text)).toEqual([second]);
  });
});

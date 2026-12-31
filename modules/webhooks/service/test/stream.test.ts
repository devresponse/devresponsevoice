// The live events streams against Postgres 18 (design 10.9): commit order, isolation between
// organizations, the operator stream, the per-token filter, Last-Event-ID replay, heartbeats and the
// end of the stream when the token expires.

import type { Services } from '@devresponse/voice-api-kit';
import {
  type EventId,
  type EventInput,
  type KitCaller,
  METRICS,
  type OrgEventType,
} from '@devresponse/voice-contracts';
import { FakeKeyWrapper } from '@devresponse/voice-contracts/fakes';
import { EVENT_PAYLOAD_SAMPLES } from '@devresponse/voice-contracts/suites';
import { type MetricsRecorder, recordMetrics } from '@devresponse/voice-core/testing';
import { FakeNotifications, orgDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { eventHubFor, stopEventHub } from '../src/context.ts';
import { EventHub } from '../src/hub.ts';
import { eventStreamResponse } from '../src/stream.ts';
import {
  asPlatformWebhooks,
  caller,
  emittingSink,
  eventsApp,
  OPERATOR_ORG,
  ORG_A,
  ORG_B,
  publicLookup,
  request,
  SseReader,
  sleep,
  testServices,
} from './helpers.ts';

const database = useTestDatabase();
const sink = emittingSink();

beforeAll(async () => {
  await database.ready();
  for (const org of [ORG_A, ORG_B, OPERATOR_ORG]) await database.seedOrg(org);
});

let hub: EventHub;
let readers: SseReader[] = [];

beforeEach(async () => {
  await asPlatformWebhooks(database.db, (trx) => trx.deleteFrom('webhooks.events').execute());
  hub = new EventHub({ db: database.db, pollIntervalMs: 50 });
});

afterEach(async () => {
  for (const reader of readers) await reader.close();
  readers = [];
  hub.stop();
  // A failed test may leave its transactions open; they would hold the horizon back for every later
  // test, and for other test files on the same server.
  for (const pending of openTransactions.splice(0)) await pending.commit().catch(() => {});
});

const openTransactions: Array<{ commit(): Promise<void> }> = [];

function sample<T extends OrgEventType>(type: T): EventInput<T> {
  return { type, data: structuredClone(EVENT_PAYLOAD_SAMPLES[type]) } as EventInput<T>;
}

function emitIn(orgId: string, type: OrgEventType): Promise<EventId> {
  return withOrg(database.db, orgId, (tx) => sink.emit(tx, sample(type)));
}

/** call.ended for another call than the samples' (whose events would wait for an open one's). */
function emitOtherCallEnded(): Promise<EventId> {
  const data = { ...structuredClone(EVENT_PAYLOAD_SAMPLES['call.ended']), call_id: 'call_other' };
  return withOrg(database.db, ORG_A, (tx) => sink.emit(tx, { type: 'call.ended', data }));
}

/** Opens a transaction as `orgId`, runs `first` in it, and keeps it open until `commit()`. */
async function openTransaction(orgId: string, first: (tx: never) => Promise<EventId | undefined>) {
  let commit = (): void => {};
  const committed = new Promise<void>((resolve) => {
    commit = resolve;
  });
  let resolveFirst: (value: EventId | undefined) => void = () => {};
  let rejectFirst: (error: unknown) => void = () => {};
  const firstDone = new Promise<EventId | undefined>((resolve, reject) => {
    resolveFirst = resolve;
    rejectFirst = reject;
  });
  let more: Array<{ work: (tx: never) => Promise<unknown>; done: (value: unknown) => void }> = [];
  let poke = (): void => {};
  const finished = withOrg(database.db, orgId, async (tx) => {
    try {
      resolveFirst(await first(tx as never));
    } catch (error) {
      rejectFirst(error);
      throw error;
    }
    let open = true;
    void committed.then(() => {
      open = false;
      poke();
    });
    while (open || more.length > 0) {
      const batch = more;
      more = [];
      for (const step of batch) step.done(await step.work(tx as never));
      if (open && more.length === 0) await new Promise<void>((resolve) => (poke = resolve));
    }
  });
  const handle = {
    first: await firstDone,
    run<T>(work: (tx: never) => Promise<T>): Promise<T> {
      return new Promise<T>((resolve) => {
        more.push({ work, done: resolve as (value: unknown) => void });
        poke();
      });
    },
    commit: async () => {
      commit();
      await finished;
    },
  };
  openTransactions.push(handle);
  return handle;
}

async function openOnHub(scope: Parameters<EventHub['open']>[0], lastEventId?: EventId) {
  const got: EventId[] = [];
  const subscription = await hub.open(scope, lastEventId, (envelope) => {
    got.push(envelope.id);
    return true;
  });
  return { got, subscription };
}

const everything = { kind: 'org' as const, orgId: ORG_A, accepts: () => true };

describe('the safe-horizon reader (10.9 "Ordering")', () => {
  it('never skips an earlier event that commits after a later one: on the stream and on replay', async () => {
    const anchor = await emitIn(ORG_A, 'message.created');
    // From the anchor, not from now: a stream opened from now may also get events committed just
    // before it, while a transaction elsewhere (another test file) holds the horizon back.
    const stream = await openOnHub(everything, anchor);
    // T1 writes event 1 and stays open; T2 writes event 2 and commits first.
    const t1 = await openTransaction(ORG_A, (tx) => sink.emit(tx as never, sample('call.started')));
    // Another call: an event of the same call would wait for T1 (emit's per-aggregate version lock).
    const second = await emitOtherCallEnded();
    await sleep(300);
    // Event 2 is committed, but event 1 below it is not: the stream must hold event 2 back.
    expect(stream.got).toEqual([]);

    await t1.commit();
    await waitFor(() => stream.got.length === 2);
    expect(stream.got).toEqual([t1.first, second]);

    // A client that saw only the event before both resumes from it and gets both.
    const replay = await openOnHub(everything, anchor);
    await waitFor(() => replay.got.length === 2);
    expect(replay.got).toEqual([t1.first, second]);
  });

  it('never skips an event whose transaction began first but committed last, though its ID is lower', async () => {
    // A takes its transaction ID first; B then writes event N and A writes event N+1. A commits while
    // B is open, so N+1 is readable before N commits. A cursor on IDs alone would skip N for good.
    const a = await openTransaction(ORG_A, async (tx) => {
      await sql`select pg_current_xact_id()`.execute(orgDb(tx as never));
      return undefined;
    });
    const b = await openTransaction(ORG_A, (tx) => sink.emit(tx as never, sample('message.created')));
    const later = await a.run((tx) => sink.emit(tx, sample('appointment.created')));
    const stream = await openOnHub(everything, undefined);
    const watching = await openOnHub(everything, undefined);
    await a.commit();
    await waitFor(() => stream.got.length === 1);
    expect(stream.got).toEqual([later]);
    const earlier = b.first ?? '';
    expect(BigInt(earlier) < BigInt(later)).toBe(true);

    // A client that saw `later` disconnects; B commits; the client resumes with Last-Event-ID.
    watching.subscription.close();
    await b.commit();
    await waitFor(() => stream.got.length === 2);
    expect(stream.got).toEqual([later, earlier]);
    const resumed = await openOnHub(everything, later);
    await waitFor(() => resumed.got.length === 1);
    expect(resumed.got).toEqual([earlier]);
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await sleep(20);
  }
}

/**
 * Waits until the transaction that wrote event `id` is below the server's horizon: until every
 * transaction that began before it, in any database on the server, has ended.
 */
async function belowHorizon(id: EventId, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const passed = await asPlatformWebhooks(database.db, async (trx) => {
      const { rows } = await sql<{ passed: boolean }>`
        select xid < pg_snapshot_xmin(pg_current_snapshot()) as passed from webhooks.events where id = ${id}::bigint
      `.execute(trx);
      return rows[0]?.passed === true;
    });
    if (passed) return;
    if (Date.now() > deadline) throw new Error('timed out');
    await sleep(20);
  }
}

describe('a stream resuming from an unknown Last-Event-ID (QUESTIONS.md Q2)', () => {
  it('never holds back the other streams, even when a full batch lies under its floor', async () => {
    hub.stop();
    hub = new EventHub({ db: database.db, pollIntervalMs: 50, batchSize: 5 });
    const below: EventId[] = [];
    for (let i = 0; i < 5; i += 1) below.push(await emitIn(ORG_A, 'call.updated'));
    // Another organization's ID: unknown in A's scope, so it becomes the floor stream's floor.
    const theirs = await emitIn(ORG_B, 'call.started');
    const above = await emitIn(ORG_A, 'call.ended');
    // The normal stream first, so the hub's first read for the floor stream already spans both.
    const normal = await openOnHub(everything);
    await sleep(120);
    const floored = await openOnHub(everything, theirs);
    const later: EventId[] = [];
    for (let i = 0; i < 6; i += 1) later.push(await emitIn(ORG_A, 'message.created'));
    await waitFor(() => later.every((id) => normal.got.includes(id) && floored.got.includes(id)));
    await sleep(150);
    // A stream opened without Last-Event-ID starts at the horizon, which a transaction elsewhere (another
    // test file) can hold back, so it may also get events from just before it opened.
    expect(normal.got.slice(-later.length)).toEqual(later);
    expect(floored.got).toEqual([above, ...later]);
    for (const id of below) expect(floored.got).not.toContain(id);
  });

  it('resumes from now when the ID is above every event, or above the largest bigint', async () => {
    await emitIn(ORG_A, 'call.started');
    const future = await openOnHub(everything, '999999999999' as EventId);
    const huge = await openOnHub(everything, '9999999999999999999' as EventId);
    const next = await emitIn(ORG_A, 'call.ended');
    await waitFor(() => future.got.includes(next) && huge.got.includes(next));
    expect(future.got.at(-1)).toBe(next);
    expect(huge.got.at(-1)).toBe(next);
  });
});

describe('the streams over HTTP (10.9)', () => {
  const callers: Record<string, KitCaller> = {};
  let services: Services;

  beforeEach(() => {
    services = testServices(database.db, { keys: new FakeKeyWrapper(), overrides: { hub, lookup: publicLookup } });
    callers.a = caller(['voice.calls.read', 'voice.knowledge.manage'], { org: ORG_A });
    callers.aCallsOnly = caller(['voice.calls.read'], { org: ORG_A });
    callers.b = caller(['voice.calls.read', 'voice.knowledge.manage'], { org: ORG_B });
    callers.ops = caller(['voice.ops.read'], { org: OPERATOR_ORG });
    callers.opsManage = caller(['voice.ops.manage', 'voice.ops.read'], { org: OPERATOR_ORG });
    callers.shortLived = caller(['voice.calls.read'], { org: ORG_A, expiresInMs: 400 });
  });

  const app = () => eventsApp(callers, services);

  async function open(token: string, path = '/v1/events/stream', headers: Record<string, string> = {}) {
    const response = await app().app.fetch(request('GET', path, { token, headers }));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/);
    const reader = new SseReader(response);
    readers.push(reader);
    return reader;
  }

  it("shows one organization its own events and never another's", async () => {
    const a = await open('a');
    const b = await open('b');
    const fromA = await emitIn(ORG_A, 'call.started');
    const fromB = await emitIn(ORG_B, 'call.ended');
    await a.until(() => a.events.length >= 1);
    await b.until(() => b.events.length >= 1);
    await sleep(200);
    expect(a.events.map((e) => e.id)).toEqual([fromA]);
    expect(b.events.map((e) => e.id)).toEqual([fromB]);
    expect(a.events[0]).toMatchObject({
      event: 'call.started',
      data: { id: fromA, org_id: ORG_A, type: 'call.started' },
    });
    expect(b.events[0]?.data.org_id).toBe(ORG_B);
  });

  it("sends an operator event only on the operator stream, which also carries every organization's call events (contracts Q30)", async () => {
    const a = await open('a');
    const ops = await open('ops', '/v1/ops/events/stream');
    const call = await emitIn(ORG_B, 'call.started');
    const turn = await emitIn(ORG_A, 'call.turn');
    const vendor = await withPlatform(database.db, (tx) =>
      sink.emit(tx, { type: 'vendor.failover', data: EVENT_PAYLOAD_SAMPLES['vendor.failover'] }),
    );
    const dead = await withPlatform(database.db, (tx) =>
      sink.emit(tx, { type: 'job.dead', data: EVENT_PAYLOAD_SAMPLES['job.dead'] }),
    );
    await ops.until(() => ops.events.length >= 3);
    await a.until(() => a.events.length >= 1);
    await sleep(200);
    // call.turn is caller content: never on the operator stream (contracts Q30).
    expect(ops.events.map((e) => e.id)).toEqual([call, vendor, dead]);
    expect(ops.events[1]?.data.org_id).toBeNull();
    expect(a.events.map((e) => e.id)).toEqual([turn]);
  });

  it('sends each event only when the token may read its object (12 "Events stream"; contracts Q45)', async () => {
    const reader = await open('aCallsOnly');
    const document = await emitIn(ORG_A, 'knowledge_document.created');
    const call = await emitIn(ORG_A, 'call.updated');
    const search = await emitIn(ORG_A, 'search_index.progress');
    await reader.until(() => reader.events.length >= 1);
    await sleep(200);
    expect(reader.events.map((e) => e.id)).toEqual([call]);
    expect([document, search]).not.toContain(reader.events[0]?.id);
  });

  it('ends every stream when the hub stops, and refuses new ones, so a closing server lets go of them', async () => {
    const reader = await open('a');
    hub.stop();
    await waitFor(() => reader.ended);
    const late = await app().app.fetch(request('GET', '/v1/events/stream', { token: 'a' }));
    expect(late.status).toBe(503);
  });

  it('replays what the client missed from Last-Event-ID (10.9 "Reconnect")', async () => {
    const first = await emitIn(ORG_A, 'call.started');
    const second = await emitIn(ORG_A, 'call.turn');
    const third = await emitIn(ORG_A, 'call.ended');
    await emitIn(ORG_B, 'call.started');
    const reader = await open('a', '/v1/events/stream', { 'last-event-id': first });
    await reader.until(() => reader.events.length >= 2);
    await sleep(200);
    expect(reader.events.map((e) => e.id)).toEqual([second, third]);
  });

  it("can't resume from another organization's event", async () => {
    const theirs = await emitIn(ORG_B, 'call.started');
    const mine = await emitIn(ORG_A, 'call.ended');
    // The ID is not this organization's, so its place is unknown: everything newer that A may see.
    const reader = await open('a', '/v1/events/stream', { 'last-event-id': theirs });
    await reader.until(() => reader.events.length >= 1);
    await sleep(200);
    expect(reader.events.map((e) => e.id)).toEqual([mine]);
  });

  it('shows staff acting for an organization only that organization, as the act-as rule allows', async () => {
    const reader = await open('opsManage', '/v1/events/stream', { 'dr-act-as': ORG_B });
    await emitIn(ORG_A, 'call.started');
    const theirs = await emitIn(ORG_B, 'message.created');
    await reader.until(() => reader.events.length >= 1);
    await sleep(200);
    expect(reader.events.map((e) => e.id)).toEqual([theirs]);
  });

  it('refuses the operator stream to an organization token, and the organization stream to ops keys alone', async () => {
    expect((await app().app.fetch(request('GET', '/v1/ops/events/stream', { token: 'a' }))).status).toBe(403);
    expect((await app().app.fetch(request('GET', '/v1/events/stream', { token: 'ops' }))).status).toBe(403);
  });

  it('ends the stream when the token expires (10.9 "Auth")', async () => {
    const reader = await open('shortLived');
    await reader.until(() => reader.ended, 3_000);
    expect(reader.ended).toBe(true);
    expect(hub.size).toBe(0);
  });

  it('wakes the hub through Services.notifications, and stops listening when the hub stops (QUESTIONS.md Q8)', async () => {
    const notifications = new FakeNotifications();
    services = testServices(database.db, { keys: new FakeKeyWrapper(), notifications });
    const reader = await open('a');
    await waitFor(() => notifications.listeners('events') === 1);
    const id = await emitIn(ORG_A, 'call.started');
    notifications.notify('events');
    await reader.until(() => reader.events.length >= 1);
    expect(reader.events.map((e) => e.id)).toEqual([id]);
    stopEventHub(services);
    await waitFor(() => notifications.listeners('events') === 0);
  });

  it('makes one hub per Services on the first stream, and stops it on shutdown', async () => {
    services = testServices(database.db, { keys: new FakeKeyWrapper() });
    const reader = await open('a');
    const own = eventHubFor(services);
    expect(eventHubFor(services)).toBe(own);
    expect(own).not.toBe(hub);
    expect(own.size).toBe(1);
    const id = await emitIn(ORG_A, 'call.started');
    await reader.until(() => reader.events.length >= 1);
    expect(reader.events.map((e) => e.id)).toEqual([id]);
    stopEventHub(services);
    expect(own.size).toBe(0);
    await waitFor(() => reader.ended);
    // The same hub, stopped: a new one would keep the closing server open.
    expect(eventHubFor(services)).toBe(own);
  });
});

describe('events stream lag (13.4; QUESTIONS.md Q16)', () => {
  let recorder: MetricsRecorder;
  beforeEach(() => {
    recorder = recordMetrics();
  });
  afterEach(() => {
    recorder.stop();
  });

  async function openStream(scope: Parameters<EventHub['open']>[0], lastEventId?: EventId) {
    const response = await eventStreamResponse({
      hub,
      scope,
      ...(lastEventId === undefined ? {} : { lastEventId }),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const reader = new SseReader(response);
    readers.push(reader);
    return reader;
  }

  it('records one point per live event and stream, as org or ops, counting the wait for the horizon', async () => {
    const org = await openStream(everything);
    const ops = await openStream({ kind: 'operator' });
    // T1 stays open, so event 2 waits for the horizon although it committed at once.
    const t1 = await openTransaction(ORG_A, (tx) => sink.emit(tx as never, sample('call.started')));
    // Another call: an event of the same call would wait for T1 (emit's per-aggregate version lock).
    await emitOtherCallEnded();
    await sleep(300);
    await t1.commit();
    await org.until(() => org.events.length >= 2);
    await ops.until(() => ops.events.length >= 2);
    await sleep(100);
    const points = recorder.points(METRICS.EVENTS_STREAM_LAG);
    expect(points.map((p) => p.attributes.stream).sort()).toEqual(['ops', 'ops', 'org', 'org']);
    for (const point of points) expect(point.value).toBeGreaterThanOrEqual(0);
    // Both waited for T1: event 1's own transaction, event 2 the horizon.
    expect(Math.min(...points.map((p) => p.value))).toBeGreaterThanOrEqual(250);
  });

  it('leaves out the events a stream replays after a reconnect', async () => {
    const first = await emitIn(ORG_A, 'call.started');
    await emitIn(ORG_A, 'call.updated');
    const last = await emitIn(ORG_A, 'call.ended');
    // A replay is a row below the horizon when the stream opens. A transaction elsewhere (another test
    // file on the same server) can hold the horizon back, and the stream would then take these rows
    // as live, so the test waits for the horizon to pass them first.
    await belowHorizon(last);
    const resumed = await openStream(everything, first);
    await resumed.until(() => resumed.events.length >= 2);
    await sleep(100);
    expect(recorder.points(METRICS.EVENTS_STREAM_LAG)).toEqual([]);
    await emitIn(ORG_A, 'message.created');
    await resumed.until(() => resumed.events.length >= 3);
    const points = recorder.points(METRICS.EVENTS_STREAM_LAG);
    expect(points).toHaveLength(1);
    expect(points[0]?.attributes).toEqual({ stream: 'org' });
  });
});

describe('one stream response', () => {
  it('sends a comment heartbeat while idle (10.9 "Liveness")', async () => {
    const response = await eventStreamResponse({
      hub,
      scope: everything,
      expiresAt: new Date(Date.now() + 60_000),
      heartbeatMs: 50,
    });
    const reader = new SseReader(response);
    readers.push(reader);
    await reader.until(() => reader.comments >= 3);
    expect(reader.events).toEqual([]);
  });

  it('closes the hub subscription when the client goes away', async () => {
    const response = await eventStreamResponse({ hub, scope: everything, expiresAt: new Date(Date.now() + 60_000) });
    const reader = new SseReader(response);
    expect(hub.size).toBe(1);
    await reader.close();
    await waitFor(() => hub.size === 0);
  });
});

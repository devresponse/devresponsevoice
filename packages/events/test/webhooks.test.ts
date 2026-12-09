// The /v1/webhooks routes against Postgres 18 (10.4 "Webhooks"; docs/briefs QUESTIONS.md Q6): the
// secret shown once and kept as an envelope, isolation between organizations, DR-Act-As read-only
// (contracts Q242), If-Match, the delivery log and replay, and the operator's own endpoints.

import type { KitCaller, OrgTransaction } from '@devresponse/voice-contracts';
import { FakeKeyWrapper } from '@devresponse/voice-contracts/fakes';
import { EVENT_PAYLOAD_SAMPLES } from '@devresponse/voice-contracts/suites';
import { orgDb, platformDb, withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeAll, beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { addOperatorWebhook, listOperatorWebhooks } from '../src/operator.ts';
import { configureEvents, type EventsRuntime, eventsRuntime } from '../src/runtime.ts';
import { openSecret, SECRET_PREFIX } from '../src/secrets.ts';
import { createEventSink } from '../src/sink.ts';
import type { EventsDatabase } from '../src/tables.ts';
import { caller, eventsApp, OPERATOR_ORG, ORG_A, ORG_B, publicLookup, request } from './helpers.ts';

const database = useTestDatabase();
const keyWrapper = new FakeKeyWrapper();
const callers: Record<string, KitCaller> = {
  a: caller(['voice.credentials.manage'], { org: ORG_A }),
  aReader: caller(['voice.calls.read'], { org: ORG_A }),
  b: caller(['voice.credentials.manage'], { org: ORG_B }),
  staff: caller(['voice.ops.manage', 'voice.ops.read'], { org: OPERATOR_ORG }),
};
let runtime: EventsRuntime;
const app = () => eventsApp(callers, () => runtime).app;

function orgTrx(tx: OrgTransaction) {
  return orgDb<EventsDatabase>(tx);
}

beforeAll(async () => {
  await database.ready();
  for (const org of [ORG_A, ORG_B, OPERATOR_ORG]) await database.seedOrg(org);
});

beforeEach(async () => {
  runtime = { db: database.db, keyWrapper, lookup: publicLookup };
  await withPlatform(database.db, (tx) => platformDb<EventsDatabase>(tx).deleteFrom('webhook_endpoints').execute());
});

async function create(token: string, body: unknown) {
  return app().fetch(request('POST', '/v1/webhooks', { token, body }));
}

describe('/v1/webhooks', () => {
  it('adds an endpoint and shows its secret once, keeping it encrypted (10.4; QUESTIONS.md Q3)', async () => {
    const response = await create('a', { url: 'https://hooks.example.com/voice', events: ['call.ended'] });
    expect(response.status).toBe(201);
    const created = (await response.json()) as Record<string, unknown>;
    expect(created).toMatchObject({
      url: 'https://hooks.example.com/voice',
      events: ['call.ended'],
      enabled: true,
    });
    const secret = String(created.secret);
    expect(secret.startsWith(SECRET_PREFIX)).toBe(true);
    expect(Buffer.from(secret.slice(SECRET_PREFIX.length), 'base64')).toHaveLength(32);
    expect(created.secret_last4).toBe(secret.slice(-4));
    expect(response.headers.get('location')).toBe(`/v1/webhooks/${created.id}`);

    const read = (await (
      await app().fetch(request('GET', `/v1/webhooks/${created.id}`, { token: 'a' }))
    ).json()) as Record<string, unknown>;
    expect(read.secret).toBeUndefined();
    expect(read.secret_last4).toBe(secret.slice(-4));

    // At rest: an envelope that holds no trace of the secret and opens only for its own row.
    const row = await withOrg(database.db, ORG_A, (tx) =>
      orgTrx(tx).selectFrom('webhook_endpoints').select(['secret_ciphertext']).executeTakeFirstOrThrow(),
    );
    const stored = Buffer.from(row.secret_ciphertext);
    expect(stored.includes(Buffer.from(secret))).toBe(false);
    expect(stored.includes(Buffer.from(secret.slice(SECRET_PREFIX.length), 'base64'))).toBe(false);
    expect(await openSecret(keyWrapper, String(created.id), row.secret_ciphertext)).toBe(secret);
    await expect(openSecret(keyWrapper, 'whe_other', row.secret_ciphertext)).rejects.toThrow();
  });

  it('refuses a URL that is not https or points inside (QUESTIONS.md Q7)', async () => {
    for (const url of [
      'http://hooks.example.com/voice',
      'https://127.0.0.1/hook',
      'https://10.1.2.3/hook',
      'https://[::1]/hook',
      'https://localhost/hook',
      'https://user:pass@hooks.example.com/hook',
      'https://metadata/hook',
    ]) {
      const response = await create('a', { url });
      expect([url, response.status]).toEqual([url, 422]);
    }
    runtime = { ...runtime, lookup: async () => ['169.254.169.254'] };
    expect((await create('a', { url: 'https://rebound.example.com/hook' })).status).toBe(422);
  });

  it('refuses an event that is not sent to webhooks (10.5)', async () => {
    expect((await create('a', { url: 'https://hooks.example.com/voice', events: ['call.turn'] })).status).toBe(422);
  });

  it("keeps organizations apart: one never sees or changes another's endpoints", async () => {
    const mine = (await (await create('a', { url: 'https://a.example.com/hook' })).json()) as { id: string };
    await create('b', { url: 'https://b.example.com/hook' });
    const listB = (await (await app().fetch(request('GET', '/v1/webhooks', { token: 'b' }))).json()) as {
      items: Array<{ id: string }>;
    };
    expect(listB.items).toHaveLength(1);
    expect(listB.items.map((item) => item.id)).not.toContain(mine.id);
    expect((await app().fetch(request('GET', `/v1/webhooks/${mine.id}`, { token: 'b' }))).status).toBe(404);
    expect(
      (await app().fetch(request('PATCH', `/v1/webhooks/${mine.id}`, { token: 'b', body: { enabled: false } }))).status,
    ).toBe(404);
    expect((await app().fetch(request('DELETE', `/v1/webhooks/${mine.id}`, { token: 'b' }))).status).toBe(404);
  });

  it('pages the list with a cursor, every endpoint once', async () => {
    const urls: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      urls.push(`https://a.example.com/hook/${i}`);
      await create('a', { url: urls[i] });
    }
    type Page = { items: Array<{ url: string }>; next_cursor: string | null };
    const first = (await (await app().fetch(request('GET', '/v1/webhooks?limit=2', { token: 'a' }))).json()) as Page;
    expect(first.items).toHaveLength(2);
    expect(first.next_cursor).not.toBeNull();
    const second = (await (
      await app().fetch(request('GET', `/v1/webhooks?limit=2&cursor=${first.next_cursor}`, { token: 'a' }))
    ).json()) as Page;
    expect(second.items).toHaveLength(1);
    expect(second.next_cursor).toBeNull();
    expect([...first.items, ...second.items].map((item) => item.url).sort()).toEqual(urls);
    expect((await app().fetch(request('GET', '/v1/webhooks?cursor=bm90LWEtY3Vyc29y', { token: 'a' }))).status).toBe(
      422,
    );
  });

  it('changes and removes an endpoint, guarded by If-Match', async () => {
    const created = (await (await create('a', { url: 'https://a.example.com/hook' })).json()) as { id: string };
    const got = await app().fetch(request('GET', `/v1/webhooks/${created.id}`, { token: 'a' }));
    const etag = got.headers.get('etag') ?? '';
    const stale = await app().fetch(
      request('PATCH', `/v1/webhooks/${created.id}`, {
        token: 'a',
        headers: { 'if-match': '"old"' },
        body: { enabled: false },
      }),
    );
    expect(stale.status).toBe(412);
    const patched = await app().fetch(
      request('PATCH', `/v1/webhooks/${created.id}`, {
        token: 'a',
        headers: { 'if-match': etag },
        body: { enabled: false, events: ['message.created'], url: 'https://a.example.com/new' },
      }),
    );
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({
      enabled: false,
      events: ['message.created'],
      url: 'https://a.example.com/new',
    });
    expect(
      (
        await app().fetch(
          request('PATCH', `/v1/webhooks/${created.id}`, { token: 'a', body: { url: 'https://10.0.0.1/x' } }),
        )
      ).status,
    ).toBe(422);
    expect((await app().fetch(request('DELETE', `/v1/webhooks/${created.id}`, { token: 'a' }))).status).toBe(204);
    expect((await app().fetch(request('GET', `/v1/webhooks/${created.id}`, { token: 'a' }))).status).toBe(404);
  });

  it('needs voice.credentials.manage (10.4 "Webhooks")', async () => {
    expect((await app().fetch(request('GET', '/v1/webhooks', { token: 'aReader' }))).status).toBe(403);
    expect((await create('aReader', { url: 'https://a.example.com/hook' })).status).toBe(403);
  });

  it('lets staff acting for an organization read its webhooks but never change them (contracts Q242)', async () => {
    const created = (await (await create('a', { url: 'https://a.example.com/hook' })).json()) as { id: string };
    const actAs = { 'dr-act-as': ORG_A };
    expect((await app().fetch(request('GET', '/v1/webhooks', { token: 'staff', headers: actAs }))).status).toBe(200);
    expect(
      (await app().fetch(request('GET', `/v1/webhooks/${created.id}`, { token: 'staff', headers: actAs }))).status,
    ).toBe(200);
    const writes = [
      request('POST', '/v1/webhooks', { token: 'staff', headers: actAs, body: { url: 'https://evil.example.com/' } }),
      request('PATCH', `/v1/webhooks/${created.id}`, {
        token: 'staff',
        headers: actAs,
        body: { url: 'https://evil.example.com/' },
      }),
      request('DELETE', `/v1/webhooks/${created.id}`, { token: 'staff', headers: actAs }),
      request('POST', `/v1/webhooks/${created.id}/deliveries/whd_x/replay`, { token: 'staff', headers: actAs }),
    ];
    for (const write of writes) expect((await app().fetch(write)).status).toBe(403);
  });

  it("lists an endpoint's deliveries and replays one with a fresh window (QUESTIONS.md Q6)", async () => {
    const created = (await (await create('a', { url: 'https://a.example.com/hook' })).json()) as { id: string };
    const sink = createEventSink();
    const eventId = await withOrg(database.db, ORG_A, (tx) =>
      sink.emit(tx, { type: 'call.ended', data: EVENT_PAYLOAD_SAMPLES['call.ended'] }),
    );
    await withPlatform(database.db, (tx) =>
      platformDb<EventsDatabase>(tx)
        .updateTable('webhook_deliveries')
        .set({ status: 'failed', attempts: 7, last_status: 500, next_attempt_at: null })
        .execute(),
    );
    const log = (await (
      await app().fetch(request('GET', `/v1/webhooks/${created.id}/deliveries`, { token: 'a' }))
    ).json()) as { items: Array<Record<string, unknown>> };
    expect(log.items).toHaveLength(1);
    expect(log.items[0]).toMatchObject({
      event_id: eventId,
      event_type: 'call.ended',
      status: 'failed',
      attempts: 7,
      last_status_code: 500,
      next_attempt_at: null,
    });
    const deliveryId = String(log.items[0]?.id);
    const replayed = await app().fetch(
      request('POST', `/v1/webhooks/${created.id}/deliveries/${deliveryId}/replay`, { token: 'a' }),
    );
    expect(replayed.status).toBe(202);
    expect(await replayed.json()).toMatchObject({ id: deliveryId, status: 'pending', attempts: 0 });
    // Another organization can't reach it.
    expect((await app().fetch(request('GET', `/v1/webhooks/${created.id}/deliveries`, { token: 'b' }))).status).toBe(
      404,
    );
    expect(
      (await app().fetch(request('POST', `/v1/webhooks/${created.id}/deliveries/${deliveryId}/replay`, { token: 'b' })))
        .status,
    ).toBe(404);
  });

  it('answers 503 until the server configures this package', async () => {
    configureEvents(null);
    const unconfigured = eventsApp(callers, eventsRuntime).app;
    expect((await unconfigured.fetch(request('GET', '/v1/webhooks', { token: 'a' }))).status).toBe(503);
    configureEvents(runtime);
    expect((await unconfigured.fetch(request('GET', '/v1/webhooks', { token: 'a' }))).status).toBe(200);
    configureEvents(null);
  });
});

describe("the operator's endpoints (QUESTIONS.md Q5)", () => {
  it('are rows no organization can see, written only as the platform', async () => {
    const { endpoint } = await addOperatorWebhook(
      { db: database.db, keyWrapper, lookup: publicLookup },
      { url: 'https://ops.example.com/hook', events: ['job.dead'] },
    );
    expect(
      (await listOperatorWebhooks({ db: database.db, keyWrapper, lookup: publicLookup })).map((item) => item.id),
    ).toEqual([endpoint.id]);
    const seenByOrg = await withOrg(database.db, ORG_A, (tx) =>
      orgTrx(tx).selectFrom('webhook_endpoints').select('id').execute(),
    );
    expect(seenByOrg).toEqual([]);
    // An organization can't write one with a null org_id either.
    await expect(
      withOrg(database.db, ORG_A, (tx) =>
        orgTrx(tx)
          .insertInto('webhook_endpoints')
          .values({
            id: 'whe_forged',
            org_id: null,
            url: 'https://evil.example.com/',
            secret_ciphertext: new Uint8Array([1]),
            secret_last4: 'abcd',
          })
          .execute(),
      ),
    ).rejects.toThrow();
  });
});

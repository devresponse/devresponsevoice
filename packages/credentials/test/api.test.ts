// /v1/credentials and /v1/ops/credentials through the API kit (10.4, 7.5 "Access"), the jobs (7.5
// "Validation"), and the listener that clears the cache on `NOTIFY credentials_changed` (7.5 "Cache").

import { createApiApp, type KitTokenVerifier } from '@devresponse/voice-api-kit';
import type { KitCaller, OrgId, VoicePermission } from '@devresponse/voice-contracts';
import { FakeAdapterLookup, FakeMailer, fakeBinding } from '@devresponse/voice-contracts/fakes';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { listenForChanges, type NotificationConnection, watchCredentialChanges } from '../src/changes.ts';
import { env as credentialsEnv } from '../src/env.ts';
import { createKeyWrapper, createOrgCredentials } from '../src/factories.ts';
import { notifyOwnersJob, queueOwnerNoticeWith, recheckAllCredentials, recheckCredential } from '../src/jobs.ts';
import { routes } from '../src/routes.ts';
import { CREDENTIALS_CHANGED_CHANNEL } from '../src/service.ts';
import {
  clearCredentials,
  type Harness,
  harness,
  servicesFor,
  silentLogger,
  TEST_DEFAULT_ENV,
  testKey,
} from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_api_a';
const OTHER = 'org_api_b';
const OPERATOR = 'org_devresponse';
const NOW = new Date('2026-12-09T09:00:00Z');

let h: Harness;

beforeAll(async () => {
  await database.seedOrg(ORG);
  await database.seedOrg(OTHER);
});

afterEach(async () => {
  await clearCredentials(database);
});

function caller(permissions: VoicePermission[], orgId: OrgId = ORG): KitCaller {
  return {
    userId: 'usr_1',
    orgId,
    permissions,
    source: { kind: 'api_key', id: 'key_1' },
    tokenId: 'tok_1',
    issuedAt: new Date(NOW.getTime() - 60_000),
    expiresAt: new Date(NOW.getTime() + 600_000),
  };
}

const CALLERS: Record<string, KitCaller> = {
  manager: caller(['voice.credentials.manage']),
  reader: caller(['voice.calls.read']),
  operator: caller(['voice.ops.read', 'voice.ops.manage'], OPERATOR),
};

const verifier: KitTokenVerifier = {
  verify: async (token) => {
    const found = CALLERS[token];
    if (found === undefined) throw new Error('unknown test token');
    return found;
  },
};

function setUp(): ReturnType<typeof createApiApp> {
  h = harness(database);
  return createApiApp({
    verifier,
    routers: [routes],
    logger: silentLogger,
    now: () => NOW,
    services: servicesFor(database, h),
  });
}

let keys = 0;
function request(method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
  keys += 1;
  return new Request(`http://voice.test${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'POST' ? { 'idempotency-key': `test-key-${keys}` } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const TWILIO_BODY = { account_sid: `AC${'2'.repeat(32)}`, auth_token: 'test-twilio-auth-token-api-0042' };

describe('/v1/credentials', () => {
  it('shows the defaults until the organization saves its own, then its key by its last 4 characters only', async () => {
    const api = setUp();
    const before = await api.app.request(request('GET', '/v1/credentials', 'manager'));
    expect(before.status).toBe(200);
    expect(((await before.json()) as { items: unknown[] }).items).toEqual([
      {
        vendor: 'openai',
        source: 'default',
        status: 'valid',
        public: {},
        secret_last4: null,
        checked_at: null,
        updated_at: null,
      },
      {
        vendor: 'twilio',
        source: 'default',
        status: 'valid',
        public: {},
        secret_last4: null,
        checked_at: null,
        updated_at: null,
      },
    ]);
    const put = await api.app.request(request('PUT', '/v1/credentials/twilio', 'manager', TWILIO_BODY));
    expect(put.status).toBe(200);
    const text = await put.text();
    expect(text.includes(TWILIO_BODY.auth_token)).toBe(false);
    expect(JSON.parse(text)).toMatchObject({
      vendor: 'twilio',
      source: 'org',
      status: 'valid',
      secret_last4: '0042',
      public: { account_sid: TWILIO_BODY.account_sid },
    });
    expect(typeof JSON.parse(text).public.route_token).toBe('string');
    const listed = await (await api.app.request(request('GET', '/v1/credentials', 'manager'))).text();
    expect(listed.includes(TWILIO_BODY.auth_token)).toBe(false);
    expect(h.notices.map((notice) => notice.notice)).toEqual(['saved']);
  });

  it('asks for the OpenAI project ID, and keeps a key without its webhook secret unverified (7.5 Webhooks)', async () => {
    const api = setUp();
    const missing = await api.app.request(
      request('PUT', '/v1/credentials/openai', 'manager', { api_key: 'test-openai-key-api-0001' }),
    );
    expect(missing.status).toBe(422);
    const put = await api.app.request(
      request('PUT', '/v1/credentials/openai', 'manager', {
        api_key: 'test-openai-key-api-0001',
        project_id: 'proj_apitest',
      }),
    );
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({
      source: 'org',
      status: 'unverified',
      secret_last4: '0001',
      public: { project_id: 'proj_apitest', webhook_secret: 'missing' },
    });
  });

  it('checks a key on request, and removes it back to the default', async () => {
    const api = setUp();
    expect((await api.app.request(request('POST', '/v1/credentials/twilio/verify', 'manager'))).status).toBe(404);
    await api.app.request(request('PUT', '/v1/credentials/twilio', 'manager', TWILIO_BODY));
    h.vendors.carriers.twilio.failNext('check', 'auth');
    const verified = await api.app.request(request('POST', '/v1/credentials/twilio/verify', 'manager'));
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({ vendor: 'twilio', source: 'org', status: 'invalid' });
    expect((await api.app.request(request('DELETE', '/v1/credentials/twilio', 'manager'))).status).toBe(204);
    expect((await api.app.request(request('DELETE', '/v1/credentials/twilio', 'manager'))).status).toBe(204);
    expect(await h.service.credentialFor(ORG, 'twilio')).toMatchObject({ source: 'default' });
  });

  it('is refused without voice.credentials.manage, and under DR-Act-As even for the operator (Q51)', async () => {
    const api = setUp();
    expect((await api.app.request(request('GET', '/v1/credentials', 'reader'))).status).toBe(403);
    const actAs = await api.app.request(request('GET', '/v1/credentials', 'operator', undefined, { 'dr-act-as': ORG }));
    expect(actAs.status).toBe(403);
  });
});

describe('/v1/ops/credentials', () => {
  it("lists organizations' keys by status, never a secret, and re-checks one", async () => {
    const api = setUp();
    const a = await h.service.save({
      orgId: ORG,
      vendor: 'twilio',
      accountSid: TWILIO_BODY.account_sid,
      apiKeySid: TWILIO_BODY.account_sid,
      apiKeySecret: TWILIO_BODY.auth_token,
      authToken: TWILIO_BODY.auth_token,
    });
    const b = await h.service.save({
      orgId: OTHER,
      vendor: 'openai',
      projectId: 'proj_other',
      apiKey: 'test-openai-key-ops-0001',
      webhookSecret: 'test-openai-webhook-ops-0001',
    });
    await h.service.setStatus(b.id, 'invalid');
    const all = await api.app.request(request('GET', '/v1/ops/credentials?limit=1', 'operator'));
    expect(all.status).toBe(200);
    const first = (await all.json()) as { items: Array<{ id: string }>; next_cursor: string | null };
    expect(first.items).toHaveLength(1);
    expect(first.next_cursor).not.toBeNull();
    const second = (await (
      await api.app.request(request('GET', `/v1/ops/credentials?limit=1&cursor=${first.next_cursor}`, 'operator'))
    ).json()) as { items: Array<{ id: string }>; next_cursor: string | null };
    expect([...first.items, ...second.items].map((item) => item.id).sort()).toEqual([a.id, b.id].sort());
    expect(second.next_cursor).toBeNull();
    const invalid = await (
      await api.app.request(request('GET', '/v1/ops/credentials?status=invalid', 'operator'))
    ).text();
    expect(JSON.parse(invalid).items).toMatchObject([{ id: b.id, org_id: OTHER, vendor: 'openai', status: 'invalid' }]);
    expect(invalid.includes('test-openai-key-ops-0001')).toBe(false);
    const rechecked = await api.app.request(request('POST', `/v1/ops/credentials/${b.id}/recheck`, 'operator'));
    expect(rechecked.status).toBe(200);
    expect(await rechecked.json()).toMatchObject({ id: b.id, status: 'valid' });
    expect(
      (await api.app.request(request('POST', '/v1/ops/credentials/cred_missing/recheck', 'operator'))).status,
    ).toBe(404);
    expect((await api.app.request(request('GET', '/v1/ops/credentials', 'manager'))).status).toBe(403);
  });
});

describe('jobs (7.5 Validation)', () => {
  it('sends a re-check of every current credential each day, one per credential', async () => {
    setUp();
    const a = await h.service.save({
      orgId: ORG,
      vendor: 'openai',
      projectId: 'proj_a',
      apiKey: 'test-openai-key-job-a',
      webhookSecret: 'test-webhook-job-a',
    });
    const b = await h.service.save({
      orgId: OTHER,
      vendor: 'openai',
      projectId: 'proj_b',
      apiKey: 'test-openai-key-job-b',
      webhookSecret: 'test-webhook-job-b',
    });
    await h.service.save({
      orgId: ORG,
      vendor: 'openai',
      projectId: 'proj_a',
      apiKey: 'test-openai-key-job-a2',
      webhookSecret: 'test-webhook-job-a',
    });
    const sent: Array<{ name: string; data: unknown; key: string | undefined }> = [];
    expect(recheckAllCredentials.schedules).toHaveLength(1);
    await recheckAllCredentials.run({
      id: 'job_1',
      name: recheckAllCredentials.name,
      data: {},
      orgId: null,
      attempt: 1,
      signal: new AbortController().signal,
      logger: silentLogger,
      db: database.db as never,
      send: async (definition, data, options) => {
        sent.push({ name: definition.name, data, key: options?.singletonKey });
        return 'sent';
      },
      services: servicesFor(database, h),
    });
    expect(sent.map((s) => s.key).sort()).toEqual([a.id, b.id].sort());
    expect(sent.every((s) => s.name === 'credentials.recheck')).toBe(true);
  });

  it('re-checks one credential, and emails the owners through the email dependency', async () => {
    setUp();
    const { id } = await h.service.save({
      orgId: ORG,
      vendor: 'openai',
      projectId: 'proj_a',
      apiKey: 'test-openai-key-job-c',
      webhookSecret: 'test-webhook-job-c',
    });
    await h.service.setStatus(id, 'invalid');
    const context = (name: string, data: Record<string, string>) => ({
      id: 'job_2',
      name,
      data,
      orgId: ORG,
      attempt: 1,
      signal: new AbortController().signal,
      logger: silentLogger,
      db: database.db as never,
      send: async () => null,
      services,
    });
    let services = servicesFor(database, h);
    await recheckCredential.run(context('credentials.recheck', { orgId: ORG, credentialId: id }) as never);
    expect(await h.service.status(id)).toBe('valid');

    const mailer = new FakeMailer();
    const lookup = new FakeAdapterLookup({
      bindings: [fakeBinding('email', ['fake'])],
      adapters: { email: { fake: () => mailer } },
    });
    h.people.setPeople(ORG, 'owners', [{ userId: 'usr_owner', email: 'owner@example.test', name: 'Owner' }]);
    services = servicesFor(database, h, { lookup });
    await notifyOwnersJob.run(
      context('credentials.notify_owners', { orgId: ORG, credentialId: id, notice: 'saved' }) as never,
    );
    expect(mailer.sentTo('owner@example.test').map((mail) => mail.tag)).toEqual(['credential.saved']);
  });

  it('queues the email, and a re-check at once after a failure (7.5)', async () => {
    const sent: string[] = [];
    const queue = queueOwnerNoticeWith(async (definition) => {
      sent.push(definition.name);
      return 'id';
    });
    await queue({ orgId: ORG, credentialId: 'cred_1', notice: 'invalid' });
    await queue({ orgId: ORG, credentialId: 'cred_1', notice: 'saved' });
    expect(sent).toEqual(['credentials.notify_owners', 'credentials.recheck', 'credentials.notify_owners']);
  });
});

/** A connection the test drives: notifications, a dropped connection, a refused LISTEN. */
class TestConnection implements NotificationConnection {
  #notify: ((channel: string, payload: string | undefined) => void) | null = null;
  #end: ((error?: unknown) => void) | null = null;
  listened: string[] = [];
  closed = false;
  refuse = false;

  async listen(channel: string): Promise<void> {
    if (this.refuse) throw new Error('permission denied');
    this.listened.push(channel);
  }
  onNotification(handler: (channel: string, payload: string | undefined) => void): void {
    this.#notify = handler;
  }
  onEnd(handler: (error?: unknown) => void): void {
    this.#end = handler;
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  notify(channel: string, payload?: string): void {
    this.#notify?.(channel, payload);
  }
  drop(): void {
    this.#end?.(new Error('connection lost'));
  }
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(check()).toBe(true);
}

describe('the change listener (7.5 Cache)', () => {
  it("clears one organization's entries for each notification, and everything when it may have missed some", async () => {
    const connections: TestConnection[] = [];
    const changes: Array<string | null> = [];
    const listener = listenForChanges({
      connect: async () => {
        const connection = new TestConnection();
        connections.push(connection);
        return connection;
      },
      onChange: (orgId) => changes.push(orgId),
      logger: silentLogger,
      retryMs: 5,
    });
    await until(() => listener.listening);
    expect(connections[0]?.listened).toEqual([CREDENTIALS_CHANGED_CHANNEL]);
    connections[0]?.notify(CREDENTIALS_CHANGED_CHANNEL, ORG);
    connections[0]?.notify('another_channel', OTHER);
    expect(changes).toEqual([null, ORG]);
    connections[0]?.drop();
    expect(listener.listening).toBe(false);
    await until(() => listener.listening && connections.length === 2);
    expect(changes).toEqual([null, ORG, null, null]);
    await listener.stop();
    expect(connections[1]?.closed).toBe(true);
  });

  it('never stops the role from starting: it keeps retrying while it cannot listen (F5 smoke)', async () => {
    let attempts = 0;
    const listener = listenForChanges({
      connect: async () => {
        attempts += 1;
        const connection = new TestConnection();
        connection.refuse = attempts < 3;
        if (attempts === 1) throw new Error('database not reachable');
        return connection;
      },
      onChange: () => {},
      logger: silentLogger,
      retryMs: 5,
    });
    expect(listener.listening).toBe(false);
    await until(() => listener.listening);
    expect(attempts).toBe(3);
    await listener.stop();
  });
});

describe('wiring (AGENTS.md "Services")', () => {
  it('builds the credentials service from its options, and the local wrapper as the keys service', async () => {
    h = harness(database);
    const values = credentialsEnv.read({
      ...TEST_DEFAULT_ENV,
      CREDENTIALS_KEY_WRAPPER: 'local',
      CREDENTIALS_LOCAL_KEY: Buffer.from(testKey(9)).toString('base64'),
      NODE_ENV: 'test',
    });
    let kmsAsked = false;
    const keys = createKeyWrapper(values, () => {
      kmsAsked = true;
      throw new Error('not KMS');
    });
    expect(kmsAsked).toBe(false);
    expect(keys.id).toBe('local');
    const sent: string[] = [];
    const service = createOrgCredentials({
      db: database.db as never,
      keys,
      values,
      breakers: h.breakers,
      adapters: h.vendors.lookup,
      events: h.events,
      send: async (definition) => {
        sent.push(definition.name);
        return 'sent';
      },
      logger: silentLogger,
      now: h.clock.now,
    });
    const saved = await service.save({
      orgId: ORG,
      vendor: 'openai',
      projectId: 'proj_wired',
      apiKey: 'test-openai-key-wired',
      webhookSecret: 'test-webhook-wired',
    });
    expect((await service.credentialFor(ORG, 'openai')).id).toBe(saved.id);
    expect(sent).toContain('credentials.notify_owners');
    expect(createKeyWrapper({ ...values, CREDENTIALS_KEY_WRAPPER: 'kms' }, () => h.wrapper)).toBe(h.wrapper);
  });

  it('answers 500 when the server wired no credentials service, or another one', async () => {
    h = harness(database);
    const { credentials: _dropped, ...domains } = servicesFor(database, h).domains;
    for (const wired of [domains, { ...domains, credentials: h.vendors.lookup as never }]) {
      const api = createApiApp({
        verifier,
        routers: [routes],
        logger: silentLogger,
        now: () => NOW,
        services: { ...servicesFor(database, h), domains: wired },
      });
      expect((await api.app.request(request('GET', '/v1/credentials', 'manager'))).status).toBe(500);
    }
  });

  it("clears the cache through the server's notifications: one organization, or all on a reconnect", async () => {
    const cleared: Array<string | null> = [];
    const box: { handlers: { onNotify(payload: string | undefined): void; onReconnect(): void } | null } = {
      handlers: null,
    };
    let channel = '';
    let stopped = false;
    const stop = await watchCredentialChanges(
      {
        listen: async (name, given) => {
          channel = name;
          box.handlers = given;
          return () => {
            stopped = true;
          };
        },
      },
      (orgId) => cleared.push(orgId),
    );
    expect(channel).toBe(CREDENTIALS_CHANGED_CHANNEL);
    const { handlers } = box;
    if (handlers === null) throw new Error('not listening');
    handlers.onNotify(ORG);
    handlers.onReconnect();
    expect(cleared).toEqual([null, ORG, null]);
    stop();
    expect(stopped).toBe(true);
  });
});

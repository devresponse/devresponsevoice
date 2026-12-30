// Organization credentials over Postgres 18: design section 16's "Credentials" list, one test each,
// then storage at rest, the caches, validation, the owners' emails and tenant isolation (7.5, 12).

import {
  type Mail,
  type OrgId,
  OwnCarrierUnavailableError,
  PeopleLookupError,
  VendorError,
} from '@devresponse/voice-contracts';
import { withOrg, withPlatform } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { notifyOwners } from '../src/alerts.ts';
import type { CredentialInput } from '../src/codec.ts';
import { wrapContext } from '../src/envelope.ts';
import { LocalKeyWrapper } from '../src/local-wrapper.ts';
import { CredentialCheckUnansweredError } from '../src/service.ts';
import { scoped } from '../src/tables.ts';
import {
  CountingWrapper,
  clearCredentials,
  type Harness,
  harness,
  memoryLogger,
  TEST_DEFAULT_ENV,
  testKey,
} from './helpers.ts';

const database = useTestDatabase();
const ORG_A = 'org_cred_a';
const ORG_B = 'org_cred_b';

beforeAll(async () => {
  await database.seedOrg(ORG_A);
  await database.seedOrg(ORG_B);
});

afterEach(async () => {
  await clearCredentials(database);
});

function openAi(orgId: OrgId, n: number): Extract<CredentialInput, { vendor: 'openai' }> {
  return {
    orgId,
    vendor: 'openai',
    projectId: `proj_test${orgId.replaceAll('_', '')}${n}`,
    apiKey: `test-openai-key-${orgId}-${n}`,
    webhookSecret: `test-openai-webhook-${orgId}-${n}`,
  };
}

function twilio(orgId: OrgId, n: number): Extract<CredentialInput, { vendor: 'twilio' }> {
  return {
    orgId,
    vendor: 'twilio',
    accountSid: `AC${String(n).padStart(32, '1')}`,
    apiKeySid: `SK${String(n).padStart(32, '1')}`,
    apiKeySecret: `test-twilio-key-secret-${orgId}-${n}`,
    authToken: `test-twilio-auth-token-${orgId}-${n}`,
  };
}

/** Each job's ID, as pg-boss gives one. */
let jobCount = 0;

/** Emails the owners for each queued notice, as the `credentials.notify_owners` job does. */
async function deliverNotices(h: Harness): Promise<string[]> {
  const outcomes: string[] = [];
  for (const notice of h.notices) {
    jobCount += 1;
    outcomes.push(
      await notifyOwners(
        {
          db: database.db,
          people: h.people,
          sendMail: (mail: Mail) => h.mailer.send(mail),
          logger: h.logger,
          now: h.clock.now,
        },
        { ...notice, idempotencyKey: `notice-${jobCount}` },
      ),
    );
  }
  h.notices.length = 0;
  return outcomes;
}

describe('section 16, Credentials', () => {
  it("uses the organization's own key (7.5 Resolution)", async () => {
    const h = harness(database);
    const { id, status } = await h.service.save(openAi(ORG_A, 1));
    expect(status).toBe('valid');
    const credential = await h.service.credentialFor(ORG_A, 'openai');
    expect(credential).toMatchObject({ id, source: 'org', orgId: ORG_A, version: 1 });
    expect(credential.vendor === 'openai' && credential.apiKey.reveal()).toBe(openAi(ORG_A, 1).apiKey);
  });

  it("leaves an organization's own key unused while its tier has none, but never its phone carrier's account", async () => {
    let allowed = false;
    const h = harness(database, { mayUseOwnKeys: async () => allowed });
    const { id } = await h.service.save(openAi(ORG_A, 1));
    const carrier = await h.service.save(twilio(ORG_A, 1));
    expect(await h.service.credentialFor(ORG_A, 'openai')).toMatchObject({ id: 'env:openai', source: 'default' });
    // The organization's numbers are in that account.
    expect(await h.service.credentialFor(ORG_A, 'twilio')).toMatchObject({ id: carrier.id, source: 'org' });
    allowed = true;
    expect(await h.service.credentialFor(ORG_A, 'openai')).toMatchObject({ id, source: 'org' });
  });

  it("uses the operator's default when the organization has no key (7.5 Resolution)", async () => {
    const h = harness(database);
    const credential = await h.service.credentialFor(ORG_A, 'openai');
    expect(credential).toMatchObject({ id: 'env:openai', source: 'default', orgId: null, version: 1 });
    expect(credential.apiKey.reveal()).toBe(TEST_DEFAULT_ENV.OPENAI_API_KEY);
    expect(await h.service.credentialFor(ORG_A, 'twilio')).toMatchObject({ id: 'env:twilio', source: 'default' });
  });

  it('falls back to the default when a verified key later fails, and tells the owners (7.5 On failure)', async () => {
    const h = harness(database);
    h.people.setPeople(ORG_A, 'owners', [{ userId: 'usr_owner', email: 'owner@example.test', name: null }]);
    const { id } = await h.service.save(openAi(ORG_A, 1));
    h.notices.length = 0;
    await h.service.reportFailure(id, 'auth', 'the vendor answered 401');
    expect(await h.service.status(id)).toBe('invalid');
    expect(await h.service.credentialFor(ORG_A, 'openai')).toMatchObject({ id: 'env:openai', source: 'default' });
    expect(h.events.ofType('credential.invalid').map((event) => event.data)).toEqual([
      { credential_id: id, vendor: 'openai' },
    ]);
    expect(h.alerts).toMatchObject([{ credentialId: id, orgId: ORG_A, vendor: 'openai', kind: 'auth' }]);
    expect(h.notices).toEqual([{ orgId: ORG_A, credentialId: id, notice: 'invalid' }]);
    expect(await deliverNotices(h)).toEqual(['sent']);
    const [mail] = h.mailer.sentTo('owner@example.test');
    expect(mail?.subject).toContain('refused');
    expect(mail?.text).not.toContain(openAi(ORG_A, 1).apiKey);
  });

  it('keeps a call on the key it started with when the key is rotated mid-call (7.5 Per call)', async () => {
    const h = harness(database);
    await h.service.save(openAi(ORG_A, 1));
    const started = await h.service.credentialFor(ORG_A, 'openai');
    await h.service.save(openAi(ORG_A, 2));
    const kept = await h.service.byId(started.id, started.version);
    expect(kept?.vendor === 'openai' && kept.apiKey.reveal()).toBe(openAi(ORG_A, 1).apiKey);
    const next = await h.service.credentialFor(ORG_A, 'openai');
    expect(next).toMatchObject({ id: started.id, version: started.version + 1 });
    expect(next.apiKey.reveal()).toBe(openAi(ORG_A, 2).apiKey);
  });

  it("never falls back when the organization's own Twilio account fails: its texts and outbound calls wait, and its owners are told (7.5; Q202)", async () => {
    const h = harness(database);
    h.people.setPeople(ORG_A, 'owners', [{ userId: 'usr_owner', email: 'owner@example.test', name: null }]);
    const { id } = await h.service.save(twilio(ORG_A, 1));
    h.notices.length = 0;
    await h.service.reportFailure(id, 'auth', 'the vendor answered 401');
    const refusal = await h.service.credentialFor(ORG_A, 'twilio').catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(OwnCarrierUnavailableError);
    expect(refusal).toMatchObject({ orgId: ORG_A, vendor: 'twilio', credentialId: id, reason: 'invalid' });
    expect(refusal).not.toBeInstanceOf(VendorError);
    expect(await deliverNotices(h)).toEqual(['sent']);
    expect(h.mailer.sentTo('owner@example.test')[0]?.text).toContain('texts and outbound calls wait');
    // Its other vendors still fall back as before.
    expect(await h.service.credentialFor(ORG_A, 'openai')).toMatchObject({ source: 'default' });
  });

  it("makes an organization's own carrier work wait, reason unreadable, while its key can't be decrypted; other vendors use the default (contracts Q247; Q18)", async () => {
    const saver = harness(database);
    const { id } = await saver.service.save(twilio(ORG_A, 1));
    await saver.service.save(openAi(ORG_A, 1));
    // A process that starts while the key service is down: nothing cached, and every unwrap fails.
    const down = harness(database, { wrapper: new DownWrapper() });
    const refusal = await down.service.credentialFor(ORG_A, 'twilio').catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(OwnCarrierUnavailableError);
    expect(refusal).toMatchObject({ orgId: ORG_A, vendor: 'twilio', credentialId: id, reason: 'unreadable' });
    expect(refusal).not.toBeInstanceOf(VendorError);
    expect(await down.service.credentialFor(ORG_A, 'openai')).toMatchObject({ source: 'default' });
  });

  it('ignores a refusal reported for a version the owner has replaced since (contracts Q248; Q17)', async () => {
    const h = harness(database);
    const { id } = await h.service.save(openAi(ORG_A, 1));
    const old = await h.service.credentialFor(ORG_A, 'openai');
    await h.service.save(openAi(ORG_A, 2));
    h.notices.length = 0;
    await h.service.reportFailure(id, 'auth', 'the vendor answered 401', old.version);
    await h.service.reportFailure(id, 'quota', 'the vendor answered 429 insufficient_quota', old.version);
    expect(await h.service.status(id)).toBe('valid');
    expect(h.notices).toEqual([]);
    expect(h.alerts).toEqual([]);
    await h.service.reportFailure(id, 'auth', 'the vendor answered 401', old.version + 1);
    expect(await h.service.status(id)).toBe('invalid');
  });
});

/** A key wrapper whose key service is down: wrapping works, unwrapping always fails (7.5 "Cache"). */
class DownWrapper extends CountingWrapper {
  override unwrap(): Promise<Uint8Array> {
    this.unwraps += 1;
    return Promise.reject(new Error('the key service is not answering'));
  }
}

describe('storage at rest (7.5, 12)', () => {
  it('stores secrets only encrypted, each row with its own wrapped data key, and the clear fields in the clear', async () => {
    const h = harness(database);
    const input = openAi(ORG_A, 1);
    await h.service.save(input);
    await h.service.save(openAi(ORG_A, 2));
    const rows = await withPlatform(database.db, (tx) =>
      scoped(tx, (trx) => trx.selectFrom('ops.credentials').selectAll().orderBy('version').execute()),
    );
    expect(rows).toHaveLength(2);
    const text = (bytes: Uint8Array) => new TextDecoder('latin1').decode(bytes);
    for (const row of rows) {
      const stored = [
        text(row.secret_ciphertext),
        text(row.webhook_secret_ciphertext ?? new Uint8Array()),
        text(row.wrapped_data_key),
      ].join('');
      expect(stored.includes(input.apiKey)).toBe(false);
      expect(stored.includes(String(input.webhookSecret))).toBe(false);
      expect(row.key_ref).toBe('local:k1');
    }
    expect(rows[0]?.public_fields).toEqual({ project_id: input.projectId });
    expect(text(rows[0]?.wrapped_data_key ?? new Uint8Array())).not.toBe(
      text(rows[1]?.wrapped_data_key ?? new Uint8Array()),
    );
    expect(rows[0]?.superseded_at).not.toBeNull();
    expect(rows[1]?.superseded_at).toBeNull();
  });

  it("binds each data key to its row: another row's context doesn't unwrap it", async () => {
    const h = harness(database);
    const { id } = await h.service.save(openAi(ORG_A, 1));
    const row = await withPlatform(database.db, (tx) =>
      scoped(tx, (trx) => trx.selectFrom('ops.credentials').selectAll().where('id', '=', id).executeTakeFirstOrThrow()),
    );
    const wrapped = { keyId: row.key_ref, ciphertext: new Uint8Array(row.wrapped_data_key) };
    const own = wrapContext({ orgId: ORG_A, credentialId: id, version: 1, vendor: 'openai' });
    expect((await h.wrapper.inner.unwrap(wrapped, own)).length).toBe(32);
    await expect(h.wrapper.inner.unwrap(wrapped, { ...own, org_id: ORG_B })).rejects.toMatchObject({
      name: 'VendorError',
    });
    await expect(h.wrapper.inner.unwrap(wrapped, { ...own, version: '2' })).rejects.toMatchObject({
      name: 'VendorError',
    });
  });

  it("uses the default when a verified key can't be loaded, but never for a phone carrier (7.5 Resolution; Q202)", async () => {
    const h = harness(database);
    await h.service.save(openAi(ORG_A, 1));
    await h.service.save(twilio(ORG_A, 1));
    const broken = new CountingWrapper(
      new LocalKeyWrapper({ keys: { k1: testKey(7) }, current: 'k1', nodeEnv: 'test' }),
    );
    const reader = harness(database, { wrapper: broken });
    expect(await reader.service.credentialFor(ORG_A, 'openai')).toMatchObject({ id: 'env:openai', source: 'default' });
    const refusal = await reader.service.credentialFor(ORG_A, 'twilio').catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal).not.toBeInstanceOf(VendorError);
  });

  it('keeps the key wrapper off the call path: a row is unwrapped once per process (7.5)', async () => {
    const h = harness(database);
    await h.service.save(openAi(ORG_A, 1));
    const reader = harness(database, { wrapper: new CountingWrapper(h.wrapper.inner) });
    for (let i = 0; i < 5; i += 1) await reader.service.credentialFor(ORG_A, 'openai');
    const read = await reader.service.credentialFor(ORG_A, 'openai');
    await reader.service.byId(read.id, read.version);
    expect(reader.wrapper.unwraps).toBe(1);
  });
});

describe('the cache (7.5 Cache)', () => {
  it("sees another process's change once the cache's 30 seconds pass, or at once on credentials_changed", async () => {
    const writer = harness(database);
    const reader = harness(database);
    await writer.service.save(openAi(ORG_A, 1));
    expect((await reader.service.credentialFor(ORG_A, 'openai')).version).toBe(1);
    await writer.service.save(openAi(ORG_A, 2));
    expect((await reader.service.credentialFor(ORG_A, 'openai')).version).toBe(1);
    reader.service.invalidate(ORG_A);
    expect((await reader.service.credentialFor(ORG_A, 'openai')).version).toBe(2);
    await writer.service.save(openAi(ORG_A, 3));
    reader.clock.advance(30_001);
    expect((await reader.service.credentialFor(ORG_A, 'openai')).version).toBe(3);
  });

  it('reads the breaker on every request for a valid credential, and never for one that is not valid (7.3)', async () => {
    const h = harness(database);
    const { id } = await h.service.save(openAi(ORG_A, 1));
    h.breakers.asked.length = 0;
    await h.service.credentialFor(ORG_A, 'openai');
    await h.service.credentialFor(ORG_A, 'openai');
    expect(h.breakers.asked).toEqual([id, id]);
    await h.service.setStatus(id, 'invalid');
    await h.service.credentialFor(ORG_A, 'openai');
    expect(h.breakers.asked).toEqual([id, id]);
  });
});

describe('validation (7.5 Validation)', () => {
  it('checks a key on save with its vendor, and stores a refused one as invalid without using it', async () => {
    const h = harness(database);
    h.vendors.engines['gpt-live'].failNext('check', 'auth');
    const { id, status } = await h.service.save(openAi(ORG_A, 1));
    expect(status).toBe('invalid');
    expect(await h.service.credentialFor(ORG_A, 'openai')).toMatchObject({ source: 'default' });
    expect(await h.service.recheck(id)).toBe('valid');
    expect((await h.service.credentialFor(ORG_A, 'openai')).id).toBe(id);
  });

  it('leaves the status alone when the check gets no answer, and checks again later', async () => {
    const h = harness(database);
    const { id } = await h.service.save(openAi(ORG_A, 1));
    expect(h.rechecks).toEqual([]);
    h.vendors.engines['gpt-live'].failNext('check', 'unavailable');
    expect(await h.service.recheck(id)).toBe('valid');
    h.vendors.carriers.twilio.failNext('check', 'timeout');
    const saved = await h.service.save(twilio(ORG_A, 1));
    expect(saved.status).toBe('unverified');
    // Queued at once, rather than waiting for the daily re-check (review item 3).
    expect(h.rechecks).toEqual([saved.id]);
    // The re-check job throws while there is no answer, so its retries apply.
    h.vendors.carriers.twilio.failNext('check', 'timeout');
    await expect(h.service.recheck(saved.id, { requireAnswer: true })).rejects.toBeInstanceOf(
      CredentialCheckUnansweredError,
    );
    expect(await h.service.recheck(saved.id, { requireAnswer: true })).toBe('valid');
  });

  it('raises no credential.invalid for a key refused on its save, as for no alert (Q5)', async () => {
    const h = harness(database);
    h.vendors.engines['gpt-live'].failNext('check', 'auth');
    expect((await h.service.save(openAi(ORG_A, 1))).status).toBe('invalid');
    expect(h.events.ofType('credential.invalid')).toEqual([]);
    expect(h.alerts).toEqual([]);
  });

  it('turns a refused key invalid on its re-check, once: one event and one alert (7.5; Q74)', async () => {
    const h = harness(database);
    const { id } = await h.service.save(openAi(ORG_A, 1));
    h.vendors.engines['gpt-live'].failNext('check', 'auth');
    expect(await h.service.recheck(id)).toBe('invalid');
    h.vendors.engines['gpt-live'].failNext('check', 'auth');
    expect(await h.service.recheck(id)).toBe('invalid');
    expect(h.events.ofType('credential.invalid')).toHaveLength(1);
    expect(h.alerts.map((alert) => alert.kind)).toEqual(['auth']);
  });

  it('keeps an OpenAI key without its webhook secret unverified, and keeps the secret across a later save of the key (7.5 Webhooks)', async () => {
    const h = harness(database);
    const { id } = await h.service.save({ ...openAi(ORG_A, 1), webhookSecret: null });
    expect(await h.service.status(id)).toBe('unverified');
    await h.service.save(openAi(ORG_A, 2));
    const { webhookSecret: _, ...keyOnly } = openAi(ORG_A, 3);
    const third = await h.service.save(keyOnly);
    expect(third.status).toBe('valid');
    const credential = await h.service.credentialFor(ORG_A, 'openai');
    expect(credential.webhookSecret?.reveal()).toBe(openAi(ORG_A, 2).webhookSecret);
    expect(credential.apiKey.reveal()).toBe(openAi(ORG_A, 3).apiKey);
  });

  it('emails the owners on every save and removal (7.5 Access)', async () => {
    const h = harness(database);
    const { id } = await h.service.save(openAi(ORG_A, 1));
    expect(await h.service.remove(ORG_A, 'openai')).toBe(true);
    expect(await h.service.remove(ORG_A, 'openai')).toBe(false);
    expect(h.notices).toEqual([
      { orgId: ORG_A, credentialId: id, notice: 'saved' },
      { orgId: ORG_A, credentialId: id, notice: 'removed' },
    ]);
  });
});

describe('the internal event (ops.credential.updated.v1)', () => {
  it('publishes each save, status change and removal, with no secret, in the transaction of the change', async () => {
    const h = harness(database);
    const { id } = await h.service.save(openAi(ORG_A, 1));
    h.vendors.engines['gpt-live'].failNext('check', 'auth');
    expect(await h.service.recheck(id)).toBe('invalid');
    expect(await h.service.remove(ORG_A, 'openai')).toBe(true);
    const events = await withPlatform(database.db, (tx) =>
      scoped(tx, (trx) =>
        trx
          .selectFrom('ops.outbox')
          .select(['type', 'org_id', 'aggregate_id', 'payload'])
          .where('type', '=', 'ops.credential.updated.v1')
          .orderBy('id')
          .execute(),
      ),
    );
    expect(events.map((event) => [event.org_id, event.aggregate_id, event.payload])).toEqual([
      [ORG_A, id, { credential_id: id, version: 1, vendor: 'openai', status: 'unverified', change: 'saved' }],
      [ORG_A, id, { credential_id: id, version: 1, vendor: 'openai', status: 'valid', change: 'status' }],
      [ORG_A, id, { credential_id: id, version: 1, vendor: 'openai', status: 'invalid', change: 'status' }],
      [ORG_A, id, { credential_id: id, version: 1, vendor: 'openai', status: 'invalid', change: 'removed' }],
    ]);
    expect(JSON.stringify(events)).not.toContain(openAi(ORG_A, 1).apiKey);
  });

  it('gives each event of a credential its own, higher aggregate version, across its versions (review item 29)', async () => {
    const h = harness(database);
    const { id } = await h.service.save(openAi(ORG_A, 1));
    await h.service.save(openAi(ORG_A, 2));
    h.vendors.engines['gpt-live'].failNext('check', 'auth');
    expect(await h.service.recheck(id)).toBe('invalid');
    expect(await h.service.remove(ORG_A, 'openai')).toBe(true);
    const events = await withPlatform(database.db, (tx) =>
      scoped(tx, (trx) =>
        trx
          .selectFrom('ops.outbox')
          .select(['aggregate_version', 'payload'])
          .where('type', '=', 'ops.credential.updated.v1')
          .where('aggregate_id', '=', id)
          .orderBy('id')
          .execute(),
      ),
    );
    expect(events.map((e) => [(e.payload as { change: string }).change, Number(e.aggregate_version)])).toEqual([
      ['saved', 1],
      ['status', 2],
      ['saved', 3],
      ['status', 4],
      ['status', 5],
      ['removed', 6],
    ]);
  });
});

describe("the owners' emails (Q74, Q209, Q243)", () => {
  it('alerts on every quota failure but emails the owners at most once a day, and leaves the key valid (Q6, Q74)', async () => {
    const h = harness(database);
    h.people.setPeople(ORG_A, 'owners', [{ userId: 'usr_owner', email: 'owner@example.test', name: null }]);
    const { id } = await h.service.save(openAi(ORG_A, 1));
    h.notices.length = 0;
    await h.service.reportFailure(id, 'quota', 'insufficient_quota');
    await h.service.reportFailure(id, 'quota', 'insufficient_quota');
    expect(await h.service.status(id)).toBe('valid');
    expect(h.alerts.map((alert) => alert.kind)).toEqual(['quota', 'quota']);
    expect(await deliverNotices(h)).toEqual(['sent', 'throttled']);
    h.clock.advance(86_400_001);
    await h.service.reportFailure(id, 'quota', 'insufficient_quota');
    expect(await deliverNotices(h)).toEqual(['sent']);
    expect(h.mailer.sentTo('owner@example.test')).toHaveLength(2);
  });

  it("tells the owners once a day when their own carrier account's breaker opens, and only for a carrier (Q12; Q202)", async () => {
    const { logger, lines } = memoryLogger();
    const h = harness(database, { logger });
    h.people.setPeople(ORG_A, 'owners', [{ userId: 'usr_owner', email: 'owner@example.test', name: null }]);
    const carrier = await h.service.save(twilio(ORG_A, 1));
    const engine = await h.service.save(openAi(ORG_A, 1));
    h.notices.length = 0;
    await h.service.carrierWaiting(carrier.id, 'timeouts');
    await h.service.carrierWaiting(carrier.id, 'timeouts');
    await h.service.carrierWaiting(engine.id, 'timeouts');
    await h.service.carrierWaiting('env:twilio', 'timeouts');
    expect(h.notices.map((notice) => notice.notice)).toEqual(['carrier_waiting', 'carrier_waiting']);
    expect(lines.filter((line) => line.msg === "organization's own carrier account is not answering")).toHaveLength(2);
    expect(await deliverNotices(h)).toEqual(['sent', 'throttled']);
    expect(h.mailer.sentTo('owner@example.test').map((mail) => mail.tag)).toEqual(['credential.carrier_waiting']);
  });

  it('emails about a refused key at most once a day, however often it flaps (review item 6)', async () => {
    const h = harness(database);
    h.people.setPeople(ORG_A, 'owners', [{ userId: 'usr_owner', email: 'owner@example.test', name: null }]);
    const { id } = await h.service.save(openAi(ORG_A, 1));
    h.notices.length = 0;
    await h.service.reportFailure(id, 'auth', 'refused');
    expect(await h.service.recheck(id)).toBe('valid');
    await h.service.reportFailure(id, 'auth', 'refused');
    expect(h.notices.map((notice) => notice.notice)).toEqual(['invalid', 'invalid']);
    expect(await deliverNotices(h)).toEqual(['sent', 'throttled']);
  });

  it('retries while the people lookup cannot answer, and never reads that as nobody to tell (Q243)', async () => {
    const h = harness(database);
    const { id } = await h.service.save(openAi(ORG_A, 1));
    h.people.setOrganization(ORG_A, {
      status: 'active',
      owners: ['usr_owner'],
      billing_managers: [],
      call_readers: [],
    });
    h.people.setUser('usr_owner', { email: 'owner@example.test', name: null });
    h.people.setKitDown(true);
    const deps = {
      db: database.db,
      people: h.people,
      sendMail: (mail: Mail) => h.mailer.send(mail),
      logger: h.logger,
      now: h.clock.now,
    };
    await expect(
      notifyOwners(deps, { orgId: ORG_A, credentialId: id, notice: 'invalid', idempotencyKey: 'k1' }),
    ).rejects.toBeInstanceOf(PeopleLookupError);
    h.people.setKitDown(false);
    expect(await notifyOwners(deps, { orgId: ORG_A, credentialId: id, notice: 'invalid', idempotencyKey: 'k1' })).toBe(
      'sent',
    );
  });

  it('alerts the operator when the organization has no owners (Q209)', async () => {
    const { logger, lines } = memoryLogger();
    const h = harness(database, { logger });
    const { id } = await h.service.save(openAi(ORG_A, 1));
    h.people.setPeople(ORG_A, 'owners', []);
    const deps = {
      db: database.db,
      people: h.people,
      sendMail: (mail: Mail) => h.mailer.send(mail),
      logger,
      now: h.clock.now,
    };
    expect(await notifyOwners(deps, { orgId: ORG_A, credentialId: id, notice: 'invalid', idempotencyKey: 'k1' })).toBe(
      'no_owners',
    );
    expect(lines.some((line) => line.level === 'error' && line.msg === 'no owners to tell about a credential')).toBe(
      true,
    );
    expect(h.mailer.sent).toEqual([]);
  });

  it('logs every alert for the operator with IDs only, never the key (7.5 On failure; 12)', async () => {
    const { logger, lines } = memoryLogger();
    const h = harness(database, { logger });
    const input = openAi(ORG_A, 1);
    const { id } = await h.service.save(input);
    await h.service.reportFailure(id, 'auth', 'the vendor answered 401');
    const alert = lines.find((line) => line.msg === 'credential refused by its vendor');
    expect(alert).toMatchObject({ level: 'error', credential_id: id, org_id: ORG_A, vendor: 'openai', kind: 'auth' });
    expect(JSON.stringify(lines).includes(input.apiKey)).toBe(false);
  });
});

describe('tenant isolation (AGENTS.md; 12)', () => {
  it("never lets one organization read or change another's credentials", async () => {
    const h = harness(database);
    const a = await h.service.save(openAi(ORG_A, 1));
    await h.service.save(openAi(ORG_B, 1));
    const seenByB = await withOrg(database.db, ORG_B, (tx) =>
      scoped(tx, (trx) => trx.selectFrom('ops.credentials').select(['id', 'org_id']).execute()),
    );
    expect(seenByB.map((row) => row.org_id)).toEqual([ORG_B]);
    const changed = await withOrg(database.db, ORG_B, (tx) =>
      scoped(tx, (trx) =>
        trx.updateTable('ops.credentials').set({ status: 'invalid' }).where('id', '=', a.id).executeTakeFirst(),
      ),
    );
    expect(Number(changed.numUpdatedRows)).toBe(0);
    expect(await h.service.status(a.id)).toBe('valid');
    await expect(
      withOrg(database.db, ORG_B, (tx) =>
        scoped(tx, (trx) =>
          trx
            .insertInto('ops.credentials')
            .values({
              id: 'cred_forged',
              version: 1,
              org_id: ORG_A,
              vendor: 'openai',
              public_fields: '{}',
              secret_ciphertext: new Uint8Array([1]),
              wrapped_data_key: new Uint8Array([1]),
              key_ref: 'local:k1',
              route_token: 'rt_forged',
              status: 'valid',
            })
            .execute(),
        ),
      ),
    ).rejects.toThrow();
    expect((await h.service.list(ORG_B)).find((view) => view.vendor === 'openai')).toMatchObject({ source: 'org' });
  });
});

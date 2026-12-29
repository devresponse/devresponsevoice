// The ContactService (W1-API; 8 `contacts`; contracts Q24) against contactServiceContract on the test
// database, then `/v1/contacts` through the API kit: paging, conflicts, blocking, If-Match, act-as and
// the isolation of one organization from another.

import { createApiApp, type KitTokenVerifier } from '@devresponse/voice-api-kit';
import type { KitCaller, OrgId, VoicePermission } from '@devresponse/voice-contracts';
import type { ContactServiceDriver } from '@devresponse/voice-contracts/suites';
import { contactServiceContract } from '@devresponse/voice-contracts/suites';
import { newId, newPrefixedId } from '@devresponse/voice-core';
import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { afterEach, beforeAll, describe, expect, it } from '@devresponse/voice-testing';
import { sql } from 'kysely';
import { CONTACT_EVENTS, createContactService, normalEmail } from '../src/contacts.ts';
import { routes } from '../src/routes.ts';
import { asOrg, asPlatform, ManualClock, servicesFor, silentLogger } from './helpers.ts';

const database = useTestDatabase();
const SUITE_ORGS = ['org_contacts_contract_a', 'org_contacts_contract_b'];
const ORG = 'org_contacts_api_a';
const OTHER = 'org_contacts_api_b';
const OPERATOR = 'org_devresponse';

beforeAll(async () => {
  for (const id of [...SUITE_ORGS, ORG, OTHER]) await database.seedOrg(id);
});

async function clearContacts(): Promise<void> {
  await asPlatform(database, 'core', async (db) => {
    await db.updateTable('core.contacts').set({ merged_into_id: null }).execute();
    await db.deleteFrom('core.contacts').execute();
    await db.deleteFrom('core.outbox').execute();
  });
}

contactServiceContract('PgContactService', {
  create: () => {
    const clock = new ManualClock();
    const subject = createContactService({ now: clock.now });
    const driver: ContactServiceDriver = {
      inTransaction: (orgId, work) => database.driver.inTransaction(orgId, work),
      seedContact: (orgId, seed) =>
        asOrg(database, orgId, 'core', async (db) => {
          const id = newId('contact');
          await db
            .insertInto('core.contacts')
            .values({
              id,
              org_id: orgId,
              display_name: seed.name,
              timezone: seed.timeZone,
              locale: seed.locale,
              blocked_at: seed.blockedAt,
              created_at: seed.createdAt,
            })
            .execute();
          const identity = (kind: 'phone' | 'email', value: string) => ({
            id: newPrefixedId('cid'),
            org_id: orgId,
            contact_id: id,
            kind,
            value,
            value_norm: kind === 'email' ? normalEmail(value) : value,
            is_primary: true,
            source_module: 'core',
          });
          await db.insertInto('core.contact_identities').values(identity('phone', seed.phone)).execute();
          if (seed.email !== null && seed.email !== undefined) {
            await db.insertInto('core.contact_identities').values(identity('email', seed.email)).execute();
          }
          return id;
        }),
      setNow: (at) => clock.set(at),
    };
    return { subject, driver, dispose: clearContacts };
  },
});

// /v1/contacts ---------------------------------------------------------------------------------------

const NOW = new Date('2026-12-09T09:00:00Z');

function caller(permissions: VoicePermission[], orgId: OrgId = ORG): KitCaller {
  return {
    userId: 'usr_1',
    orgId,
    permissions,
    source: { kind: 'session', id: 'ses_1' },
    tokenId: 'tok_1',
    issuedAt: new Date(NOW.getTime() - 60_000),
    expiresAt: new Date(NOW.getTime() + 600_000),
  };
}

const CALLERS: Record<string, KitCaller> = {
  outbound: caller(['voice.outbound.manage']),
  other: caller(['voice.outbound.manage'], OTHER),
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

function api() {
  return createApiApp({
    verifier,
    routers: [routes],
    logger: silentLogger,
    now: () => NOW,
    services: servicesFor(database, { now: () => NOW }),
  }).app;
}

let keys = 0;
function request(method: string, path: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
  keys += 1;
  return new Request(`http://voice.test${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(method === 'POST' ? { 'idempotency-key': `contacts-key-${keys}` } : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function call(method: string, path: string, token: string, body?: unknown, headers?: Record<string, string>) {
  const res = await api().request(request(method, path, token, body, headers));
  const text = await res.text();
  return { status: res.status, body: text === '' ? null : JSON.parse(text), etag: res.headers.get('etag') };
}

describe('/v1/contacts', () => {
  afterEach(clearContacts);

  it('adds, reads, corrects and deletes a contact', async () => {
    const made = await call('POST', '/v1/contacts', 'outbound', {
      phone: '+15145550101',
      name: 'Jane Doe',
      timezone: 'America/Toronto',
    });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({
      phone: '+15145550101',
      name: 'Jane Doe',
      email: null,
      timezone: 'America/Toronto',
      locale: null,
      blocked_at: null,
    });
    const id = made.body.id as string;
    expect(id.startsWith('con_')).toBe(true);
    const read = await call('GET', `/v1/contacts/${id}`, 'reader');
    expect(read.status).toBe(403);
    const got = await call('GET', `/v1/contacts/${id}`, 'outbound');
    expect(got.status).toBe(200);
    const patched = await call('PATCH', `/v1/contacts/${id}`, 'outbound', { email: 'jane@example.test', name: null });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ email: 'jane@example.test', name: null, phone: '+15145550101' });
    expect((await call('DELETE', `/v1/contacts/${id}`, 'outbound')).status).toBe(204);
    expect((await call('GET', `/v1/contacts/${id}`, 'outbound')).status).toBe(404);
  });

  it('refuses a second contact with the same number, and a correction onto a taken number, with 409', async () => {
    const jane = await call('POST', '/v1/contacts', 'outbound', { phone: '+15145550101' });
    const john = await call('POST', '/v1/contacts', 'outbound', { phone: '+15145550102' });
    expect((await call('POST', '/v1/contacts', 'outbound', { phone: '+15145550101' })).status).toBe(409);
    expect((await call('PATCH', `/v1/contacts/${john.body.id}`, 'outbound', { phone: '+15145550101' })).status).toBe(
      409,
    );
    expect((await call('GET', `/v1/contacts/${jane.body.id}`, 'outbound')).body.phone).toBe('+15145550101');
  });

  it('refuses an email address another contact has, in any capitals, and says so', async () => {
    const taken = 'The organization already has a contact with that email address.';
    await call('POST', '/v1/contacts', 'outbound', { phone: '+15145550101', email: 'jane@example.test' });
    const second = await call('POST', '/v1/contacts', 'outbound', {
      phone: '+15145550102',
      email: 'Jane@Example.test',
    });
    expect(second.status).toBe(409);
    expect(second.body.detail).toBe(taken);
    const john = await call('POST', '/v1/contacts', 'outbound', { phone: '+15145550102' });
    const moved = await call('PATCH', `/v1/contacts/${john.body.id}`, 'outbound', { email: 'JANE@example.test' });
    expect(moved.status).toBe(409);
    expect(moved.body.detail).toBe(taken);
    const other = await call('POST', '/v1/contacts', 'other', { phone: '+15145550101', email: 'jane@example.test' });
    expect(other.status).toBe(201);
  });

  it('pages newest first (by ID, which sorts by creation time), and filters by blocked', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push((await call('POST', '/v1/contacts', 'outbound', { phone: `+1514555011${i}` })).body.id);
    }
    await call('POST', `/v1/contacts/${ids[1]}/block`, 'outbound');
    const pageIds = (page: { body: { items: Array<{ id: string }> } }) => page.body.items.map((item) => item.id);
    const first = await call('GET', '/v1/contacts?limit=2', 'outbound');
    const second = await call('GET', `/v1/contacts?limit=2&cursor=${first.body.next_cursor}`, 'outbound');
    const third = await call('GET', `/v1/contacts?limit=2&cursor=${second.body.next_cursor}`, 'outbound');
    expect([pageIds(first).length, pageIds(second).length, pageIds(third).length]).toEqual([2, 2, 1]);
    expect(third.body.next_cursor).toBeNull();
    expect([...pageIds(first), ...pageIds(second), ...pageIds(third)]).toEqual([...ids].sort().reverse());
    const blocked = await call('GET', '/v1/contacts?blocked=true', 'outbound');
    expect(pageIds(blocked)).toEqual([ids[1]]);
    const open = await call('GET', '/v1/contacts?blocked=false', 'outbound');
    expect(open.body.items).toHaveLength(4);
  });

  it('blocks and unblocks, keeping the first block time', async () => {
    const id = (await call('POST', '/v1/contacts', 'outbound', { phone: '+15145550101' })).body.id;
    const blocked = await call('POST', `/v1/contacts/${id}/block`, 'outbound');
    expect(blocked.status).toBe(200);
    expect(blocked.body.blocked_at).toBe(NOW.toISOString());
    const again = await call('POST', `/v1/contacts/${id}/block`, 'outbound');
    expect(again.body.blocked_at).toBe(NOW.toISOString());
    const unblocked = await call('POST', `/v1/contacts/${id}/unblock`, 'outbound');
    expect(unblocked.body.blocked_at).toBeNull();
    expect((await call('POST', '/v1/contacts/con_missing/block', 'outbound')).status).toBe(404);
  });

  it('answers 412 for a change whose If-Match names an older version', async () => {
    const id = (await call('POST', '/v1/contacts', 'outbound', { phone: '+15145550101' })).body.id;
    const read = await call('GET', `/v1/contacts/${id}`, 'outbound');
    await call('PATCH', `/v1/contacts/${id}`, 'outbound', { name: 'Jane' });
    expect(
      (await call('PATCH', `/v1/contacts/${id}`, 'outbound', { name: 'Janet' }, { 'if-match': read.etag as string }))
        .status,
    ).toBe(412);
    const now = await call('GET', `/v1/contacts/${id}`, 'outbound');
    expect(
      (await call('DELETE', `/v1/contacts/${id}`, 'outbound', undefined, { 'if-match': now.etag as string })).status,
    ).toBe(204);
  });

  it("keeps one organization from another's contacts (12)", async () => {
    const id = (await call('POST', '/v1/contacts', 'outbound', { phone: '+15145550101' })).body.id;
    expect((await call('GET', `/v1/contacts/${id}`, 'other')).status).toBe(404);
    expect((await call('PATCH', `/v1/contacts/${id}`, 'other', { name: 'X' })).status).toBe(404);
    expect((await call('POST', `/v1/contacts/${id}/block`, 'other')).status).toBe(404);
    expect((await call('DELETE', `/v1/contacts/${id}`, 'other')).status).toBe(404);
    expect((await call('GET', '/v1/contacts', 'other')).body.items).toEqual([]);
    // The same number is the other organization's own contact.
    expect((await call('POST', '/v1/contacts', 'other', { phone: '+15145550101' })).status).toBe(201);
  });

  it('lets staff acting as the organization add and block, never unblock or delete (contracts Q242)', async () => {
    const actAs = { 'dr-act-as': ORG };
    const made = await call('POST', '/v1/contacts', 'operator', { phone: '+15145550101' }, actAs);
    expect(made.status).toBe(201);
    expect((await call('POST', `/v1/contacts/${made.body.id}/block`, 'operator', undefined, actAs)).status).toBe(200);
    expect((await call('POST', `/v1/contacts/${made.body.id}/unblock`, 'operator', undefined, actAs)).status).toBe(403);
    expect((await call('DELETE', `/v1/contacts/${made.body.id}`, 'operator', undefined, actAs)).status).toBe(403);
  });
});

// Events (port brief rule 6) ----------------------------------------------------------------------------

/** The events in core's outbox, oldest first. */
async function contactEvents() {
  return asPlatform(database, 'core', (db) =>
    db
      .selectFrom('core.outbox')
      .select(['org_id', 'type', 'aggregate_type', 'aggregate_id', 'aggregate_version', 'payload'])
      .orderBy('id')
      .execute(),
  );
}

describe('contact events', () => {
  afterEach(clearContacts);

  it('publishes created, updated (identities only) and deleted, with the identities and version', async () => {
    const made = await call('POST', '/v1/contacts', 'outbound', { phone: '+15145550101', email: 'Jane@Example.test' });
    const id = made.body.id as string;
    // A name or a block changes no identity, so it publishes nothing.
    await call('PATCH', `/v1/contacts/${id}`, 'outbound', { name: 'Jane' });
    await call('POST', `/v1/contacts/${id}/block`, 'outbound');
    await call('PATCH', `/v1/contacts/${id}`, 'outbound', { phone: '+15145550102', email: null });
    expect((await call('DELETE', `/v1/contacts/${id}`, 'outbound')).status).toBe(204);
    const event = (type: string, version: string, identities: Array<{ kind: string; value_norm: string }>) => ({
      org_id: ORG,
      type,
      aggregate_type: 'contact',
      aggregate_id: id,
      aggregate_version: version,
      payload: { contact_id: id, identities },
    });
    expect(await contactEvents()).toEqual([
      event(CONTACT_EVENTS.created, '1', [
        { kind: 'email', value_norm: 'jane@example.test' },
        { kind: 'phone', value_norm: '+15145550101' },
      ]),
      event(CONTACT_EVENTS.updated, '4', [{ kind: 'phone', value_norm: '+15145550102' }]),
      event(CONTACT_EVENTS.deleted, '5', [{ kind: 'phone', value_norm: '+15145550102' }]),
    ]);
    expect(Object.values(CONTACT_EVENTS)).toEqual([
      'core.contact.created.v1',
      'core.contact.updated.v1',
      'core.contact.merged.v1',
      'core.contact.deleted.v1',
    ]);
  });

  it('publishes nothing when the change rolls back', async () => {
    const service = createContactService({ now: () => NOW });
    await expect(
      withOrg(database.db, ORG, async (tx) => {
        await service.create(tx, { phone: '+15145550101' });
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');
    expect(await contactEvents()).toEqual([]);
  });

  it('merges one contact into another: merged for the loser, updated for the winner', async () => {
    const winner = (await call('POST', '/v1/contacts', 'outbound', { phone: '+15145550101' })).body.id as string;
    const loser = (
      await call('POST', '/v1/contacts', 'outbound', { phone: '+15145550102', email: 'jane@example.test' })
    ).body.id as string;
    const service = createContactService({ now: () => NOW });
    const merged = await withOrg(database.db, ORG, (tx) => service.merge(tx, loser, winner));
    // The winner keeps its own phone as primary and takes the loser's email as its primary email.
    expect(merged).toMatchObject({ id: winner, phone: '+15145550101', email: 'jane@example.test' });
    const events = (await contactEvents()).slice(2);
    expect(events.map((e) => [e.type, e.aggregate_id, e.payload])).toEqual([
      [
        CONTACT_EVENTS.merged,
        loser,
        {
          contact_id: loser,
          identities: [
            { kind: 'email', value_norm: 'jane@example.test' },
            { kind: 'phone', value_norm: '+15145550102' },
          ],
          merged_into_id: winner,
        },
      ],
      [
        CONTACT_EVENTS.updated,
        winner,
        {
          contact_id: winner,
          identities: [
            { kind: 'email', value_norm: 'jane@example.test' },
            { kind: 'phone', value_norm: '+15145550101' },
            { kind: 'phone', value_norm: '+15145550102' },
          ],
        },
      ],
    ]);
    // A merged contact leaves the list, and cannot be merged again.
    expect((await call('GET', '/v1/contacts', 'outbound')).body.items.map((c: { id: string }) => c.id)).toEqual([
      winner,
    ]);
    await expect(withOrg(database.db, ORG, (tx) => service.merge(tx, loser, winner))).rejects.toThrow();
  });
});

describe('merged contacts (review item 27)', () => {
  afterEach(clearContacts);
  const service = createContactService({ now: () => NOW });
  const add = async (phone: string, email?: string) =>
    (await call('POST', '/v1/contacts', 'outbound', { phone, ...(email === undefined ? {} : { email }) })).body
      .id as string;
  const merge = (loser: string, winner: string) => withOrg(database.db, ORG, (tx) => service.merge(tx, loser, winner));

  it('a merged ID is gone from the API (404 naming its survivor), and a patch gives it no identity back', async () => {
    const winner = await add('+15145550101');
    const loser = await add('+15145550102');
    await merge(loser, winner);
    for (const [method, path, body] of [
      ['GET', `/v1/contacts/${loser}`, undefined],
      ['PATCH', `/v1/contacts/${loser}`, { phone: '+15145550109' }],
      ['DELETE', `/v1/contacts/${loser}`, undefined],
      ['POST', `/v1/contacts/${loser}/block`, undefined],
    ] as const) {
      const answer = await call(method, path, 'outbound', body);
      expect(answer.status).toBe(404);
      expect(JSON.stringify(answer.body)).toContain(winner);
    }
    const identities = await asPlatform(database, 'core', (db) =>
      db.selectFrom('core.contact_identities').select(['contact_id', 'value_norm']).orderBy('value_norm').execute(),
    );
    expect(identities).toEqual([
      { contact_id: winner, value_norm: '+15145550101' },
      { contact_id: winner, value_norm: '+15145550102' },
    ]);
    // Other modules holding the merged ID are given the survivor.
    expect((await withOrg(database.db, ORG, (tx) => service.get(tx, loser)))?.id).toBe(winner);
  });

  it("re-points earlier merges at the new survivor, and a merge's loser can't be merged twice at once", async () => {
    const a = await add('+15145550101');
    const b = await add('+15145550102');
    const c = await add('+15145550103');
    await merge(a, b);
    await merge(b, c);
    const rows = await asPlatform(database, 'core', (db) =>
      db.selectFrom('core.contacts').select(['id', 'merged_into_id']).orderBy('id').execute(),
    );
    expect(new Map(rows.map((row) => [row.id, row.merged_into_id]))).toEqual(
      new Map([
        [a, c],
        [b, c],
        [c, null],
      ]),
    );
    // Two merges of the same pair, either way round, at once: one merges, the other is refused.
    const x = await add('+15145550104');
    const y = await add('+15145550105');
    const outcomes = await Promise.all(
      [merge(x, y), merge(y, x)].map((work) =>
        work.then(
          () => 'merged',
          (error: { code?: string }) => error.code ?? String(error),
        ),
      ),
    );
    expect([...outcomes].sort()).toEqual(['conflict', 'merged']);
  });

  it("makes a number the merge brought the contact's phone without a 409", async () => {
    const winner = await add('+15145550101');
    const loser = await add('+15145550102');
    await merge(loser, winner);
    const patched = await call('PATCH', `/v1/contacts/${winner}`, 'outbound', { phone: '+15145550102' });
    expect(patched.status).toBe(200);
    expect(patched.body.phone).toBe('+15145550102');
    const phones = await asPlatform(database, 'core', (db) =>
      db
        .selectFrom('core.contact_identities')
        .select(['value_norm', 'is_primary'])
        .where('contact_id', '=', winner)
        .execute(),
    );
    expect(phones).toEqual([{ value_norm: '+15145550102', is_primary: true }]);
  });

  it('deleting a survivor deletes the contacts merged into it, with an event each', async () => {
    const winner = await add('+15145550101');
    const loser = await add('+15145550102');
    await merge(loser, winner);
    expect((await call('DELETE', `/v1/contacts/${winner}`, 'outbound')).status).toBe(204);
    const deleted = (await contactEvents()).filter((e) => e.type === CONTACT_EVENTS.deleted);
    expect(deleted.map((e) => e.aggregate_id).sort()).toEqual([winner, loser].sort());
    expect(await asPlatform(database, 'core', (db) => db.selectFrom('core.contacts').select('id').execute())).toEqual(
      [],
    );
  });
});

describe('If-Match under a concurrent change (review item 32)', () => {
  afterEach(clearContacts);

  it('compares against the row as it is once the other change commits', async () => {
    const id = (await call('POST', '/v1/contacts', 'outbound', { phone: '+15145550101' })).body.id as string;
    const read = await call('GET', `/v1/contacts/${id}`, 'outbound');
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Another change holds the row: renamed, not yet committed. Ours starts only once it holds the
    // row, so ours is the one that waits.
    let held: () => void = () => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const other = withOrg(database.db, ORG, async (tx) => {
      await createContactService({ now: () => NOW }).update(tx, id, { name: 'Renamed' });
      held();
      await gate;
    });
    await holding;
    const waitingFor = async () =>
      database.owner.transaction().execute(async (trx) => {
        const { rows } = await sql<{ n: number }>`select count(*)::int as n from pg_locks where not granted`.execute(
          trx,
        );
        return rows[0]?.n ?? 0;
      });
    // Our If-Match change starts, and waits for the row.
    const ours = call('PATCH', `/v1/contacts/${id}`, 'outbound', { name: 'Mine' }, { 'if-match': read.etag as string });
    for (let i = 0; i < 200 && (await waitingFor()) === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(await waitingFor()).toBeGreaterThan(0);
    release();
    await other;
    expect((await ours).status).toBe(412);
    expect((await call('GET', `/v1/contacts/${id}`, 'outbound')).body.name).toBe('Renamed');
  });
});

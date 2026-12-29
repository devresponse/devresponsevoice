// `/v1/contacts/{id}/pin` (10.4; QUESTIONS.md Q17): a PIN set as a slow hash in `calls.contact_pins`
// and never answered, who set it, a lock lifted by a new PIN, DR-Act-As, the voice.outbound.manage
// permission, and another organization's contacts (12).

import { inModule, withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { pinMatches } from '../src/secrets.ts';
import { caller, OPERATOR, servicesFor, type TestApi, testApi } from './api-harness.ts';
import { clearMessages, ensureOrg, type Harness, harness, seedContact } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_pin_api_a';
const OTHER = 'org_pin_api_b';
// A made-up PIN, built at run time.
const PIN = ['2', '4', '6', '8'].join('');
const actAs = { 'dr-act-as': ORG };

let h: Harness;
let api: TestApi;

beforeEach(async () => {
  await database.ready();
  await clearMessages(database);
  await ensureOrg(database, ORG);
  await ensureOrg(database, OTHER);
  h = harness();
  const now = h.clock.now();
  api = testApi(servicesFor(database, h), {
    outbound: caller(['voice.outbound.manage'], ORG, now),
    manager: caller(['voice.calls.manage', 'voice.calls.read'], ORG, now),
    other: caller(['voice.outbound.manage'], OTHER, now),
    operator: caller(['voice.ops.manage', 'voice.ops.read'], OPERATOR, now),
  });
});

async function storedPin(contactId: string) {
  return withOrg(database.db, ORG, (tx) =>
    inModule(tx, 'calls', (db) =>
      db
        .selectFrom('calls.contact_pins')
        .select(['pin_hash', 'set_by', 'wrong_entries', 'locked_at'])
        .where('contact_id', '=', contactId)
        .executeTakeFirst(),
    ),
  );
}

describe('/v1/contacts/{id}/pin', () => {
  it('sets a PIN as a slow hash, answers nothing, records who set it, and lifts a lock', async () => {
    const jane = await seedContact(database, ORG, { phone: '+15145550151', name: 'Jane Doe' });
    const set = await api.call('PUT', `/v1/contacts/${jane}/pin`, 'outbound', { pin: PIN });
    expect(set.status).toBe(204);
    expect(set.body).toBeNull();
    const row = await storedPin(jane);
    expect(row?.set_by).toBe(`usr_${ORG}`);
    expect(row?.pin_hash).not.toContain(PIN);
    expect(await pinMatches(PIN, row?.pin_hash ?? '')).toBe(true);

    await withOrg(database.db, ORG, (tx) =>
      inModule(tx, 'calls', (db) =>
        db
          .updateTable('calls.contact_pins')
          .set({ wrong_entries: 3, locked_at: h.clock.now() })
          .where('contact_id', '=', jane)
          .execute(),
      ),
    );
    const again = await api.call('PUT', `/v1/contacts/${jane}/pin`, 'operator', { pin: `${PIN}1` }, actAs);
    expect(again.status).toBe(204);
    const reset = await storedPin(jane);
    expect(reset).toMatchObject({ wrong_entries: 0, locked_at: null, set_by: 'usr_staff' });
  });

  it('refuses a PIN of the wrong shape, an unknown contact, and a caller without voice.outbound.manage', async () => {
    const jane = await seedContact(database, ORG, { phone: '+15145550151', name: 'Jane Doe' });
    expect((await api.call('PUT', `/v1/contacts/${jane}/pin`, 'outbound', { pin: '12' })).status).toBe(422);
    expect((await api.call('PUT', '/v1/contacts/con_unknown/pin', 'outbound', { pin: PIN })).status).toBe(404);
    expect((await api.call('PUT', `/v1/contacts/${jane}/pin`, 'manager', { pin: PIN })).status).toBe(403);
  });

  it('removes a PIN, answers 204 when there was none, and 404 only for an unknown contact', async () => {
    const jane = await seedContact(database, ORG, { phone: '+15145550151', name: 'Jane Doe' });
    await api.call('PUT', `/v1/contacts/${jane}/pin`, 'outbound', { pin: PIN });
    expect((await api.call('DELETE', `/v1/contacts/${jane}/pin`, 'outbound')).status).toBe(204);
    expect(await storedPin(jane)).toBeUndefined();
    expect((await api.call('DELETE', `/v1/contacts/${jane}/pin`, 'operator', undefined, actAs)).status).toBe(204);
    expect((await api.call('DELETE', '/v1/contacts/con_unknown/pin', 'outbound')).status).toBe(404);
  });

  it("another organization's contact doesn't exist for this one, and its PIN is left alone (12)", async () => {
    const jane = await seedContact(database, ORG, { phone: '+15145550151', name: 'Jane Doe' });
    await api.call('PUT', `/v1/contacts/${jane}/pin`, 'outbound', { pin: PIN });
    expect((await api.call('PUT', `/v1/contacts/${jane}/pin`, 'other', { pin: `${PIN}9` })).status).toBe(404);
    expect((await api.call('DELETE', `/v1/contacts/${jane}/pin`, 'other')).status).toBe(404);
    expect(await pinMatches(PIN, (await storedPin(jane))?.pin_hash ?? '')).toBe(true);
  });
});

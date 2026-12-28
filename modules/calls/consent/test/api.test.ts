// The consent and do-not-call endpoints (10.4 "Consents", "Do-not-call"; contracts Q242, Q271): what
// each answers, paging newest first, the source each keeps, removal that leaves the records, what
// staff acting for an organization may do, and one organization never reaching another's records.

import { withOrg } from '@devresponse/voice-db';
import { useTestDatabase } from '@devresponse/voice-db/testing';
import { beforeEach, describe, expect, it } from '@devresponse/voice-testing';
import { caller, OPERATOR, servicesFor, type TestApi, testApi } from './api-harness.ts';
import { clearConsent, ensureOrg, type Harness, harness, seedContact } from './helpers.ts';

const database = useTestDatabase();
const ORG = 'org_cons_api_a';
const OTHER = 'org_cons_api_b';
const JANE = '+15145550141';
const JOHN = '+15145550142';
const NOW = new Date('2026-12-07T15:00:00Z');
const actAs = { 'dr-act-as': ORG };

let h: Harness;
let api: TestApi;
let jane: string;

function grant(contactId: string, extra: Record<string, unknown> = {}) {
  return {
    contact_id: contactId,
    channel: 'voice',
    purpose: 'survey',
    status: 'granted',
    wording: 'Signed form: "You may call me for a short survey after each visit."',
    source_ref: 'form-2026-0042',
    ...extra,
  };
}

beforeEach(async () => {
  await database.ready();
  await clearConsent(database);
  await ensureOrg(database, ORG);
  await ensureOrg(database, OTHER);
  h = harness();
  h.clock.set(NOW);
  jane = await seedContact(database, ORG, { phone: JANE, name: 'Jane Doe' });
  api = testApi(servicesFor(database, h), {
    staff: caller(['voice.outbound.manage'], ORG, NOW),
    reader: caller(['voice.calls.read'], ORG, NOW),
    other: caller(['voice.outbound.manage'], OTHER, NOW),
    operator: caller(['voice.ops.manage', 'voice.ops.read'], OPERATOR, NOW),
  });
});

describe('POST /v1/consents', () => {
  it("records for the contact's number with source api and the organization's reference, and answers 201 (Q271)", async () => {
    const res = await api.call('POST', '/v1/consents', 'staff', grant(jane, { in_writing: true }));
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: res.body.id,
      contact_id: jane,
      phone: JANE,
      channel: 'voice',
      purpose: 'survey',
      status: 'granted',
      source: { kind: 'api', ref: 'form-2026-0042' },
      wording: 'Signed form: "You may call me for a short survey after each visit."',
      in_writing: true,
      at: NOW.toISOString(),
    });
    expect(h.events.forOrg(ORG).map((event) => event.type)).toEqual(['consent.changed']);
    const status = await withOrg(database.db, ORG, (tx) => h.consent.taskConsentInWriting(tx, JANE, 'survey'));
    expect(status).toBe(true);
  });

  it('keeps the time given, and refuses a grant for any or a time in the future with 422', async () => {
    const at = new Date(NOW.getTime() - 86_400_000).toISOString();
    const past = await api.call('POST', '/v1/consents', 'staff', grant(jane, { at }));
    expect(past.status).toBe(201);
    expect(past.body.at).toBe(at);
    expect(past.body.in_writing).toBe(false);
    const any = await api.call('POST', '/v1/consents', 'staff', grant(jane, { purpose: 'any' }));
    expect(any.status).toBe(422);
    const future = await api.call(
      'POST',
      '/v1/consents',
      'staff',
      grant(jane, { at: new Date(NOW.getTime() + 60_000).toISOString() }),
    );
    expect(future.status).toBe(422);
  });

  it('"stop calling me" recorded through the API puts the number on the do-not-call list (11.3)', async () => {
    const res = await api.call(
      'POST',
      '/v1/consents',
      'staff',
      grant(jane, { purpose: 'any', status: 'withdrawn', wording: 'Phoned the front desk: "Stop calling me."' }),
    );
    expect(res.status).toBe(201);
    const lookup = await api.call('GET', `/v1/do-not-call?phone=${encodeURIComponent(JANE)}`, 'staff');
    expect(lookup.body).toMatchObject({ listed: true, entry: { source: { kind: 'api', ref: 'form-2026-0042' } } });
  });

  it("answers 404 for a contact that doesn't exist, or that is another organization's", async () => {
    expect((await api.call('POST', '/v1/consents', 'staff', grant('con_missing'))).status).toBe(404);
    expect((await api.call('POST', '/v1/consents', 'other', grant(jane))).status).toBe(404);
    expect(h.events.emitted).toEqual([]);
  });

  it('is refused to staff acting for the organization (Q242: consents are read-only under DR-Act-As)', async () => {
    const res = await api.call('POST', '/v1/consents', 'operator', grant(jane), actAs);
    expect(res.status).toBe(403);
    expect(h.events.emitted).toEqual([]);
  });
});

describe('GET /v1/contacts/{id}/consents', () => {
  it("lists the records for the contact's number newest first, the last appended first at the same instant, in pages", async () => {
    const at = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
    const ids: string[] = [];
    for (const [purpose, minutes] of [
      ['survey', 30],
      ['reminder', 10],
      ['follow_up', 10],
      ['selling', 20],
    ] as const) {
      const res = await api.call('POST', '/v1/consents', 'staff', grant(jane, { purpose, at: at(minutes) }));
      expect(res.status).toBe(201);
      ids.push(res.body.id);
    }
    // Another number's record never shows.
    const john = await seedContact(database, ORG, { phone: JOHN, name: 'John Doe' });
    await api.call('POST', '/v1/consents', 'staff', grant(john));

    const first = await api.call('GET', `/v1/contacts/${jane}/consents?limit=3`, 'staff');
    expect(first.status).toBe(200);
    expect(first.body.items.map((item: { id: string }) => item.id)).toEqual([ids[2], ids[1], ids[3]]);
    expect(first.body.items.every((item: { contact_id: string }) => item.contact_id === jane)).toBe(true);
    expect(first.body.next_cursor).not.toBeNull();
    const second = await api.call(
      'GET',
      `/v1/contacts/${jane}/consents?limit=3&cursor=${first.body.next_cursor}`,
      'staff',
    );
    expect(second.body.items.map((item: { id: string }) => item.id)).toEqual([ids[0]]);
    expect(second.body.next_cursor).toBeNull();
  });

  it("answers 404 for an unknown contact and for another organization's, and 422 for a cursor it didn't write", async () => {
    expect((await api.call('GET', '/v1/contacts/con_missing/consents', 'staff')).status).toBe(404);
    expect((await api.call('GET', `/v1/contacts/${jane}/consents`, 'other')).status).toBe(404);
    expect((await api.call('GET', `/v1/contacts/${jane}/consents?cursor=bm90LWEtY3Vyc29y`, 'staff')).status).toBe(422);
  });

  it('may be read by staff acting for the organization', async () => {
    await api.call('POST', '/v1/consents', 'staff', grant(jane));
    const res = await api.call('GET', `/v1/contacts/${jane}/consents`, 'operator', undefined, actAs);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
  });
});

describe('/v1/do-not-call', () => {
  const path = (phone: string) => `/v1/do-not-call?phone=${encodeURIComponent(phone)}`;

  it("adds a number with the caller's kit user as its source, for a calendar year, and looks it up (Q271)", async () => {
    expect((await api.call('GET', path(JOHN), 'staff')).body).toEqual({ listed: false, entry: null });
    const added = await api.call('POST', '/v1/do-not-call', 'staff', { phone: JOHN });
    expect(added.status).toBe(201);
    const entry = {
      source: { kind: 'api', ref: `usr_${ORG}` },
      at: NOW.toISOString(),
      expires_at: '2027-12-07T15:00:00.000Z',
    };
    expect(added.body).toEqual(entry);
    expect((await api.call('GET', path(JOHN), 'staff')).body).toEqual({ listed: true, entry });
    expect(JSON.stringify(added.body)).not.toContain('5550142');
  });

  it('removes a number under any key and answers 204 whether or not it was listed; the records stay, so the opt-out still counts', async () => {
    await withOrg(database.db, ORG, (tx) =>
      h.consent.recordFromCall(
        tx,
        {
          orgId: ORG,
          agentId: 'agt_1',
          callId: 'call_api_1',
          direction: 'inbound',
          taskId: null,
          phone: JANE,
          keypad: true,
        },
        { channel: 'voice', purpose: 'any', status: 'withdrawn', wording: 'Caller: "Stop calling me."' },
      ),
    );
    h.rotate();
    expect((await api.call('DELETE', path(JANE), 'staff')).status).toBe(204);
    expect((await api.call('GET', path(JANE), 'staff')).body).toEqual({ listed: false, entry: null });
    expect((await api.call('DELETE', path(JANE), 'staff')).status).toBe(204);
    expect(await withOrg(database.db, ORG, (tx) => h.consent.optedOut(tx, JANE))).toBe(true);
    expect(h.events.forOrg(ORG)).toHaveLength(1);
  });

  it('lets staff acting for the organization add an entry but never remove one (Q242)', async () => {
    const added = await api.call('POST', '/v1/do-not-call', 'operator', { phone: JOHN }, actAs);
    expect(added.status).toBe(201);
    expect(added.body.source).toEqual({ kind: 'api', ref: 'usr_staff' });
    expect((await api.call('DELETE', path(JOHN), 'operator', undefined, actAs)).status).toBe(403);
    expect((await api.call('GET', path(JOHN), 'operator', undefined, actAs)).body.listed).toBe(true);
  });

  it("one organization neither sees, adds to nor removes from another's list", async () => {
    await api.call('POST', '/v1/do-not-call', 'staff', { phone: JOHN });
    expect((await api.call('GET', path(JOHN), 'other')).body).toEqual({ listed: false, entry: null });
    expect((await api.call('DELETE', path(JOHN), 'other')).status).toBe(204);
    expect((await api.call('GET', path(JOHN), 'staff')).body.listed).toBe(true);
    await api.call('POST', '/v1/do-not-call', 'other', { phone: JANE });
    expect((await api.call('GET', path(JANE), 'staff')).body.listed).toBe(false);
  });

  it('needs voice.outbound.manage', async () => {
    expect((await api.call('GET', path(JOHN), 'reader')).status).toBe(403);
    expect((await api.call('POST', '/v1/do-not-call', 'reader', { phone: JOHN })).status).toBe(403);
  });
});

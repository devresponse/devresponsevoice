// FakeContactService against its own contract suite (W1-API; 8 `contacts`; domains/contacts.ts), and
// the fake's own behaviour: IDs from a counter, its clock, blank names, its seed control and the
// copies it returns.

import { describe, expect, it } from '@devresponse/voice-testing';
import { FakeContactService } from '../src/fakes/contacts.ts';
import { fakeOrgTransaction } from '../src/fakes/org-transaction.ts';
import { type ContactServiceDriver, contactServiceContract } from '../src/suites/contacts.ts';

/** A clock a test sets by hand. */
class ManualClock {
  #ms = Date.parse('2026-12-04T15:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date): void {
    this.#ms = at.getTime();
  }

  advance(seconds: number): void {
    this.#ms += seconds * 1000;
  }
}

contactServiceContract('FakeContactService', {
  create: () => {
    const clock = new ManualClock();
    const contacts = new FakeContactService({ now: clock.now });
    const driver: ContactServiceDriver = {
      inTransaction: (orgId, work) => work(fakeOrgTransaction(orgId)),
      seedContact: (orgId, seed) => contacts.seedContact(orgId, seed).id,
      setNow: (at) => clock.set(at),
    };
    return { subject: contacts, driver };
  },
});

// The fake's own behaviour and test controls ------------------------------------------------------------

const ORG = 'org_a';
const OTHER_ORG = 'org_b';
const JANE = '+15145550161';
const JOHN = '+15145550162';

describe('FakeContactService', () => {
  it('gives contact IDs from a counter and stamps each contact with its clock', async () => {
    const clock = new ManualClock();
    const contacts = new FakeContactService({ now: clock.now });
    const jane = await contacts.findOrCreate(fakeOrgTransaction(ORG), { phone: JANE });
    clock.advance(60);
    const john = await contacts.findOrCreate(fakeOrgTransaction(OTHER_ORG), { phone: JOHN });
    expect([jane.id, john.id]).toEqual(['con_1', 'con_2']);
    expect([jane.createdAt.toISOString(), john.createdAt.toISOString()]).toEqual([
      '2026-12-04T15:00:00.000Z',
      '2026-12-04T15:01:00.000Z',
    ]);
  });

  it('runs by default on a clock stopped at 2026-01-01T00:00:00Z, so contact times are the same on every run (README "Fakes")', async () => {
    const contacts = new FakeContactService();
    const made = await contacts.findOrCreate(fakeOrgTransaction(ORG), { phone: JANE });
    const seeded = contacts.seedContact(ORG, { phone: JOHN });
    expect([made.createdAt.toISOString(), seeded.createdAt.toISOString()]).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
    ]);
  });

  it('skips the IDs seeded contacts took when it counts', async () => {
    const contacts = new FakeContactService({ now: new ManualClock().now });
    contacts.seedContact(OTHER_ORG, { phone: JOHN, id: 'con_1' });
    const jane = await contacts.findOrCreate(fakeOrgTransaction(ORG), { phone: JANE });
    expect(jane.id).toBe('con_2');
  });

  it('counts a blank name as no name: it never fills a name, and a contact made with one has none', async () => {
    const contacts = new FakeContactService({ now: new ManualClock().now });
    const tx = fakeOrgTransaction(ORG);
    expect((await contacts.findOrCreate(tx, { phone: JANE, name: '' })).name).toBeNull();
    expect((await contacts.findOrCreate(tx, { phone: JANE, name: '   ' })).name).toBeNull();
    expect((await contacts.findOrCreate(tx, { phone: JANE, name: 'Jane Doe' })).name).toBe('Jane Doe');
  });

  it("throws a TypeError for a number that isn't E.164, a caller's bug, and stores nothing", async () => {
    const contacts = new FakeContactService({ now: new ManualClock().now });
    await expect(contacts.findOrCreate(fakeOrgTransaction(ORG), { phone: '5145550161' })).rejects.toThrow(TypeError);
    expect(contacts.contactsOf(ORG)).toEqual([]);
  });

  it('seeds a contact with the defaults named, which every reader then answers', async () => {
    const clock = new ManualClock();
    const contacts = new FakeContactService({ now: clock.now });
    const seeded = contacts.seedContact(ORG, { phone: JANE });
    expect(seeded).toEqual({
      id: 'con_1',
      phone: JANE,
      name: null,
      email: null,
      timeZone: null,
      locale: null,
      blockedAt: null,
      createdAt: clock.now(),
    });
    expect(await contacts.get(fakeOrgTransaction(ORG), seeded.id)).toEqual(seeded);
    expect(await contacts.findByNumber(fakeOrgTransaction(ORG), JANE)).toEqual(seeded);
    expect(contacts.contactsOf(ORG)).toEqual([seeded]);
  });

  it('refuses to seed a bad number, time zone or locale, a blank name, a number the organization has, or an ID in use', () => {
    const contacts = new FakeContactService({ now: new ManualClock().now });
    contacts.seedContact(ORG, { phone: JANE, id: 'con_jane' });
    expect(() => contacts.seedContact(ORG, { phone: '5145550162' })).toThrow(TypeError);
    expect(() => contacts.seedContact(ORG, { phone: JOHN, timeZone: '+05:00' })).toThrow(TypeError);
    expect(() => contacts.seedContact(ORG, { phone: JOHN, locale: 'french' })).toThrow(TypeError);
    expect(() => contacts.seedContact(ORG, { phone: JOHN, name: ' ' })).toThrow(TypeError);
    expect(() => contacts.seedContact(ORG, { phone: JANE })).toThrow(Error);
    expect(() => contacts.seedContact(OTHER_ORG, { phone: JOHN, id: 'con_jane' })).toThrow(Error);
    expect(contacts.contactsOf(ORG).map((contact) => contact.id)).toEqual(['con_jane']);
    expect(contacts.contactsOf(OTHER_ORG)).toEqual([]);
  });

  it("lists the organization's contacts, oldest first, including those findOrCreate made", async () => {
    const contacts = new FakeContactService({ now: new ManualClock().now });
    const john = contacts.seedContact(ORG, { phone: JOHN, name: 'John Roe' });
    const jane = await contacts.findOrCreate(fakeOrgTransaction(ORG), { phone: JANE, name: 'Jane Doe' });
    await contacts.findOrCreate(fakeOrgTransaction(OTHER_ORG), { phone: JANE });
    expect(contacts.contactsOf(ORG)).toEqual([john, jane]);
  });

  it('returns copies, so a test changing what it read changes nothing stored', async () => {
    const contacts = new FakeContactService({ now: new ManualClock().now });
    const tx = fakeOrgTransaction(ORG);
    const blockedAt = new Date('2026-11-20T18:00:00Z');
    const seeded = contacts.seedContact(ORG, { phone: JANE, name: 'Jane Doe', blockedAt });
    blockedAt.setTime(0);
    seeded.name = 'Changed';
    const read = await contacts.get(tx, seeded.id);
    if (read !== null) read.name = 'Changed';
    const found = await contacts.findByNumber(tx, JANE);
    found?.blockedAt?.setTime(0);
    const answered = await contacts.findOrCreate(tx, { phone: JANE });
    answered.email = 'changed@example.com';
    const [listed] = contacts.contactsOf(ORG);
    if (listed !== undefined) listed.name = 'Changed';
    expect(await contacts.get(tx, seeded.id)).toMatchObject({ name: 'Jane Doe', email: null });
    expect((await contacts.get(tx, seeded.id))?.blockedAt?.toISOString()).toBe('2026-11-20T18:00:00.000Z');
  });
});

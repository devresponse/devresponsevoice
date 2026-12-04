// The ContactService contract (W1-API; 8 `contacts`; 10.4 `/v1/contacts`; 12). W1-API's service passes
// it against its test database, and so does FakeContactService. The interface makes a contact from a
// number and a name only, so the driver seeds contacts with every field set, as `/v1/contacts` and
// blocking a number leave them, and runs every call in a transaction it opens as the organization
// (TransactionDriver). One test makes a number from two transactions at once: the driver never queues
// them, which the test checks first (expectConcurrentTransactions). Records are compared whole, with
// toEqual, so every field of ContactRecord is checked, Dates by their time.

import { describe, expect } from '@devresponse/voice-testing';
import type { ContactId, E164, OrgId } from '../common.ts';
import type { ContactRecord, ContactService } from '../domains/contacts.ts';
import {
  type CreateInstance,
  driverMethod,
  expectConcurrentTransactions,
  type SkipOption,
  type SuiteInstance,
  type TransactionDriver,
  testOrSkip,
} from './instance.ts';

type Awaitable<T> = T | Promise<T>;

/**
 * The suite's optional features (README "Optional features"; SkipOption). An implementation that
 * can't give a feature's driver method lists the feature in `skip`.
 * - `clock`: `setNow`, to show findOrCreate stamps a contact with the time it made it (8
 *   `contacts.created_at`). An implementation that leaves the stamp to the database's clock can't.
 */
export type ContactServiceFeature = 'clock';

/** What contactServiceContract needs beyond ContactService, bound to the subject. */
export interface ContactServiceDriver extends TransactionDriver {
  /**
   * A contact of the organization with every field as given (8 `contacts`), as `/v1/contacts` and
   * blocking a number leave it. Resolves to its ID. The suite never seeds a number the organization
   * already has.
   */
  seedContact(orgId: OrgId, seed: Omit<ContactRecord, 'id'>): Awaitable<ContactId>;
  /**
   * Feature `clock`: sets the subject's clock to `at`, which stamps the contacts findOrCreate makes.
   * The suite only moves it forward.
   */
  setNow?(at: Date): unknown;
}

/** How contactServiceContract reaches the service under test, and the features it can't support. */
export interface ContactServiceContractOptions extends SkipOption<ContactServiceFeature> {
  /** A fresh service with no contacts, and its driver, for each test; `dispose` runs after the test. */
  create: CreateInstance<ContactService, ContactServiceDriver>;
}

type Instance = SuiteInstance<ContactService, ContactServiceDriver>;

// Fixtures -----------------------------------------------------------------------------------------

const ORG_A = 'org_contacts_contract_a';
const ORG_B = 'org_contacts_contract_b';

// Numbers in the range reserved for fiction (555-0100 to 555-0199), never real ones (AGENTS.md).
const JANE: E164 = '+15145550161';
const JOHN: E164 = '+15145550162';
const SAM: E164 = '+15145550163';

/** Monday 7 December 2026, 10:00 in Toronto. */
const NOW = new Date('2026-12-07T15:00:00Z');
const HOUR_MS = 3_600_000;

/** A contact with every field set: made through the API a month ago, and since blocked. */
const JANE_ON_FILE: Omit<ContactRecord, 'id'> = {
  phone: JANE,
  name: 'Jane Doe',
  email: 'jane.doe@example.com',
  timeZone: 'America/Toronto',
  locale: 'fr-CA',
  blockedAt: new Date('2026-11-20T18:00:00Z'),
  createdAt: new Date('2026-11-02T14:30:00Z'),
};

const JOHN_ON_FILE: Omit<ContactRecord, 'id'> = {
  phone: JOHN,
  name: 'John Roe',
  email: null,
  timeZone: 'America/Vancouver',
  locale: 'en',
  blockedAt: null,
  createdAt: new Date('2026-10-15T20:00:00Z'),
};

/** A contact findOrCreate made: the number, the name given, nothing else known. */
function made(contact: ContactRecord, phone: E164, name: string | null): ContactRecord {
  return {
    id: contact.id,
    phone,
    name,
    email: null,
    timeZone: null,
    locale: null,
    blockedAt: null,
    createdAt: contact.createdAt,
  };
}

/** One test's view of the subject: each call in its own transaction as the organization. */
class ContactSuiteCase {
  readonly driver: ContactServiceDriver;
  readonly #service: ContactService;

  constructor(instance: Instance) {
    this.driver = instance.driver;
    this.#service = instance.subject;
  }

  async seed(seed: Omit<ContactRecord, 'id'>, orgId: OrgId = ORG_A): Promise<ContactRecord> {
    const id = await this.driver.seedContact(orgId, seed);
    return { id, ...seed };
  }

  get(id: ContactId, orgId: OrgId = ORG_A): Promise<ContactRecord | null> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.get(tx, id));
  }

  byNumber(phone: E164, orgId: OrgId = ORG_A): Promise<ContactRecord | null> {
    return this.driver.inTransaction(orgId, (tx) => this.#service.findByNumber(tx, phone));
  }

  /** findOrCreate, checking the record answered has an ID and a creation time. */
  async findOrCreate(input: { phone: E164; name?: string | null }, orgId: OrgId = ORG_A): Promise<ContactRecord> {
    const contact = await this.driver.inTransaction(orgId, (tx) => this.#service.findOrCreate(tx, input));
    expect(typeof contact.id).toBe('string');
    expect(contact.id.length).toBeGreaterThan(0);
    expect(contact.createdAt).toBeInstanceOf(Date);
    expect(Number.isNaN(contact.createdAt.getTime())).toBe(false);
    return contact;
  }
}

export function contactServiceContract(subject: string, options: ContactServiceContractOptions): void {
  /** One test with a fresh instance, disposed of after it; skipped when its feature is in `options.skip`. */
  const test = (
    title: string,
    body: (c: ContactSuiteCase) => Promise<void>,
    feature: ContactServiceFeature | null = null,
  ): void => {
    testOrSkip(options.skip, feature, title, async () => {
      const instance = await options.create();
      try {
        await body(new ContactSuiteCase(instance));
      } finally {
        await instance.dispose?.();
      }
    });
  };

  describe(`ContactService contract: ${subject}`, () => {
    describe('findOrCreate', () => {
      test("makes a contact for a number the organization doesn't have, with the name given and nothing else known (8 contacts)", async (c) => {
        const jane = await c.findOrCreate({ phone: JANE, name: 'Jane Doe' });
        expect(jane).toEqual(made(jane, JANE, 'Jane Doe'));
        expect(await c.get(jane.id)).toEqual(jane);
        expect(await c.byNumber(JANE)).toEqual(jane);
      });

      test('a contact made without a name has none (8 contacts.name)', async (c) => {
        const jane = await c.findOrCreate({ phone: JANE });
        const john = await c.findOrCreate({ phone: JOHN, name: null });
        expect(jane).toEqual(made(jane, JANE, null));
        expect(john).toEqual(made(john, JOHN, null));
        expect(await c.get(jane.id)).toEqual(jane);
        expect(await c.get(john.id)).toEqual(john);
      });

      test('answers the contact the number already has, every field as stored (8: unique per organization and number)', async (c) => {
        const jane = await c.seed(JANE_ON_FILE);
        expect(await c.findOrCreate({ phone: JANE })).toEqual(jane);
        expect(await c.findOrCreate({ phone: JANE, name: null })).toEqual(jane);
        expect(await c.get(jane.id)).toEqual(jane);

        const john = await c.findOrCreate({ phone: JOHN, name: 'John Roe' });
        expect(await c.findOrCreate({ phone: JOHN, name: 'John Roe' })).toEqual(john);
        expect(await c.byNumber(JOHN)).toEqual(john);
      });

      test('a name fills an empty name, and nothing else of the contact changes (domains/contacts.ts)', async (c) => {
        const jane = await c.seed({ ...JANE_ON_FILE, name: null, blockedAt: null });
        const filled = await c.findOrCreate({ phone: JANE, name: 'Jane Doe' });
        expect(filled).toEqual({ ...jane, name: 'Jane Doe' });
        expect(await c.get(jane.id)).toEqual(filled);

        const john = await c.findOrCreate({ phone: JOHN });
        const named = await c.findOrCreate({ phone: JOHN, name: 'John Roe' });
        expect(named).toEqual({ ...john, name: 'John Roe' });
        expect(await c.byNumber(JOHN)).toEqual(named);
      });

      test('a blank name counts as none: it is never stored and fills nothing (domains/contacts.ts)', async (c) => {
        const jane = await c.findOrCreate({ phone: JANE, name: '   ' });
        expect(jane).toEqual(made(jane, JANE, null));
        expect(await c.findOrCreate({ phone: JANE, name: '' })).toEqual(jane);
        expect(await c.get(jane.id)).toEqual(jane);
        expect(await c.findOrCreate({ phone: JANE, name: 'Jane Doe' })).toEqual({ ...jane, name: 'Jane Doe' });
      });

      test('a name said on a call never overwrites one on file (domains/contacts.ts)', async (c) => {
        const jane = await c.seed(JANE_ON_FILE);
        expect(await c.findOrCreate({ phone: JANE, name: 'Janet' })).toEqual(jane);
        expect(await c.get(jane.id)).toEqual(jane);

        const john = await c.findOrCreate({ phone: JOHN, name: 'John Roe' });
        expect(await c.findOrCreate({ phone: JOHN, name: 'Johnny' })).toEqual(john);
        expect(await c.findOrCreate({ phone: JOHN })).toEqual(john);
        expect(await c.byNumber(JOHN)).toEqual(john);
      });

      test('two transactions that make the same number at once get the same contact (domains/contacts.ts)', async (c) => {
        await expectConcurrentTransactions(c.driver, ORG_A);
        const [first, second] = await Promise.all([
          c.findOrCreate({ phone: JANE, name: 'Jane Doe' }),
          c.findOrCreate({ phone: JANE, name: 'Jane Doe' }),
        ]);
        expect(second).toEqual(first);
        expect(await c.byNumber(JANE)).toEqual(first);
      });

      test('each number gets its own contact, with its own ID (10.4)', async (c) => {
        const jane = await c.findOrCreate({ phone: JANE });
        const john = await c.findOrCreate({ phone: JOHN });
        const sam = await c.seed({ ...JOHN_ON_FILE, phone: SAM, name: 'Sam Poe' });
        expect(new Set([jane.id, john.id, sam.id]).size).toBe(3);
        expect(await c.byNumber(JANE)).toEqual(jane);
        expect(await c.byNumber(JOHN)).toEqual(john);
        expect(await c.byNumber(SAM)).toEqual(sam);
        expect(await c.get(john.id)).toEqual(john);
      });

      test(
        'stamps a contact with the time it made it, and the stamp never changes (8 contacts.created_at)',
        async (c) => {
          const setNow = driverMethod(c.driver, 'setNow');
          await setNow(NOW);
          const jane = await c.findOrCreate({ phone: JANE });
          expect(jane.createdAt).toEqual(NOW);
          const later = new Date(NOW.getTime() + HOUR_MS);
          await setNow(later);
          expect(await c.findOrCreate({ phone: JANE, name: 'Jane Doe' })).toEqual({ ...jane, name: 'Jane Doe' });
          expect((await c.findOrCreate({ phone: JOHN })).createdAt).toEqual(later);
          expect((await c.get(jane.id))?.createdAt).toEqual(NOW);
        },
        'clock',
      );
    });

    describe('get and findByNumber', () => {
      test('answer every field of the contact as stored (8 contacts)', async (c) => {
        const jane = await c.seed(JANE_ON_FILE);
        const john = await c.seed(JOHN_ON_FILE);
        expect(await c.get(jane.id)).toEqual(jane);
        expect(await c.byNumber(JANE)).toEqual(jane);
        expect(await c.get(john.id)).toEqual(john);
        expect(await c.byNumber(JOHN)).toEqual(john);
      });

      test("answer null for a contact the organization doesn't have, without an error (domains/contacts.ts)", async (c) => {
        expect(await c.get('con_missing_contacts_contract')).toBeNull();
        expect(await c.byNumber(SAM)).toBeNull();
        const jane = await c.findOrCreate({ phone: JANE });
        expect(await c.byNumber(SAM)).toBeNull();
        expect(await c.get(`${jane.id}_missing`)).toBeNull();
      });
    });

    describe('tenant isolation', () => {
      test('one organization can\'t read another\'s contacts (12; AGENTS.md "Tenant isolation")', async (c) => {
        const jane = await c.findOrCreate({ phone: JANE }, ORG_A);
        const john = await c.seed(JOHN_ON_FILE, ORG_A);
        expect(await c.get(jane.id, ORG_B)).toBeNull();
        expect(await c.get(john.id, ORG_B)).toBeNull();
        expect(await c.byNumber(JANE, ORG_B)).toBeNull();
        expect(await c.byNumber(JOHN, ORG_B)).toBeNull();
        expect(await c.get(jane.id, ORG_A)).toEqual(jane);
      });

      test("findOrCreate in another organization makes that organization's own contact, and leaves the first one as it was (12)", async (c) => {
        const janeOfA = await c.findOrCreate({ phone: JANE }, ORG_A);
        const johnOfA = await c.seed(JOHN_ON_FILE, ORG_A);

        const janeOfB = await c.findOrCreate({ phone: JANE, name: 'Janet Roe' }, ORG_B);
        expect(janeOfB.id).not.toBe(janeOfA.id);
        expect(janeOfB).toEqual(made(janeOfB, JANE, 'Janet Roe'));
        const johnOfB = await c.findOrCreate({ phone: JOHN, name: 'Johnny' }, ORG_B);
        expect(johnOfB.id).not.toBe(johnOfA.id);
        expect(johnOfB).toEqual(made(johnOfB, JOHN, 'Johnny'));

        expect(await c.get(janeOfA.id, ORG_A)).toEqual(janeOfA);
        expect(await c.byNumber(JANE, ORG_A)).toEqual(janeOfA);
        expect(await c.get(johnOfA.id, ORG_A)).toEqual(johnOfA);
        expect(await c.byNumber(JANE, ORG_B)).toEqual(janeOfB);
        expect(await c.get(janeOfB.id, ORG_A)).toBeNull();
      });
    });
  });
}

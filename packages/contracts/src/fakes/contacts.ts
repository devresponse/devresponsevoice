// An in-memory ContactService (W1-API; 8 `contacts`) for the tests of every domain that reaches
// contacts through it: appointments, tasks, caller verification, messages and the dialer. Deterministic:
// IDs come from a counter (`con_1`, `con_2`…) and times from the clock it is given, which stands
// still at 2026-01-01T00:00:00Z when none is. Contacts are kept per organization (`tx.orgId`), so
// another organization's contact doesn't exist for a transaction (12).

import {
  type ContactId,
  type E164,
  E164Schema,
  type LanguageTag,
  LanguageTagSchema,
  type OrgId,
  type OrgTransaction,
  type TimeZone,
  TimeZoneSchema,
} from '../common.ts';
import type { ContactRecord, ContactService } from '../domains/contacts.ts';

/** What FakeContactService takes. */
export interface FakeContactServiceOptions {
  /**
   * Stamps each contact it makes (`createdAt`). Default: stopped at 2026-01-01T00:00:00Z, so that
   * runs are deterministic (README "Fakes"); a test that tells contacts apart by time gives a clock it
   * can move.
   */
  now?: () => Date;
}

/** The default clock's time: it never moves. */
const FAKE_CONTACTS_EPOCH_MS = Date.UTC(2026, 0, 1);

/**
 * A contact for `FakeContactService.seedContact`, with fields the interface can't set: what
 * `/v1/contacts` and blocking a number leave (10.4). Absent fields take the defaults named.
 */
export interface FakeContactSeed {
  phone: E164;
  /** Default null. A blank name is refused: a contact without a name has null. */
  name?: string | null;
  /** Default null. */
  email?: string | null;
  /** Default null. */
  timeZone?: TimeZone | null;
  /** Default null. */
  locale?: LanguageTag | null;
  /** Default null: not blocked. */
  blockedAt?: Date | null;
  /** Default: now, by the fake's clock. */
  createdAt?: Date;
  /** Default: the next free `con_N`. Give one to match a contact another fake already has, such as FakeTaskService's. */
  id?: ContactId;
}

/**
 * ContactService in memory (W1-API). Follows domains/contacts.ts:
 * - get and findByNumber read the transaction's organization only, and answer null for a contact it
 *   doesn't have;
 * - findOrCreate answers the organization's contact with the number (one per organization and number),
 *   or makes one with the name given and nothing else known. A name fills an empty name only: it never
 *   overwrites one on file, and nothing else of the contact changes. It does its work without
 *   awaiting, so two calls at once get one contact.
 *
 * A blank name (empty, or spaces only) counts as no name: findOrCreate neither stores nor fills one
 * (the reading this fake takes). findOrCreate throws a TypeError for a number that isn't E.164, a
 * caller's bug rather than a refusal; it refuses nothing else.
 *
 * Test controls: `seedContact`, `contactsOf`.
 */
export class FakeContactService implements ContactService {
  readonly #now: () => Date;
  #nextId = 1;
  /** Every contact ID in use, in any organization: IDs are unique, as `contacts.id` is. */
  readonly #ids = new Set<ContactId>();
  readonly #byOrg = new Map<OrgId, Map<ContactId, ContactRecord>>();

  constructor(options: FakeContactServiceOptions = {}) {
    this.#now = options.now ?? (() => new Date(FAKE_CONTACTS_EPOCH_MS));
  }

  async get(tx: OrgTransaction, id: ContactId): Promise<ContactRecord | null> {
    const contact = this.#byOrg.get(tx.orgId)?.get(id);
    return contact === undefined ? null : structuredClone(contact);
  }

  async findByNumber(tx: OrgTransaction, phone: E164): Promise<ContactRecord | null> {
    const contact = withNumber(this.#byOrg.get(tx.orgId), phone);
    return contact === undefined ? null : structuredClone(contact);
  }

  async findOrCreate(tx: OrgTransaction, input: { phone: E164; name?: string | null }): Promise<ContactRecord> {
    if (!E164Schema.safeParse(input.phone).success) throw new TypeError(`not an E.164 number: ${input.phone}`);
    const name = givenName(input.name);
    const contacts = this.#contacts(tx.orgId);
    const existing = withNumber(contacts, input.phone);
    if (existing !== undefined) {
      if (existing.name === null && name !== null) existing.name = name;
      return structuredClone(existing);
    }
    const contact: ContactRecord = {
      id: this.#newId(),
      phone: input.phone,
      name,
      email: null,
      timeZone: null,
      locale: null,
      blockedAt: null,
      createdAt: new Date(this.#now().getTime()),
    };
    contacts.set(contact.id, contact);
    return structuredClone(contact);
  }

  /**
   * Test control: stores a contact with fields the interface can't set (FakeContactSeed) and answers
   * it. Throws a TypeError for a number that isn't E.164, a blank name, or a time zone or locale the
   * contracts' schemas refuse; and an Error for a number the organization already has, or an ID any
   * organization uses.
   */
  seedContact(orgId: OrgId, seed: FakeContactSeed): ContactRecord {
    if (!E164Schema.safeParse(seed.phone).success) throw new TypeError(`not an E.164 number: ${seed.phone}`);
    const name = seed.name ?? null;
    if (name !== null && givenName(name) === null) throw new TypeError('a blank name is no name: seed null instead');
    const timeZone = seed.timeZone ?? null;
    if (timeZone !== null && !TimeZoneSchema.safeParse(timeZone).success) {
      throw new TypeError(`not a time zone: ${timeZone}`);
    }
    const locale = seed.locale ?? null;
    if (locale !== null && !LanguageTagSchema.safeParse(locale).success) {
      throw new TypeError(`not a language tag: ${locale}`);
    }
    const contacts = this.#contacts(orgId);
    if (withNumber(contacts, seed.phone) !== undefined)
      throw new Error(`a contact of ${orgId} already has ${seed.phone}`);
    if (seed.id !== undefined && this.#ids.has(seed.id)) throw new Error(`contact ${seed.id} already exists`);
    if (seed.id !== undefined) this.#ids.add(seed.id);
    const contact: ContactRecord = {
      id: seed.id ?? this.#newId(),
      phone: seed.phone,
      name,
      email: seed.email ?? null,
      timeZone,
      locale,
      blockedAt: seed.blockedAt === undefined || seed.blockedAt === null ? null : new Date(seed.blockedAt.getTime()),
      createdAt: new Date((seed.createdAt ?? this.#now()).getTime()),
    };
    contacts.set(contact.id, contact);
    return structuredClone(contact);
  }

  /** Test control: the organization's contacts, oldest first, including those findOrCreate made. Copies. */
  contactsOf(orgId: OrgId): ContactRecord[] {
    return [...(this.#byOrg.get(orgId)?.values() ?? [])].map((contact) => structuredClone(contact));
  }

  /** The next `con_N` no organization uses; it is taken at once. */
  #newId(): ContactId {
    let id = `con_${this.#nextId}`;
    while (this.#ids.has(id)) {
      this.#nextId += 1;
      id = `con_${this.#nextId}`;
    }
    this.#nextId += 1;
    this.#ids.add(id);
    return id;
  }

  #contacts(orgId: OrgId): Map<ContactId, ContactRecord> {
    let contacts = this.#byOrg.get(orgId);
    if (contacts === undefined) {
      contacts = new Map();
      this.#byOrg.set(orgId, contacts);
    }
    return contacts;
  }
}

/** The organization's contact with the number, if any (one per organization and number; 8). */
function withNumber(contacts: Map<ContactId, ContactRecord> | undefined, phone: E164): ContactRecord | undefined {
  if (contacts === undefined) return undefined;
  for (const contact of contacts.values()) if (contact.phone === phone) return contact;
  return undefined;
}

/** The name given, or null when there is none: absent, null, or blank. */
function givenName(name: string | null | undefined): string | null {
  return name === undefined || name === null || name.trim().length === 0 ? null : name;
}

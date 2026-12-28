// Test helpers: PostgresConsentService over the test database, with a clock the test moves and the
// contracts' fakes for every other domain (AGENTS.md rule 3): FakeCallerVerification over a
// FakeAppointmentBook for what a call verified, and FakeEventSink for `consent.changed`. One stand-in
// is not a fake of the contracts, because the database needs real rows: `DbContacts` reads F2's
// `contacts` table, as W1-API's ContactService does, so a test can delete a contact and see the
// do-not-call list survive it (L-2).

import type {
  CallId,
  ContactId,
  ContactRecord,
  ContactService,
  E164,
  OrgId,
  OrgTransaction,
} from '@devresponse/voice-contracts';
import { Secret } from '@devresponse/voice-contracts';
import { FakeAppointmentBook, FakeCallerVerification, FakeEventSink } from '@devresponse/voice-contracts/fakes';
import type { ConsentServiceDriver } from '@devresponse/voice-contracts/suites';
import { newId } from '@devresponse/voice-core';
import { orgDb, platformDb, type VoiceDatabase, withOrg, withPlatform } from '@devresponse/voice-db';
import type { TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { Selectable } from 'kysely';
import type { ConsentDeps } from '../src/deps.ts';
import { type DoNotCallKey, digestsOf } from '../src/keys.ts';
import { PostgresConsentService } from '../src/service.ts';
import type { ConsentTables } from '../src/tables.ts';

type Db = ConsentTables & VoiceDatabase;

/** A clock a test sets and moves by hand. */
export class ManualClock {
  #ms = Date.parse('2026-12-07T14:00:00Z');
  readonly now = (): Date => new Date(this.#ms);

  set(at: Date | string): void {
    this.#ms = new Date(at).getTime();
  }

  advance(ms: number): void {
    this.#ms += ms;
  }
}

/**
 * A made-up key for tests, built at run time from short parts so no secret-looking text is committed
 * (AGENTS.md "Secrets and data"): 43 copies of one character.
 */
export function testKey(kid: string, fill: string): DoNotCallKey {
  return { kid, secret: new Secret(fill.repeat(43)) };
}

/** `DO_NOT_CALL_HMAC_KEYS` as text, for the parser's and the env's tests. */
export function keysText(keys: ReadonlyArray<{ kid: string; fill: string }>): string {
  return keys.map((key) => `${key.kid}:${key.fill.repeat(43)}`).join(',');
}

/** ContactService over F2's `contacts` table (W1-API's reads, as this package needs them). */
export class DbContacts implements Pick<ContactService, 'get' | 'findByNumber'> {
  async get(tx: OrgTransaction, id: ContactId): Promise<ContactRecord | null> {
    const row = await orgDb(tx)
      .selectFrom('contacts')
      .selectAll()
      .where('org_id', '=', tx.orgId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row === undefined ? null : contactOf(row);
  }

  async findByNumber(tx: OrgTransaction, phone: E164): Promise<ContactRecord | null> {
    const row = await orgDb(tx)
      .selectFrom('contacts')
      .selectAll()
      .where('org_id', '=', tx.orgId)
      .where('e164', '=', phone)
      .executeTakeFirst();
    return row === undefined ? null : contactOf(row);
  }
}

function contactOf(row: Selectable<VoiceDatabase['contacts']>): ContactRecord | null {
  if (row.e164 === null) return null;
  return {
    id: row.id,
    phone: row.e164,
    name: row.name,
    email: row.email,
    timeZone: row.timezone,
    locale: row.locale,
    blockedAt: row.blocked_at === null ? null : new Date(row.blocked_at),
    createdAt: new Date(row.created_at),
  };
}

export interface Harness {
  clock: ManualClock;
  events: FakeEventSink;
  book: FakeAppointmentBook;
  verification: FakeCallerVerification;
  /** The keys in force, newest first: `rotate` puts a new one first. */
  keys: DoNotCallKey[];
  rotate(): DoNotCallKey;
  contacts: DbContacts;
  consent: PostgresConsentService;
}

/** The service over the test database, its clock, keys and fakes. */
export function harness(): Harness {
  const clock = new ManualClock();
  const events = new FakeEventSink({ now: clock.now });
  const book = new FakeAppointmentBook({ now: clock.now });
  const verification = new FakeCallerVerification({ book, attemptsPerCall: 3 });
  const keys: DoNotCallKey[] = [testKey('k1', 'a')];
  const fills = 'bcdefghij';
  const contacts = new DbContacts();
  const deps: ConsentDeps = {
    now: clock.now,
    verification: () => verification,
    contacts: () => contacts,
    events: () => events,
  };
  const consent = new PostgresConsentService({ deps, keys: () => keys });
  return {
    clock,
    events,
    book,
    verification,
    keys,
    rotate() {
      const fill = fills[keys.length - 1];
      if (fill === undefined) throw new Error('the harness rotates at most nine times');
      const key = testKey(`k${keys.length + 1}`, fill);
      keys.unshift(key);
      return key;
    },
    contacts,
    consent,
  };
}

/** The organization's `orgs` row, as the operator enables Voice for it, unless it exists. */
export async function ensureOrg(database: TestDatabaseHandle, orgId: OrgId): Promise<void> {
  await withPlatform(database.db, (tx) =>
    platformDb(tx)
      .insertInto('orgs')
      .values({ id: orgId, name: `Test ${orgId}`, timezone: 'America/Toronto', locale: 'en-CA' })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute(),
  );
}

/** Empties this package's tables and the contacts between tests, as the platform. */
export async function clearConsent(database: TestDatabaseHandle): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    const db = platformDb<Db>(tx);
    await db.deleteFrom('consents').execute();
    await db.deleteFrom('do_not_call').execute();
    await db.deleteFrom('dncl_scrubs').execute();
    await db.deleteFrom('contacts').execute();
  });
}

/** A contact with the number, as W1-API writes one. */
export async function seedContact(
  database: TestDatabaseHandle,
  orgId: OrgId,
  seed: { phone: E164; name: string },
): Promise<ContactId> {
  await ensureOrg(database, orgId);
  const id = newId('contact');
  await withOrg(database.db, orgId, (tx) =>
    orgDb(tx).insertInto('contacts').values({ id, org_id: orgId, e164: seed.phone, name: seed.name }).execute(),
  );
  return id;
}

/** A National DNCL scrub stored as W5-CAMP will store one: under the newest key. */
export async function seedScrub(
  database: TestDatabaseHandle,
  h: Harness,
  orgId: OrgId,
  phone: E164,
  scrub: { checkedAt: Date; listed: boolean },
): Promise<void> {
  await ensureOrg(database, orgId);
  const [current] = digestsOf(h.keys, phone);
  if (current === undefined) throw new Error('the harness always has a key');
  await withOrg(database.db, orgId, (tx) =>
    orgDb<Db>(tx)
      .insertInto('dncl_scrubs')
      .values({
        org_id: orgId,
        e164_hmac: current.hmac,
        key_id: current.kid,
        checked_at: scrub.checkedAt,
        result: scrub.listed,
      })
      .execute(),
  );
}

/** The suite's driver over the test database: each call its own transaction as the organization. */
export function consentDriver(database: TestDatabaseHandle, h: Harness): ConsentServiceDriver {
  /** One contact per organization in the verification fake's book, whom confirm_subject marks. */
  const subjects = new Map<OrgId, ContactId>();
  return {
    inTransaction: async (orgId, work) => {
      await ensureOrg(database, orgId);
      return database.driver.inTransaction(orgId, work);
    },
    setNow: (at) => h.clock.set(at),
    confirmSubject: (orgId: OrgId, callId: CallId) => {
      let contact = subjects.get(orgId);
      if (contact === undefined) {
        contact = h.book.addContact(orgId, { phone: '+15145550199', name: 'Callee' });
        subjects.set(orgId, contact);
      }
      h.verification.markVerified(orgId, callId, contact, 'confirm_subject');
    },
    seedDnclScrub: (orgId, phone, scrub) => seedScrub(database, h, orgId, phone, scrub),
    seedContact: (orgId, seed) => seedContact(database, orgId, seed),
    deleteContact: async (orgId, phone) => {
      await withOrg(database.db, orgId, (tx) =>
        orgDb(tx).deleteFrom('contacts').where('org_id', '=', orgId).where('e164', '=', phone).execute(),
      );
    },
    doNotCallRows: (orgId) =>
      withPlatform(database.db, (tx) =>
        platformDb<Db>(tx).selectFrom('do_not_call').selectAll().where('org_id', '=', orgId).execute(),
      ),
    rotateDoNotCallKey: () => h.rotate(),
  };
}

// Test helpers: PostgresConsentService over the test database, with a clock the test moves and the
// contracts' fakes for every other domain (AGENTS.md rule 3): FakeCallerVerification over a
// FakeAppointmentBook for what a call verified, and FakeEventSink for `consent.changed`. One stand-in
// is not a fake of the contracts, because the database needs real rows: `DbContacts` reads core's
// `core.contacts` and their phone identities, as W1-API's ContactService does, so a test can delete a
// contact and see the do-not-call list survive it (L-2).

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
import { FakeAppointmentBook, FakeCallerVerification, type FakeEventSink } from '@devresponse/voice-contracts/fakes';
import type { ConsentServiceDriver } from '@devresponse/voice-contracts/suites';
import { newId } from '@devresponse/voice-core';
import { type AllTables, inModule, withOrg, withPlatform } from '@devresponse/voice-db';
import { ModuleEventSink, type TestDatabaseHandle } from '@devresponse/voice-db/testing';
import type { Transaction } from 'kysely';
import type { ConsentDeps } from '../src/deps.ts';
import { type DoNotCallKey, digestsOf } from '../src/keys.ts';
import { PostgresConsentService } from '../src/service.ts';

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

/** ContactService over `core.contacts` and their phone identities (W1-API's reads, as this package needs them). */
export class DbContacts implements Pick<ContactService, 'get' | 'findByNumber'> {
  async get(tx: OrgTransaction, id: ContactId): Promise<ContactRecord | null> {
    return inModule(tx, 'core', (trx) => contactWhere(trx, tx.orgId, { id }));
  }

  async findByNumber(tx: OrgTransaction, phone: E164): Promise<ContactRecord | null> {
    return inModule(tx, 'core', (trx) => contactWhere(trx, tx.orgId, { phone }));
  }
}

async function contactWhere(
  trx: Transaction<AllTables>,
  orgId: OrgId,
  where: { id?: string; phone?: string },
): Promise<ContactRecord | null> {
  let query = trx
    .selectFrom('core.contacts as c')
    .innerJoin('core.contact_identities as i', (join) =>
      join.onRef('i.org_id', '=', 'c.org_id').onRef('i.contact_id', '=', 'c.id').on('i.kind', '=', 'phone'),
    )
    .select([
      'c.id',
      'i.value_norm as phone',
      'c.display_name',
      'c.timezone',
      'c.locale',
      'c.blocked_at',
      'c.created_at',
    ])
    .where('c.org_id', '=', orgId);
  if (where.id !== undefined) query = query.where('c.id', '=', where.id);
  if (where.phone !== undefined) query = query.where('i.value_norm', '=', where.phone);
  const row = await query.orderBy('i.is_primary', 'desc').limit(1).executeTakeFirst();
  if (row === undefined) return null;
  return {
    id: row.id,
    phone: row.phone,
    name: row.display_name,
    email: null,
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
  const events = new ModuleEventSink({ now: clock.now });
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

/** The organization's `core.orgs` row, as the operator enables Voice for it, unless it exists. */
export async function ensureOrg(database: TestDatabaseHandle, orgId: OrgId): Promise<void> {
  await withPlatform(database.db, (tx) =>
    inModule(tx, 'core', (trx) =>
      trx
        .insertInto('core.orgs')
        .values({ id: orgId, name: `Test ${orgId}`, timezone: 'America/Toronto', locale: 'en-CA' })
        .onConflict((oc) => oc.column('id').doNothing())
        .execute(),
    ),
  );
}

/** Empties this package's tables and the contacts between tests, as the platform. */
export async function clearConsent(database: TestDatabaseHandle): Promise<void> {
  await withPlatform(database.db, async (tx) => {
    await inModule(tx, 'core', async (trx) => {
      await trx.deleteFrom('core.consents').execute();
      await trx.deleteFrom('core.contact_identities').execute();
      await trx.deleteFrom('core.contacts').execute();
    });
    await inModule(tx, 'calls', async (trx) => {
      await trx.deleteFrom('calls.do_not_call').execute();
      await trx.deleteFrom('calls.dncl_scrubs').execute();
    });
  });
}

/** A contact with the number as its phone identity, as W1-API writes one. */
export async function seedContact(
  database: TestDatabaseHandle,
  orgId: OrgId,
  seed: { phone: E164; name: string },
): Promise<ContactId> {
  await ensureOrg(database, orgId);
  const id = newId('contact');
  await withOrg(database.db, orgId, (tx) =>
    inModule(tx, 'core', async (trx) => {
      await trx.insertInto('core.contacts').values({ id, org_id: orgId, display_name: seed.name }).execute();
      await trx
        .insertInto('core.contact_identities')
        .values({
          id: newId('contact'),
          org_id: orgId,
          contact_id: id,
          kind: 'phone',
          value: seed.phone,
          value_norm: seed.phone,
          is_primary: true,
          source_module: 'core',
        })
        .execute();
    }),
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
    inModule(tx, 'calls', (trx) =>
      trx
        .insertInto('calls.dncl_scrubs')
        .values({
          org_id: orgId,
          e164_hmac: current.hmac,
          key_id: current.kid,
          checked_at: scrub.checkedAt,
          result: scrub.listed,
        })
        .execute(),
    ),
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
        inModule(tx, 'core', (trx) =>
          trx
            .deleteFrom('core.contacts')
            .where('org_id', '=', orgId)
            .where('id', 'in', (eb) =>
              eb
                .selectFrom('core.contact_identities')
                .select('contact_id')
                .where('kind', '=', 'phone')
                .where('value_norm', '=', phone),
            )
            .execute(),
        ),
      );
    },
    doNotCallRows: (orgId) =>
      withPlatform(database.db, (tx) =>
        inModule(tx, 'calls', (trx) =>
          trx.selectFrom('calls.do_not_call').selectAll().where('org_id', '=', orgId).execute(),
        ),
      ),
    rotateDoNotCallKey: () => h.rotate(),
  };
}

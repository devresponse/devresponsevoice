// Contacts (design 8 `contacts`; 10.4 "Contacts"; contracts `ContactService`, Q24): the people an
// organization talks to. A contact is `core.contacts`; how it is reached is `core.contact_identities`
// (db/README.md, "core"): the API's `phone` is the contact's primary phone identity and `email` its
// primary email identity, each unique per organization (`(org_id, kind, value_norm)`). Other domains
// reach contacts through `ContactService` (get, findByNumber, findOrCreate); `/v1/contacts` reads and
// changes them through the same class's API methods. Everything runs in the organization's transaction
// as the core module, so forced row-level security keeps one organization's contacts from another (12).
//
// Events (port brief rule 6): every change to who a contact is publishes one, in the same transaction,
// to core's outbox, so calls and chat set or clear their own `contact_id` (the old database triggers
// that linked calls and chats could not cross modules):
// - `core.contact.created.v1` when a contact is made;
// - `core.contact.updated.v1` when its identities change (phone or email added, changed, removed);
// - `core.contact.merged.v1` when it is merged into another (`merge`; the winner gets an `updated`);
// - `core.contact.deleted.v1` when it is deleted.
// Each carries `{ contact_id, identities: [{ kind, value_norm }], merged_into_id? }` and the contact's
// `version`, so a consumer drops an event older than what it has applied.

import type {
  ContactId,
  ContactRecord,
  ContactService,
  E164,
  LanguageTag,
  OrgTransaction,
  TimeZone,
} from '@devresponse/voice-contracts';
import { DomainError } from '@devresponse/voice-contracts';
import { newId, newPrefixedId } from '@devresponse/voice-core';
import { type CoreContactsTable, emit } from '@devresponse/voice-db';
import type { Selectable } from 'kysely';
import { type CoreDb, core } from './db.ts';
import { isForeignKeyViolation, isUniqueViolation } from './pg-errors.ts';

/** The event types contacts publish (port brief rule 6). */
export const CONTACT_EVENTS = {
  created: 'core.contact.created.v1',
  updated: 'core.contact.updated.v1',
  merged: 'core.contact.merged.v1',
  deleted: 'core.contact.deleted.v1',
} as const;

export type ContactEventType = (typeof CONTACT_EVENTS)[keyof typeof CONTACT_EVENTS];

/** An identity as the events carry it. */
export interface ContactIdentityRef {
  kind: string;
  value_norm: string;
}

/** The payload of every `core.contact.*.v1` event. */
export interface ContactEventPayload {
  contact_id: string;
  identities: ContactIdentityRef[];
  merged_into_id?: string;
}

/** A contact row with its primary phone and email, as the API shows them. */
type ContactRow = Selectable<CoreContactsTable> & { phone: string | null; email: string | null };

/** The fields `/v1/contacts` sets (ContactCreateSchema). */
export interface ContactFields {
  phone: E164;
  name?: string | null;
  email?: string | null;
  timezone?: TimeZone | null;
  locale?: LanguageTag | null;
}

/** A contact as the API shows it: the record and when it last changed. */
export interface StoredContact extends ContactRecord {
  updatedAt: Date;
}

export interface ContactPage {
  items: StoredContact[];
  /** The last item's ID when more may follow. */
  nextAfter: ContactId | null;
}

/** A name that is empty or only spaces counts as none (domains/contacts.ts). */
function cleanName(name: string | null | undefined): string | null {
  if (name === undefined || name === null) return null;
  return name.trim() === '' ? null : name;
}

/** What makes two email addresses the same (core.contact_identities `contact_identities_email`). */
export function normalEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function contactRecord(row: ContactRow): ContactRecord {
  return {
    id: row.id,
    // Every contact Voice makes has a phone identity (`/v1/contacts` and findOrCreate require one).
    phone: row.phone as E164,
    name: row.display_name,
    email: row.email,
    timeZone: row.timezone,
    locale: row.locale,
    blockedAt: row.blocked_at,
    createdAt: row.created_at,
  };
}

export function storedContact(row: ContactRow): StoredContact {
  return { ...contactRecord(row), updatedAt: row.updated_at };
}

/** Contacts with their primary phone and email, in one query. */
function contacts(db: CoreDb) {
  return db
    .selectFrom('core.contacts as c')
    .selectAll('c')
    .select((eb) => {
      const primary = (kind: 'phone' | 'email') =>
        eb
          .selectFrom('core.contact_identities as i')
          .select('i.value')
          .whereRef('i.org_id', '=', 'c.org_id')
          .whereRef('i.contact_id', '=', 'c.id')
          .where('i.kind', '=', kind)
          .where('i.is_primary', '=', true)
          .limit(1);
      return [primary('phone').as('phone'), primary('email').as('email')];
    });
}

async function readContact(db: CoreDb, id: string, lock = false): Promise<ContactRow | undefined> {
  const query = contacts(db).where('c.id', '=', id);
  return (await (lock ? query.forUpdate('c') : query).executeTakeFirst()) as ContactRow | undefined;
}

/** The contact a merged one now is: its `merged_into_id`, followed to the end (core keeps chains one step long). */
async function survivorOf(db: CoreDb, id: string): Promise<string | null> {
  let current = id;
  for (let step = 0; step < 16; step += 1) {
    const row = await db
      .selectFrom('core.contacts')
      .select('merged_into_id')
      .where('id', '=', current)
      .executeTakeFirst();
    if (row === undefined) return null;
    if (row.merged_into_id === null) return current;
    current = row.merged_into_id;
  }
  return null;
}

/** A live contact, locked for a change when asked; `not_found` (naming the survivor) for a merged one. */
async function liveContact(db: CoreDb, id: string, lock = false): Promise<ContactRow> {
  const row = await readContact(db, id, lock);
  if (row === undefined) throw contactNotFound();
  if (row.merged_into_id !== null) throw mergedAway(row.merged_into_id);
  return row;
}

async function identitiesOf(db: CoreDb, contactId: string): Promise<ContactIdentityRef[]> {
  return db
    .selectFrom('core.contact_identities')
    .select(['kind', 'value_norm'])
    .where('contact_id', '=', contactId)
    .orderBy('kind')
    .orderBy('value_norm')
    .execute();
}

/**
 * Publishes a `core.contact.*.v1` event for the contact in `tx`, as the core module, with its
 * identities read now (or given, for a deleted or merged contact) and the contact's version.
 */
async function publish(
  tx: OrgTransaction,
  db: CoreDb,
  type: ContactEventType,
  contact: { id: string; version: string | number },
  extra: { identities?: ContactIdentityRef[]; mergedIntoId?: string } = {},
): Promise<void> {
  const payload: ContactEventPayload = {
    contact_id: contact.id,
    identities: extra.identities ?? (await identitiesOf(db, contact.id)),
    ...(extra.mergedIntoId === undefined ? {} : { merged_into_id: extra.mergedIntoId }),
  };
  await emit(tx, {
    type,
    aggregateType: 'contact',
    aggregateId: contact.id,
    aggregateVersion: contact.version,
    payload: { ...payload },
  });
}

export interface PgContactServiceOptions {
  /** The clock that stamps new contacts (`Services.now`). Default: the system's. */
  now?: () => Date;
}

/** W1-API's `ContactService`, over core's contacts and identities. Holds no state, so one per process is enough. */
export class PgContactService implements ContactService {
  readonly #now: () => Date;

  constructor(options: PgContactServiceOptions = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  /** The contact, or the one it was merged into (a caller may hold a merged contact's ID); null when gone. */
  async get(tx: OrgTransaction, id: ContactId): Promise<ContactRecord | null> {
    const row = await core(tx, async (db) => {
      const live = await survivorOf(db, id);
      return live === null ? undefined : readContact(db, live);
    });
    return row === undefined ? null : contactRecord(row);
  }

  async findByNumber(tx: OrgTransaction, phone: E164): Promise<ContactRecord | null> {
    const row = await core(tx, (db) => byNumber(db, phone));
    return row === undefined ? null : contactRecord(row);
  }

  async findOrCreate(tx: OrgTransaction, input: { phone: E164; name?: string | null }): Promise<ContactRecord> {
    const name = cleanName(input.name);
    const now = this.#now();
    return core(tx, async (db) => {
      if ((await byNumber(db, input.phone)) === undefined) {
        // The contact first, then its number with ON CONFLICT on the identity's unique key: a second
        // transaction making the same number waits for the first, then finds its identity, drops the
        // contact it had just made (never seen by anyone) and answers the first one's.
        const id = newId('contact', now.getTime());
        const contact = await db
          .insertInto('core.contacts')
          .values({ id, org_id: tx.orgId, display_name: name, created_at: now, updated_at: now })
          .returning(['id', 'version'])
          .executeTakeFirstOrThrow();
        const identity = await db
          .insertInto('core.contact_identities')
          .values(phoneIdentity(tx.orgId, id, input.phone, now))
          .onConflict((oc) => oc.columns(['org_id', 'kind', 'value_norm']).doNothing())
          .returning('id')
          .executeTakeFirst();
        if (identity !== undefined) {
          await publish(tx, db, CONTACT_EVENTS.created, contact);
          return contactRecord((await readContact(db, id)) as ContactRow);
        }
        await db.deleteFrom('core.contacts').where('id', '=', id).execute();
      }
      const found = await byNumber(db, input.phone);
      if (found === undefined) throw new Error('findOrCreate: the contact that blocked the insert is gone');
      if (name !== null && found.display_name === null) {
        // A name fills an empty name only: one on file is never overwritten.
        const filled = await db
          .updateTable('core.contacts')
          .set({ display_name: name })
          .where('id', '=', found.id)
          .where('display_name', 'is', null)
          .returning('id')
          .executeTakeFirst();
        if (filled !== undefined) return contactRecord((await readContact(db, found.id)) as ContactRow);
      }
      return contactRecord(found);
    });
  }

  // The API's own methods (`/v1/contacts`) ---------------------------------------------------------

  /** A page, newest first, after the contact `after` when given. Merged contacts are left out. */
  async list(
    tx: OrgTransaction,
    options: { limit: number; after?: ContactId; blocked?: boolean },
  ): Promise<ContactPage> {
    const rows = await core(tx, (db) => {
      let query = contacts(db)
        .where('c.merged_into_id', 'is', null)
        .orderBy('c.id', 'desc')
        .limit(options.limit + 1);
      if (options.after !== undefined) query = query.where('c.id', '<', options.after);
      if (options.blocked !== undefined) {
        query = query.where('c.blocked_at', options.blocked ? 'is not' : 'is', null);
      }
      return query.execute() as Promise<ContactRow[]>;
    });
    const items = rows.slice(0, options.limit).map(storedContact);
    return { items, nextAfter: rows.length > options.limit ? (items.at(-1)?.id ?? null) : null };
  }

  /** A new contact; `conflict` when the organization already has the number or the email address. */
  async create(tx: OrgTransaction, fields: ContactFields): Promise<StoredContact> {
    const now = this.#now();
    return core(tx, async (db) => {
      const id = newId('contact', now.getTime());
      const contact = await db
        .insertInto('core.contacts')
        .values({
          id,
          org_id: tx.orgId,
          display_name: cleanName(fields.name),
          timezone: fields.timezone ?? null,
          locale: fields.locale ?? null,
          created_at: now,
          updated_at: now,
        })
        .returning(['id', 'version'])
        .executeTakeFirstOrThrow();
      await insertIdentity(db, phoneIdentity(tx.orgId, id, fields.phone, now), numberTaken);
      if (fields.email !== undefined && fields.email !== null) {
        await insertIdentity(db, emailIdentity(tx.orgId, id, fields.email, now), emailTaken);
      }
      await publish(tx, db, CONTACT_EVENTS.created, contact);
      return storedContact((await readContact(db, id)) as ContactRow);
    });
  }

  /** Changes the fields given; `not_found`, or `conflict` when the number or address belongs to another contact. */
  async update(tx: OrgTransaction, id: ContactId, fields: Partial<ContactFields>): Promise<StoredContact> {
    const changes: Partial<Record<'display_name' | 'timezone' | 'locale', string | null>> = {};
    if (fields.name !== undefined) changes.display_name = cleanName(fields.name);
    if (fields.timezone !== undefined) changes.timezone = fields.timezone;
    if (fields.locale !== undefined) changes.locale = fields.locale;
    if (Object.keys(changes).length === 0 && fields.phone === undefined && fields.email === undefined) {
      return this.#require(tx, id);
    }
    const now = this.#now();
    return core(tx, async (db) => {
      // Locked, and live: a merged contact's identities went to its survivor, and a change here must
      // not give it new ones (review item 27).
      const current = await liveContact(db, id, true);
      let identitiesChanged = false;
      if (fields.phone !== undefined && fields.phone !== current.phone) {
        await setPrimary(db, phoneIdentity(tx.orgId, id, fields.phone, now), numberTaken);
        identitiesChanged = true;
      }
      if (fields.email !== undefined && fields.email !== current.email) {
        if (fields.email === null) {
          await db
            .deleteFrom('core.contact_identities')
            .where('contact_id', '=', id)
            .where('kind', '=', 'email')
            .where('is_primary', '=', true)
            .execute();
        } else {
          await setPrimary(db, emailIdentity(tx.orgId, id, fields.email, now), emailTaken);
        }
        identitiesChanged = true;
      }
      const contact = await db
        .updateTable('core.contacts')
        .set({ ...changes, updated_at: now })
        .where('id', '=', id)
        .returning(['id', 'version'])
        .executeTakeFirst();
      if (contact === undefined) throw contactNotFound();
      if (identitiesChanged) await publish(tx, db, CONTACT_EVENTS.updated, contact);
      return storedContact((await readContact(db, id)) as ContactRow);
    });
  }

  /** Blocks or unblocks the contact. Blocking a blocked contact keeps its first time. */
  async setBlocked(tx: OrgTransaction, id: ContactId, blocked: boolean): Promise<StoredContact> {
    const now = this.#now();
    const changed = await core(tx, async (db) => {
      await liveContact(db, id, true);
      const row = await db
        .updateTable('core.contacts')
        .set(blocked ? { blocked_at: now, updated_at: now } : { blocked_at: null, updated_at: now })
        .where('id', '=', id)
        .where('blocked_at', blocked ? 'is' : 'is not', null)
        .returning('id')
        .executeTakeFirst();
      return row === undefined ? undefined : readContact(db, id);
    });
    return changed === undefined ? this.#require(tx, id) : storedContact(changed);
  }

  /**
   * Deletes the contact with its identities. Other modules' rows that point at it decide what happens
   * to them (their foreign keys into core.contacts); one that keeps the contact refuses with `conflict`.
   */
  async delete(tx: OrgTransaction, id: ContactId): Promise<void> {
    await core(tx, async (db) => {
      await liveContact(db, id, true);
      const identities = await identitiesOf(db, id);
      // The contacts merged into it are the same person, kept only to point here: they go first
      // (each with its own event), or their merged_into_id would keep this one.
      const losers = await db
        .selectFrom('core.contacts')
        .select('id')
        .where('merged_into_id', '=', id)
        .orderBy('id')
        .forUpdate()
        .execute();
      const deleted: Array<{ id: string; version: string; identities: ContactIdentityRef[] }> = [];
      try {
        for (const contactId of [...losers.map((row) => row.id), id]) {
          const gone = await db
            .deleteFrom('core.contacts')
            .where('id', '=', contactId)
            .returning(['id', 'version'])
            .executeTakeFirst();
          if (gone !== undefined) deleted.push({ ...gone, identities: contactId === id ? identities : [] });
        }
      } catch (error) {
        if (isForeignKeyViolation(error)) {
          throw new DomainError(
            'conflict',
            'The contact is still in use (a task, consent or booking keeps it), so it cannot be deleted.',
          );
        }
        throw error;
      }
      if (!deleted.some((row) => row.id === id)) throw contactNotFound();
      // A delete is no update, so the row's version never moves past its last change: the event takes
      // the next one, so a consumer that applied that change still applies the delete.
      for (const row of deleted) {
        const gone = { id: row.id, version: Number(row.version) + 1 };
        await publish(tx, db, CONTACT_EVENTS.deleted, gone, { identities: row.identities });
      }
    });
  }

  /**
   * Merges `loserId` into `winnerId` (db/README.md, "core": two contacts found to be the same person):
   * the loser's identities move to the winner (primary only where the winner has none of that kind),
   * the loser keeps `merged_into_id`, and the merge is published (`merged` for the loser, with the
   * identities it gave; `updated` for the winner). No route merges yet (QUESTIONS.md Q36).
   */
  async merge(tx: OrgTransaction, loserId: ContactId, winnerId: ContactId): Promise<StoredContact> {
    if (loserId === winnerId) throw new DomainError('invalid_input', 'A contact cannot be merged into itself.');
    const now = this.#now();
    return core(tx, async (db) => {
      // Both rows locked in ID order, so two merges (or a merge and a change) touching the same
      // contacts never deadlock and see each other's result.
      const locked = await db
        .selectFrom('core.contacts')
        .select(['id', 'merged_into_id'])
        .where('id', 'in', [loserId, winnerId])
        .orderBy('id')
        .forUpdate()
        .execute();
      const winner = locked.find((row) => row.id === winnerId);
      const loser = locked.find((row) => row.id === loserId);
      if (winner === undefined || loser === undefined) throw contactNotFound();
      if (loser.merged_into_id !== null || winner.merged_into_id !== null) {
        throw new DomainError('conflict', 'A merged contact cannot be merged again.');
      }
      const moved = await identitiesOf(db, loserId);
      const taken = await db
        .selectFrom('core.contact_identities')
        .select('kind')
        .where('contact_id', '=', winnerId)
        .where('is_primary', '=', true)
        .execute();
      // The winner keeps its primaries: a moved identity of a kind it already has a primary of is not one.
      if (taken.length > 0) {
        await db
          .updateTable('core.contact_identities')
          .set({ is_primary: false, updated_at: now })
          .where('contact_id', '=', loserId)
          .where(
            'kind',
            'in',
            taken.map((row) => row.kind),
          )
          .execute();
      }
      await db
        .updateTable('core.contact_identities')
        .set({ contact_id: winnerId, updated_at: now })
        .where('contact_id', '=', loserId)
        .execute();
      const lost = await db
        .updateTable('core.contacts')
        .set({ merged_into_id: winnerId, updated_at: now })
        .where('id', '=', loserId)
        .where('merged_into_id', 'is', null)
        .returning(['id', 'version'])
        .executeTakeFirstOrThrow();
      // Contacts merged into the loser earlier now point at the winner, so a chain is never longer
      // than one step. Their events said where they went then; consumers follow merged_into_id.
      await db
        .updateTable('core.contacts')
        .set({ merged_into_id: winnerId, updated_at: now })
        .where('merged_into_id', '=', loserId)
        .execute();
      const won = await db
        .updateTable('core.contacts')
        .set({ updated_at: now })
        .where('id', '=', winnerId)
        .returning(['id', 'version'])
        .executeTakeFirstOrThrow();
      await publish(tx, db, CONTACT_EVENTS.merged, lost, { identities: moved, mergedIntoId: winnerId });
      await publish(tx, db, CONTACT_EVENTS.updated, won);
      return storedContact((await readContact(db, winnerId)) as ContactRow);
    });
  }

  /** The live contact, or `not_found`; `{ lock: true }` locks its row for the change that follows. */
  async require(tx: OrgTransaction, id: ContactId, options: { lock?: boolean } = {}): Promise<StoredContact> {
    return this.#require(tx, id, options.lock === true);
  }

  /**
   * The contact, or `not_found`; a merged one is `not_found` too, naming the contact it was merged
   * into, as merged contacts are gone from the list (QUESTIONS.md Q36). `lock` reads it FOR UPDATE,
   * for a change that compares it first (If-Match).
   */
  async #require(tx: OrgTransaction, id: ContactId, lock = false): Promise<StoredContact> {
    return storedContact(await core(tx, (db) => liveContact(db, id, lock)));
  }
}

/** The contact that has `phone` as one of its phone identities. */
async function byNumber(db: CoreDb, phone: string): Promise<ContactRow | undefined> {
  return (await contacts(db)
    .where('c.id', 'in', (eb) =>
      eb
        .selectFrom('core.contact_identities')
        .select('contact_id')
        .where('kind', '=', 'phone')
        .where('value_norm', '=', phone),
    )
    .executeTakeFirst()) as ContactRow | undefined;
}

interface IdentityValues {
  id: string;
  org_id: string;
  contact_id: string;
  kind: 'phone' | 'email';
  value: string;
  value_norm: string;
  is_primary: boolean;
  source_module: string;
  created_at: Date;
  updated_at: Date;
}

/** Identity IDs: `cid_…` (no entry in core's ID_PREFIXES yet). */
const IDENTITY_PREFIX = 'cid';

function phoneIdentity(orgId: string, contactId: string, phone: string, now: Date): IdentityValues {
  return {
    id: newPrefixedId(IDENTITY_PREFIX, now.getTime()),
    org_id: orgId,
    contact_id: contactId,
    kind: 'phone',
    value: phone,
    value_norm: phone,
    is_primary: true,
    source_module: 'core',
    created_at: now,
    updated_at: now,
  };
}

function emailIdentity(orgId: string, contactId: string, email: string, now: Date): IdentityValues {
  return {
    id: newPrefixedId(IDENTITY_PREFIX, now.getTime()),
    org_id: orgId,
    contact_id: contactId,
    kind: 'email',
    value: email,
    value_norm: normalEmail(email),
    is_primary: true,
    source_module: 'core',
    created_at: now,
    updated_at: now,
  };
}

/** Inserts an identity, turning the organization's unique key into the API's `conflict`. */
async function insertIdentity(db: CoreDb, values: IdentityValues, taken: () => DomainError): Promise<void> {
  try {
    await db.insertInto('core.contact_identities').values(values).execute();
  } catch (error) {
    if (isUniqueViolation(error)) throw taken();
    throw error;
  }
}

/**
 * Puts `values` in place of the contact's primary identity of its kind, or adds it when it has none.
 * When the contact already has the value as another identity of that kind (one a merge brought), that
 * one becomes the primary in place of the old.
 */
async function setPrimary(db: CoreDb, values: IdentityValues, taken: () => DomainError): Promise<void> {
  const own = await db
    .selectFrom('core.contact_identities')
    .select(['id', 'is_primary'])
    .where('contact_id', '=', values.contact_id)
    .where('kind', '=', values.kind)
    .where('value_norm', '=', values.value_norm)
    .executeTakeFirst();
  if (own !== undefined) {
    if (own.is_primary) return;
    await db
      .deleteFrom('core.contact_identities')
      .where('contact_id', '=', values.contact_id)
      .where('kind', '=', values.kind)
      .where('is_primary', '=', true)
      .execute();
    await db
      .updateTable('core.contact_identities')
      .set({ is_primary: true, value: values.value, updated_at: values.updated_at })
      .where('id', '=', own.id)
      .execute();
    return;
  }
  try {
    const changed = await db
      .updateTable('core.contact_identities')
      .set({ value: values.value, value_norm: values.value_norm, updated_at: values.updated_at })
      .where('contact_id', '=', values.contact_id)
      .where('kind', '=', values.kind)
      .where('is_primary', '=', true)
      .returning('id')
      .executeTakeFirst();
    if (changed === undefined) await db.insertInto('core.contact_identities').values(values).execute();
  } catch (error) {
    if (isUniqueViolation(error)) throw taken();
    throw error;
  }
}

/** The `contacts` service (AGENTS.md "Services"). */
export function createContactService(options: PgContactServiceOptions = {}): PgContactService {
  return new PgContactService(options);
}

function contactNotFound(): DomainError {
  return new DomainError('not_found', 'No contact with that ID in this organization.');
}

function mergedAway(into: string): DomainError {
  return new DomainError('not_found', `That contact was merged into ${into}; use that one.`);
}

function numberTaken(): DomainError {
  return new DomainError('conflict', 'The organization already has a contact with that number.');
}

function emailTaken(): DomainError {
  return new DomainError('conflict', 'The organization already has a contact with that email address.');
}

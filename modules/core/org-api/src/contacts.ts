// Contacts (design 8 `contacts`; 10.4 "Contacts"; contracts `ContactService`, Q24): the people an
// organization talks to, one per number. Other domains reach them through `ContactService` (get,
// findByNumber, findOrCreate); `/v1/contacts` reads and changes them through the same class's API
// methods. Everything runs in the organization's transaction, so forced row-level security keeps one
// organization's contacts from another (12).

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
import { newId } from '@devresponse/voice-core';
import type { ContactsTable } from '@devresponse/voice-db';
import { orgDb } from '@devresponse/voice-db';
import type { Selectable } from 'kysely';
import { isForeignKeyViolation, isUniqueViolation } from './pg-errors.ts';

type ContactRow = Selectable<ContactsTable>;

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

export function contactRecord(row: ContactRow): ContactRecord {
  return {
    id: row.id,
    // Every contact Voice makes has a number (`/v1/contacts` and findOrCreate require one); the
    // column allows null only for imports the design mentions (QUESTIONS.md Q4).
    phone: row.e164 as E164,
    name: row.name,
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

export interface PgContactServiceOptions {
  /** The clock that stamps new contacts (`Services.now`). Default: the system's. */
  now?: () => Date;
}

/** W1-API's `ContactService`, over F2's `contacts`. Holds no state, so one per process is enough. */
export class PgContactService implements ContactService {
  readonly #now: () => Date;

  constructor(options: PgContactServiceOptions = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  async get(tx: OrgTransaction, id: ContactId): Promise<ContactRecord | null> {
    const row = await orgDb(tx).selectFrom('contacts').selectAll().where('id', '=', id).executeTakeFirst();
    return row === undefined ? null : contactRecord(row);
  }

  async findByNumber(tx: OrgTransaction, phone: E164): Promise<ContactRecord | null> {
    const row = await orgDb(tx).selectFrom('contacts').selectAll().where('e164', '=', phone).executeTakeFirst();
    return row === undefined ? null : contactRecord(row);
  }

  async findOrCreate(tx: OrgTransaction, input: { phone: E164; name?: string | null }): Promise<ContactRecord> {
    const db = orgDb(tx);
    const name = cleanName(input.name);
    const now = this.#now();
    // ON CONFLICT on the partial unique index: a second transaction making the same number waits for
    // the first, then finds its row, so both answer the same contact.
    const inserted = await db
      .insertInto('contacts')
      .values({
        id: newId('contact', now.getTime()),
        org_id: tx.orgId,
        e164: input.phone,
        name,
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'e164']).where('e164', 'is not', null).doNothing())
      .returningAll()
      .executeTakeFirst();
    if (inserted !== undefined) return contactRecord(inserted);
    if (name !== null) {
      // A name fills an empty name only: one on file is never overwritten.
      const filled = await db
        .updateTable('contacts')
        .set({ name })
        .where('e164', '=', input.phone)
        .where('name', 'is', null)
        .returningAll()
        .executeTakeFirst();
      if (filled !== undefined) return contactRecord(filled);
    }
    const found = await this.findByNumber(tx, input.phone);
    if (found === null) throw new Error('findOrCreate: the contact that blocked the insert is gone');
    return found;
  }

  // The API's own methods (`/v1/contacts`) ---------------------------------------------------------

  /** A page, newest first, after the contact `after` when given. */
  async list(
    tx: OrgTransaction,
    options: { limit: number; after?: ContactId; blocked?: boolean },
  ): Promise<ContactPage> {
    let query = orgDb(tx)
      .selectFrom('contacts')
      .selectAll()
      .orderBy('id', 'desc')
      .limit(options.limit + 1);
    if (options.after !== undefined) query = query.where('id', '<', options.after);
    if (options.blocked !== undefined) {
      query = query.where('blocked_at', options.blocked ? 'is not' : 'is', null);
    }
    const rows = await query.execute();
    const items = rows.slice(0, options.limit).map(storedContact);
    return { items, nextAfter: rows.length > options.limit ? (items.at(-1)?.id ?? null) : null };
  }

  /** A new contact; `conflict` when the organization already has the number or the email address. */
  async create(tx: OrgTransaction, fields: ContactFields): Promise<StoredContact> {
    const now = this.#now();
    try {
      const row = await orgDb(tx)
        .insertInto('contacts')
        .values({
          id: newId('contact', now.getTime()),
          org_id: tx.orgId,
          e164: fields.phone,
          name: cleanName(fields.name),
          email: fields.email ?? null,
          timezone: fields.timezone ?? null,
          locale: fields.locale ?? null,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return storedContact(row);
    } catch (error) {
      if (isUniqueViolation(error, 'contacts_org_email')) throw emailTaken();
      if (isUniqueViolation(error)) throw numberTaken();
      throw error;
    }
  }

  /** Changes the fields given; `not_found`, or `conflict` when the number or address belongs to another contact. */
  async update(tx: OrgTransaction, id: ContactId, fields: Partial<ContactFields>): Promise<StoredContact> {
    const changes: Partial<Record<'e164' | 'name' | 'email' | 'timezone' | 'locale', string | null>> = {};
    if (fields.phone !== undefined) changes.e164 = fields.phone;
    if (fields.name !== undefined) changes.name = cleanName(fields.name);
    if (fields.email !== undefined) changes.email = fields.email;
    if (fields.timezone !== undefined) changes.timezone = fields.timezone;
    if (fields.locale !== undefined) changes.locale = fields.locale;
    if (Object.keys(changes).length === 0) return this.#require(tx, id);
    try {
      const row = await orgDb(tx)
        .updateTable('contacts')
        .set({ ...changes, updated_at: this.#now() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirst();
      if (row === undefined) throw contactNotFound();
      return storedContact(row);
    } catch (error) {
      if (isUniqueViolation(error, 'contacts_org_email')) throw emailTaken();
      if (isUniqueViolation(error)) throw numberTaken();
      throw error;
    }
  }

  /** Blocks or unblocks the contact. Blocking a blocked contact keeps its first time. */
  async setBlocked(tx: OrgTransaction, id: ContactId, blocked: boolean): Promise<StoredContact> {
    const now = this.#now();
    let query = orgDb(tx)
      .updateTable('contacts')
      .set(blocked ? { blocked_at: now, updated_at: now } : { blocked_at: null, updated_at: now })
      .where('id', '=', id);
    query = query.where('blocked_at', blocked ? 'is' : 'is not', null);
    const row = await query.returningAll().executeTakeFirst();
    return row === undefined ? this.#require(tx, id) : storedContact(row);
  }

  /**
   * Deletes the contact. Other owners' rows that point at it decide what happens to them (their
   * foreign keys); one that keeps the contact refuses with `conflict`.
   */
  async delete(tx: OrgTransaction, id: ContactId): Promise<void> {
    let deleted: { id: string } | undefined;
    try {
      deleted = await orgDb(tx).deleteFrom('contacts').where('id', '=', id).returning('id').executeTakeFirst();
    } catch (error) {
      if (isForeignKeyViolation(error)) {
        throw new DomainError(
          'conflict',
          'The contact is still in use (a task, consent or booking keeps it), so it cannot be deleted.',
        );
      }
      throw error;
    }
    if (deleted === undefined) throw contactNotFound();
  }

  /** The contact, or `not_found`. */
  async require(tx: OrgTransaction, id: ContactId): Promise<StoredContact> {
    return this.#require(tx, id);
  }

  async #require(tx: OrgTransaction, id: ContactId): Promise<StoredContact> {
    const row = await orgDb(tx).selectFrom('contacts').selectAll().where('id', '=', id).executeTakeFirst();
    if (row === undefined) throw contactNotFound();
    return storedContact(row);
  }
}

/** The `contacts` service (AGENTS.md "Services"). */
export function createContactService(options: PgContactServiceOptions = {}): PgContactService {
  return new PgContactService(options);
}

function contactNotFound(): DomainError {
  return new DomainError('not_found', 'No contact with that ID in this organization.');
}

function numberTaken(): DomainError {
  return new DomainError('conflict', 'The organization already has a contact with that number.');
}

function emailTaken(): DomainError {
  return new DomainError('conflict', 'The organization already has a contact with that email address.');
}

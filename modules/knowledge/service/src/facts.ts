// The organization's facts (`knowledge.facts`, IN-2): the weekly hours, closures, services and FAQs,
// each a row whose `payload` has the shape of its kind; services are the copy kept from the appointments
// module's events (src/consumers.ts). Every read and write runs in the organization's transaction as the
// knowledge module (`withKnowledge`, `scoped`), so forced row-level security shows only its own rows (12).
//
// A fact is checked before it is stored, with the shape the tools show it in (contracts
// ToolOpeningIntervalSchema, ToolClosureSchema, ToolServiceSchema), so one bad row can never make
// getOrgHours or getServices answer `unavailable` (contracts OfferedService). A row that fails its
// check on the way back (written by hand, or by an older version) is left out and logged, never shown.

import {
  DomainError,
  type Money,
  MoneySchema,
  moneyToJson,
  type OfferedService,
  type OrgClosure,
  type OrgOpeningInterval,
  type OrgTransaction,
  ServiceBookingSchema,
  type TimeZone,
  ToolClosureSchema,
  ToolOpeningIntervalSchema,
  ToolServiceSchema,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type Kysely, sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { kdb, scoped } from './db.ts';
import type { FactKind, KnowledgeDatabase } from './tables.ts';

// Payloads, as stored -----------------------------------------------------------------------------

const IntervalPayload = z.object({
  day: z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']),
  opens: z.string(),
  closes: z.string(),
});

export const HoursPayloadSchema = z.object({ weekly: z.array(IntervalPayload) });
export type HoursPayload = z.infer<typeof HoursPayloadSchema>;

export const ClosurePayloadSchema = z.object({
  startDate: z.string(),
  endDate: z.string(),
  note: z.string().nullable(),
});
export type ClosurePayload = z.infer<typeof ClosurePayloadSchema>;

export const ServicePayloadSchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  durationMinutes: z.number().int().positive().nullable(),
  price: MoneySchema.nullable(),
  priceNote: z.string().nullable(),
  booking: ServiceBookingSchema,
});
export type ServicePayload = z.infer<typeof ServicePayloadSchema>;

export const FaqPayloadSchema = z.object({ question: z.string(), answer: z.string() });
export type FaqPayload = z.infer<typeof FaqPayloadSchema>;

interface PayloadOf {
  hours: HoursPayload;
  closure: ClosurePayload;
  service: ServicePayload;
  faq: FaqPayload;
}

const PAYLOAD_SCHEMAS: { [K in FactKind]: z.ZodType<PayloadOf[K]> } = {
  hours: HoursPayloadSchema,
  closure: ClosurePayloadSchema,
  service: ServicePayloadSchema,
  faq: FaqPayloadSchema,
};

/** A stored fact of one kind. */
export interface Fact<K extends FactKind> {
  id: string;
  kind: K;
  payload: PayloadOf[K];
  createdAt: Date;
  updatedAt: Date;
  /** `created_at` to the microsecond, as Postgres writes it: a list's position (a Date keeps only milliseconds). */
  position: string;
}

/** The kinds the list routes serve; the weekly hours are one row of their own. */
export type ListedFactKind = Exclude<FactKind, 'hours'>;

// Checks: each fact as the tools show it -----------------------------------------------------------

/** Why a fact was refused: a JSON Pointer under the request body and the reason (a 422). */
export class FactRefused extends Error {
  readonly path: ReadonlyArray<string | number>;

  constructor(path: ReadonlyArray<string | number>, message: string) {
    super(message);
    this.name = 'FactRefused';
    this.path = path;
  }
}

function refuseFrom(error: z.ZodError, prefix: ReadonlyArray<string | number> = []): FactRefused {
  const issue = error.issues[0];
  const path = (issue?.path ?? []).filter((key): key is string | number => typeof key !== 'symbol');
  return new FactRefused([...prefix, ...path], issue?.message ?? 'invalid');
}

/** The weekly hours, each interval checked as getOrgHours shows it (ToolOpeningIntervalSchema). */
export function checkedWeekly(weekly: readonly OrgOpeningInterval[]): HoursPayload {
  const checked = weekly.map((interval, index) => {
    const result = ToolOpeningIntervalSchema.safeParse(interval);
    if (!result.success) throw refuseFrom(result.error, [index]);
    return result.data;
  });
  return { weekly: checked };
}

/** A closure, checked as getOrgHours shows it (ToolClosureSchema): the end on or after the start. */
export function checkedClosure(closure: OrgClosure): ClosurePayload {
  const result = ToolClosureSchema.safeParse({
    start_date: closure.startDate,
    end_date: closure.endDate,
    note: closure.note,
  });
  if (!result.success) {
    const field: Record<string, string> = { start_date: 'startDate', end_date: 'endDate', note: 'note' };
    const error = refuseFrom(result.error);
    throw new FactRefused(
      error.path.map((key) => (typeof key === 'string' ? (field[key] ?? key) : key)),
      error.message,
    );
  }
  return { startDate: result.data.start_date, endDate: result.data.end_date, note: result.data.note };
}

/** A service, checked as getServices shows it (ToolServiceSchema; contracts OfferedService). */
export function checkedService(service: Omit<OfferedService, 'id'>): ServicePayload {
  const result = ToolServiceSchema.safeParse(toolServiceOf({ ...service, id: 'svc_check' }));
  if (!result.success) throw refuseFrom(result.error);
  return {
    name: service.name,
    description: service.description,
    durationMinutes: service.durationMinutes,
    price: service.price === null ? null : { amountMinor: service.price.amountMinor, currency: service.price.currency },
    priceNote: service.priceNote,
    booking: service.booking,
  };
}

/** A service as getServices shows it (10.3; ToolServiceSchema). */
export function toolServiceOf(service: OfferedService) {
  return {
    id: service.id,
    name: service.name,
    description: service.description,
    duration_minutes: service.durationMinutes,
    price: service.price === null ? null : moneyToJson(service.price as Money),
    price_note: service.priceNote,
    booking: service.booking,
  };
}

export function offeredService(fact: Fact<'service'>): OfferedService {
  const { payload } = fact;
  return {
    id: fact.id,
    name: payload.name,
    description: payload.description,
    durationMinutes: payload.durationMinutes,
    price: payload.price === null ? null : { amountMinor: payload.price.amountMinor, currency: payload.price.currency },
    priceNote: payload.priceNote,
    booking: payload.booking,
  };
}

export function closureOf(fact: Fact<'closure'>): OrgClosure {
  return { startDate: fact.payload.startDate, endDate: fact.payload.endDate, note: fact.payload.note };
}

// The store ----------------------------------------------------------------------------------------

type Db = Transaction<KnowledgeDatabase> | Kysely<KnowledgeDatabase>;

function db(tx: OrgTransaction): Db {
  return kdb(tx);
}

/** A service fact's ID is the service ID the tools use (`knowledge.facts.id`; QUESTIONS.md Q3). */
function newFactId(kind: FactKind, now: Date): string {
  return newId(kind === 'service' ? 'service' : 'orgFact', now.getTime());
}

interface FactRow {
  id: string;
  kind: FactKind;
  payload: unknown;
  created_at: Date;
  updated_at: Date;
  position: string;
}

/** The columns every read returns, `position` included. */
const COLUMNS = [
  'id',
  'kind',
  'payload',
  'created_at',
  'updated_at',
  sql<string>`to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('position'),
] as const;

/** Options every store call takes: the clock, and where a row that fails its check is reported. */
export interface FactStoreOptions {
  now: () => Date;
  /** Told about a stored row whose payload no longer passes its check; it is left out. */
  onBadRow?: (row: { id: string; kind: FactKind }) => void;
}

export class FactStore {
  readonly #now: () => Date;
  readonly #onBadRow: (row: { id: string; kind: FactKind }) => void;

  constructor(options: FactStoreOptions) {
    this.#now = options.now;
    this.#onBadRow = options.onBadRow ?? (() => {});
  }

  #fact<K extends FactKind>(kind: K, row: FactRow): Fact<K> | null {
    const result = PAYLOAD_SCHEMAS[kind].safeParse(row.payload);
    if (!result.success) {
      this.#onBadRow({ id: row.id, kind });
      return null;
    }
    return {
      id: row.id,
      kind,
      payload: result.data,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      position: row.position,
    };
  }

  /** The organization's time zone (8 `orgs.timezone`). */
  async timeZone(tx: OrgTransaction): Promise<{ timeZone: TimeZone; orgCreatedAt: Date }> {
    return scoped(tx, async () => {
      const row = await db(tx)
        .selectFrom('core.orgs')
        .select(['timezone', 'created_at'])
        .where('id', '=', tx.orgId)
        .executeTakeFirst();
      if (row === undefined) throw new DomainError('not_found', 'The organization is not enabled for Voice.');
      return { timeZone: row.timezone, orgCreatedAt: row.created_at };
    });
  }

  /**
   * The weekly hours' row, or null when the organization never set them (Q121). `lock` reads it FOR
   * UPDATE; with no row yet it takes the organization's hours lock instead, so two first PUTs with
   * If-Match are decided one after the other.
   */
  async hours(tx: OrgTransaction, lock = false): Promise<Fact<'hours'> | null> {
    return scoped(tx, async () => {
      if (lock) {
        await sql`select pg_advisory_xact_lock(hashtextextended(${`knowledge:hours:${tx.orgId}`}, 0))`.execute(db(tx));
      }
      const query = db(tx).selectFrom('knowledge.facts').select(COLUMNS).where('kind', '=', 'hours');
      const row = await (lock ? query.forUpdate() : query).executeTakeFirst();
      return row === undefined ? null : this.#fact('hours', row);
    });
  }

  /** Replaces the weekly hours (PUT /v1/hours), checked first. */
  async putHours(tx: OrgTransaction, weekly: readonly OrgOpeningInterval[]): Promise<Fact<'hours'>> {
    return scoped(tx, async () => {
      const payload = JSON.stringify(checkedWeekly(weekly));
      const now = this.#now();
      const row = await db(tx)
        .insertInto('knowledge.facts')
        .values({ id: newFactId('hours', now), org_id: tx.orgId, kind: 'hours', payload })
        .onConflict((conflict) =>
          conflict
            .column('org_id')
            .where('kind', '=', 'hours')
            .doUpdateSet({ payload: (eb) => eb.ref('excluded.payload') }),
        )
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      return this.#required('hours', row);
    });
  }

  #required<K extends FactKind>(kind: K, row: FactRow): Fact<K> {
    const fact = this.#fact(kind, row);
    if (fact === null) throw new Error(`a ${kind} fact failed its check right after it was written`);
    return fact;
  }

  /** Every fact of a kind, in the order the organization added them: by when each was written, then by ID. */
  async list<K extends ListedFactKind>(tx: OrgTransaction, kind: K): Promise<Fact<K>[]> {
    return (await this.page(tx, kind, {})).items;
  }

  /**
   * One page of a kind, in the order of `list`, for the list routes. The page and its next position
   * are taken from the rows as stored, before a row that fails its check is left out, so a bad row
   * never hides the next page.
   */
  async page<K extends ListedFactKind>(
    tx: OrgTransaction,
    kind: K,
    page: { limit?: number; after?: { position: string; id: string } },
  ): Promise<{ items: Fact<K>[]; next: { position: string; id: string } | null }> {
    return scoped(tx, async () => {
      let query = db(tx)
        .selectFrom('knowledge.facts')
        .select(COLUMNS)
        .where('kind', '=', kind)
        .orderBy('created_at')
        .orderBy('id');
      if (page.after !== undefined) {
        const { position, id } = page.after;
        query = query.where(sql<boolean>`(created_at, id) > (${position}::timestamptz, ${id})`);
      }
      if (page.limit !== undefined) query = query.limit(page.limit + 1);
      const rows = await query.execute();
      const kept = page.limit === undefined ? rows : rows.slice(0, page.limit);
      const last = kept[kept.length - 1];
      const next =
        page.limit !== undefined && rows.length > page.limit && last !== undefined
          ? { position: last.position, id: last.id }
          : null;
      const items = kept.map((row) => this.#fact(kind, row)).filter((fact): fact is Fact<K> => fact !== null);
      return { items, next };
    });
  }

  /** The fact, or null. `lock` reads it FOR UPDATE, for a change that compares it first (If-Match). */
  async get<K extends ListedFactKind>(tx: OrgTransaction, kind: K, id: string, lock = false): Promise<Fact<K> | null> {
    return scoped(tx, async () => {
      const query = db(tx).selectFrom('knowledge.facts').select(COLUMNS).where('kind', '=', kind).where('id', '=', id);
      const row = await (lock ? query.forUpdate() : query).executeTakeFirst();
      return row === undefined ? null : this.#fact(kind, row);
    });
  }

  async require<K extends ListedFactKind>(tx: OrgTransaction, kind: K, id: string, lock = false): Promise<Fact<K>> {
    const fact = await this.get(tx, kind, id, lock);
    if (fact === null) throw notFound(kind);
    return fact;
  }

  /**
   * Adds a fact after the organization's others. `created_at` is the database's clock at the insert
   * (`clock_timestamp()`), so several added in one transaction keep the order they were added in.
   */
  async create<K extends ListedFactKind>(tx: OrgTransaction, kind: K, payload: PayloadOf[K]): Promise<Fact<K>> {
    return scoped(tx, async () => {
      const row = await db(tx)
        .insertInto('knowledge.facts')
        .values({
          id: newFactId(kind, this.#now()),
          org_id: tx.orgId,
          kind,
          payload: JSON.stringify(payload),
          created_at: sql<Date>`clock_timestamp()`,
          updated_at: sql<Date>`clock_timestamp()`,
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      return this.#required(kind, row);
    });
  }

  async update<K extends ListedFactKind>(
    tx: OrgTransaction,
    kind: K,
    id: string,
    payload: PayloadOf[K],
  ): Promise<Fact<K>> {
    return scoped(tx, async () => {
      const row = await db(tx)
        .updateTable('knowledge.facts')
        .set({ payload: JSON.stringify(payload) })
        .where('kind', '=', kind)
        .where('id', '=', id)
        .returning(COLUMNS)
        .executeTakeFirst();
      if (row === undefined) throw notFound(kind);
      return this.#required(kind, row);
    });
  }

  /**
   * Writes the searchable copy of a service the appointments module owns (src/consumers.ts): the row
   * has the service's ID and, on insert, the service's own creation time, so getServices lists the
   * services in the order they were added. A row of that ID of another kind is left alone (null).
   */
  async putService(
    tx: OrgTransaction,
    id: string,
    payload: ServicePayload,
    createdAt: Date,
  ): Promise<Fact<'service'> | null> {
    return scoped(tx, async () => {
      const row = await db(tx)
        .insertInto('knowledge.facts')
        .values({
          id,
          org_id: tx.orgId,
          kind: 'service',
          payload: JSON.stringify(payload),
          created_at: createdAt,
          updated_at: sql<Date>`clock_timestamp()`,
        })
        .onConflict((conflict) =>
          conflict
            .column('id')
            .doUpdateSet({ payload: (eb) => eb.ref('excluded.payload') })
            .where('knowledge.facts.kind', '=', 'service'),
        )
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined ? null : this.#required('service', row);
    });
  }

  /** Deletes a fact of the kind if there is one; answers whether there was. */
  async remove(tx: OrgTransaction, kind: ListedFactKind, id: string): Promise<boolean> {
    return scoped(tx, async () => {
      const row = await db(tx)
        .deleteFrom('knowledge.facts')
        .where('kind', '=', kind)
        .where('id', '=', id)
        .returning('id')
        .executeTakeFirst();
      return row !== undefined;
    });
  }

  async delete(tx: OrgTransaction, kind: ListedFactKind, id: string): Promise<void> {
    return scoped(tx, async () => {
      const row = await db(tx)
        .deleteFrom('knowledge.facts')
        .where('kind', '=', kind)
        .where('id', '=', id)
        .returning('id')
        .executeTakeFirst();
      if (row === undefined) throw notFound(kind);
    });
  }
}

const KIND_NAMES: Record<ListedFactKind, string> = { closure: 'closure', service: 'service', faq: 'FAQ' };

function notFound(kind: ListedFactKind): DomainError {
  return new DomainError('not_found', `No ${KIND_NAMES[kind]} with that ID in this organization.`);
}

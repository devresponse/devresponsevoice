// The service catalogue (design 8 `services`, IN-2, IN-3): what the organization offers, how long it
// takes, its price and how callers book it by phone. `appointments.services` is its one home: the
// `/v1/services` endpoints (service-routes.ts), findOpenings and bookAppointment, and the appointments
// that name a service all read it here. Every change goes out as `appointments.service.created.v1`,
// `.updated.v1` or `.deleted.v1` with `{ service_id, service }`, `service` being exactly what
// `GET /v1/services/{id}` answers, so the knowledge module can keep its searchable passage of it.
//
// A service is checked before it is stored with the shape the tools show it in (ToolServiceSchema), so
// one bad row never makes getServices answer `unavailable`. A removed service keeps its row, with
// `deleted_at`, because appointments name it; it is gone from every read.

import {
  DomainError,
  type Money,
  moneyToJson,
  type OfferedService,
  type OrgTransaction,
  type ServiceBooking,
  ServiceBookingSchema,
  ToolServiceSchema,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { type AppointmentsServicesTable, emit } from '@devresponse/voice-db';
import { type Selectable, sql } from 'kysely';
import { apptDb } from './db.ts';

/** A service as stored, before its row: the fields a create or a patch sets. */
export type ServiceFields = Omit<OfferedService, 'id'>;

/** A service as `/v1/services` answers it (catalog ServiceSchema), and as its events carry it. */
export interface ServiceJson {
  id: string;
  name: string;
  description: string | null;
  duration_minutes: number | null;
  price: { amount_minor: number; currency: string } | null;
  price_note: string | null;
  booking: ServiceBooking;
  created_at: string;
  updated_at: string;
}

/** Why a service was refused: a JSON Pointer under the request body and the reason (a 422). */
export class ServiceRefused extends Error {
  readonly path: ReadonlyArray<string | number>;

  constructor(path: ReadonlyArray<string | number>, message: string) {
    super(message);
    this.name = 'ServiceRefused';
    this.path = path;
  }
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

/** A service, checked as getServices shows it (ToolServiceSchema; contracts OfferedService). Throws ServiceRefused. */
export function checkedService(service: ServiceFields): ServiceFields {
  const result = ToolServiceSchema.safeParse(toolServiceOf({ ...service, id: 'svc_check' }));
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = (issue?.path ?? []).filter((key): key is string | number => typeof key !== 'symbol');
    throw new ServiceRefused(path, issue?.message ?? 'invalid');
  }
  return {
    name: service.name,
    description: service.description,
    durationMinutes: service.durationMinutes,
    price: service.price === null ? null : { amountMinor: service.price.amountMinor, currency: service.price.currency },
    priceNote: service.priceNote,
    booking: service.booking,
  };
}

type ServiceRow = Selectable<AppointmentsServicesTable> & { position: string };

const COLUMNS = [
  'id',
  'org_id',
  'name',
  'description',
  'duration_minutes',
  'price_minor',
  'price_currency',
  'price_note',
  'booking',
  'deleted_at',
  'version',
  'created_at',
  'updated_at',
  sql<string>`to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('position'),
] as const;

function priceOf(row: ServiceRow): Money | null {
  if (row.price_minor === null || row.price_currency === null) return null;
  return { amountMinor: Number(row.price_minor), currency: row.price_currency } as Money;
}

/** The row as the tools and the other services see it. A row whose booking isn't known reads as `none`. */
export function offeredService(row: ServiceRow): OfferedService {
  const booking = ServiceBookingSchema.safeParse(row.booking);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    durationMinutes: row.duration_minutes,
    price: priceOf(row),
    priceNote: row.price_note,
    booking: booking.success ? booking.data : 'none',
  };
}

export function serviceJson(row: ServiceRow): ServiceJson {
  const service = offeredService(row);
  return {
    ...toolServiceOf(service),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

function rowValues(fields: ServiceFields) {
  return {
    name: fields.name,
    description: fields.description,
    duration_minutes: fields.durationMinutes,
    price_minor: fields.price === null ? null : String(fields.price.amountMinor),
    price_currency: fields.price === null ? null : fields.price.currency,
    price_note: fields.priceNote,
    booking: fields.booking,
  };
}

/** Names compared as the tools compare them: Unicode NFC, ignoring case and surrounding spaces. */
export function serviceNameKey(name: string): string {
  return name.normalize('NFC').trim().toLowerCase();
}

/** Where a page of services ends: `created_at` to the microsecond, and the ID. */
export interface ServicePosition {
  position: string;
  id: string;
}

/**
 * The organization's services. Every method runs in the organization's transaction, inside
 * `scoped(tx, …)` (db.ts).
 */
export class ServiceStore {
  readonly #now: () => Date;

  constructor(options: { now: () => Date }) {
    this.#now = options.now;
  }

  #select(tx: OrgTransaction) {
    return apptDb(tx)
      .selectFrom('appointments.services')
      .select(COLUMNS)
      .where('org_id', '=', tx.orgId)
      .where('deleted_at', 'is', null);
  }

  /** Every service, in the order the organization added them. */
  async list(tx: OrgTransaction): Promise<OfferedService[]> {
    const rows = await this.#select(tx).orderBy('created_at').orderBy('id').execute();
    return rows.map(offeredService);
  }

  /** One page, in the order of `list`, for `GET /v1/services`. */
  async page(
    tx: OrgTransaction,
    page: { limit: number; after?: ServicePosition },
  ): Promise<{ items: ServiceJson[]; next: ServicePosition | null }> {
    let query = this.#select(tx);
    if (page.after !== undefined) {
      const { position, id } = page.after;
      query = query.where(sql<boolean>`(created_at, id) > (${position}::timestamptz, ${id})`);
    }
    const rows = await query
      .orderBy('created_at')
      .orderBy('id')
      .limit(page.limit + 1)
      .execute();
    const kept = rows.slice(0, page.limit);
    const last = kept[kept.length - 1];
    return {
      items: kept.map(serviceJson),
      next: rows.length > page.limit && last !== undefined ? { position: last.position, id: last.id } : null,
    };
  }

  async #row(tx: OrgTransaction, id: string, lock = false): Promise<ServiceRow | null> {
    let query = this.#select(tx).where('id', '=', id);
    if (lock) query = query.forUpdate();
    return (await query.executeTakeFirst()) ?? null;
  }

  /** The service with this ID, or null. */
  async get(tx: OrgTransaction, id: string): Promise<OfferedService | null> {
    const row = await this.#row(tx, id);
    return row === null ? null : offeredService(row);
  }

  /** The service as the API answers it, or `not_found`; `lock` takes the row for a change. */
  async require(tx: OrgTransaction, id: string, lock = false): Promise<ServiceJson> {
    const row = await this.#row(tx, id, lock);
    if (row === null) throw notFound();
    return serviceJson(row);
  }

  /**
   * The service a tool names (KnowledgeService.findService's reading, kept): by ID, or by a name only
   * one service has, ignoring case and surrounding spaces. Null otherwise.
   */
  async find(tx: OrgTransaction, ref: string): Promise<OfferedService | null> {
    const services = await this.list(tx);
    const byId = services.find((service) => service.id === ref.trim());
    if (byId !== undefined) return byId;
    const named = services.filter((service) => serviceNameKey(service.name) === serviceNameKey(ref));
    return named.length === 1 ? (named[0] ?? null) : null;
  }

  /**
   * Adds a service after the organization's others (created_at is the database's clock at the insert,
   * so several added in one transaction keep their order) and emits `appointments.service.created.v1`.
   */
  async create(tx: OrgTransaction, fields: ServiceFields): Promise<ServiceJson> {
    const checked = checkedService(fields);
    const row = await apptDb(tx)
      .insertInto('appointments.services')
      .values({ id: newId('service', this.#now().getTime()), org_id: tx.orgId, ...rowValues(checked) })
      .returning(COLUMNS)
      .executeTakeFirstOrThrow();
    await emitService(tx, 'appointments.service.created.v1', row);
    return serviceJson(row);
  }

  /** Replaces a service's fields (checked first) and emits `appointments.service.updated.v1`. */
  async update(tx: OrgTransaction, id: string, fields: ServiceFields): Promise<ServiceJson> {
    const checked = checkedService(fields);
    const row = await apptDb(tx)
      .updateTable('appointments.services')
      .set(rowValues(checked))
      .where('org_id', '=', tx.orgId)
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .returning(COLUMNS)
      .executeTakeFirst();
    if (row === undefined) throw notFound();
    await emitService(tx, 'appointments.service.updated.v1', row);
    return serviceJson(row);
  }

  /**
   * Removes a service: gone from every read, its row kept for the appointments that name it. Emits
   * `appointments.service.deleted.v1` with the service as it was.
   */
  async delete(tx: OrgTransaction, id: string): Promise<void> {
    const before = await this.#row(tx, id, true);
    if (before === null) throw notFound();
    const row = await apptDb(tx)
      .updateTable('appointments.services')
      .set({ deleted_at: this.#now() })
      .where('org_id', '=', tx.orgId)
      .where('id', '=', id)
      .returning(COLUMNS)
      .executeTakeFirstOrThrow();
    await emit(tx, {
      type: 'appointments.service.deleted.v1',
      aggregateType: 'service',
      aggregateId: row.id,
      aggregateVersion: row.version,
      payload: { service_id: row.id, service: serviceJson(before) },
    });
  }
}

async function emitService(
  tx: OrgTransaction,
  type: 'appointments.service.created.v1' | 'appointments.service.updated.v1',
  row: ServiceRow,
): Promise<void> {
  await emit(tx, {
    type,
    aggregateType: 'service',
    aggregateId: row.id,
    aggregateVersion: row.version,
    payload: { service_id: row.id, service: serviceJson(row) },
  });
}

function notFound(): DomainError {
  return new DomainError('not_found', 'No service with that ID in this organization.');
}

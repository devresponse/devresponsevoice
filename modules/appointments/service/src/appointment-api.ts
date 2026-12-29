// What `/v1/appointments` does (10.4 "Appointments"; routes.ts): staff list, book, change and delete
// appointments, and read the changes callers asked for (contracts Q241). Each function runs in the
// organization's transaction it is given. Changes go out as the `appointment.*` events in the same
// transaction (10.5). Staff book and move freely, except that one staff member is never booked twice
// at the same time (QUESTIONS.md Q9). Staff emails are for changes made on calls only (10.4 "Staff
// emails"), so nothing here queues one. Each function runs inside `scoped(tx, …)` (db.ts); besides the
// public events, a booking emits appointments.appointment.booked.v1 and a change
// appointments.appointment.updated.v1 (the sink's appointment.cancelled is
// appointments.appointment.cancelled.v1).

import {
  type AppointmentId,
  type AppointmentStatus,
  DomainError,
  type OrgTransaction,
  type StaffId,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { emit } from '@devresponse/voice-db';
import {
  type AppointmentRow,
  changeRequestsOf,
  emitAppointment,
  isTakenViolation,
  lockStaffMember,
} from './appointments.ts';
import { apptDb } from './db.ts';
import type { AppointmentDeps } from './deps.ts';
import { ServiceStore } from './services.ts';

const MINUTE_MS = 60_000;

/** An appointment as the API answers it (AppointmentSchema). */
export interface AppointmentJson {
  id: string;
  contact_id: string;
  service_id: string;
  staff_id: string | null;
  name: string;
  starts_at: string;
  ends_at: string;
  status: AppointmentStatus;
  reminder_call: boolean;
  created_at: string;
  updated_at: string;
}

const COLUMNS = [
  'id',
  'contact_id',
  'service_id',
  'staff_id',
  'name',
  'starts_at',
  'ends_at',
  'status',
  'reminder_call',
  'source_module',
  'source_id',
  'slot_key',
  'version',
  'created_at',
  'updated_at',
] as const;

interface Row {
  id: string;
  contact_id: string;
  service_id: string;
  staff_id: string | null;
  name: string;
  starts_at: Date;
  ends_at: Date;
  status: string;
  reminder_call: boolean;
  source_module: string | null;
  source_id: string | null;
  slot_key: string | null;
  version: number | string;
  created_at: Date;
  updated_at: Date;
}

export function appointmentJson(row: Row): AppointmentJson {
  return {
    id: row.id,
    contact_id: row.contact_id,
    service_id: row.service_id,
    staff_id: row.staff_id,
    name: row.name,
    starts_at: new Date(row.starts_at).toISOString(),
    ends_at: new Date(row.ends_at).toISOString(),
    status: row.status as AppointmentStatus,
    reminder_call: row.reminder_call,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

/** One page of the organization's appointments, soonest first, filtered as `GET /v1/appointments` asks. */
export async function listAppointments(
  tx: OrgTransaction,
  query: {
    status?: AppointmentStatus;
    from?: Date;
    to?: Date;
    limit: number;
    after?: { startsAt: Date; id: string };
  },
): Promise<{ items: AppointmentJson[]; next: { startsAt: Date; id: string } | null }> {
  let select = apptDb(tx).selectFrom('appointments.appointments').select(COLUMNS).where('org_id', '=', tx.orgId);
  if (query.status !== undefined) select = select.where('status', '=', query.status);
  if (query.from !== undefined) select = select.where('starts_at', '>=', query.from);
  if (query.to !== undefined) select = select.where('starts_at', '<', query.to);
  const after = query.after;
  if (after !== undefined) {
    select = select.where((eb) =>
      eb.or([
        eb('starts_at', '>', after.startsAt),
        eb.and([eb('starts_at', '=', after.startsAt), eb('id', '>', after.id)]),
      ]),
    );
  }
  const rows = (await select
    .orderBy('starts_at')
    .orderBy('id')
    .limit(query.limit + 1)
    .execute()) as Row[];
  const page = rows.slice(0, query.limit);
  const lastRow = page[page.length - 1];
  return {
    items: page.map(appointmentJson),
    next:
      rows.length > query.limit && lastRow !== undefined
        ? { startsAt: new Date(lastRow.starts_at), id: lastRow.id }
        : null,
  };
}

/** The appointment, or `not_found`. */
export async function requireAppointment(tx: OrgTransaction, id: AppointmentId, lock = false): Promise<Row> {
  let select = apptDb(tx)
    .selectFrom('appointments.appointments')
    .select(COLUMNS)
    .where('org_id', '=', tx.orgId)
    .where('id', '=', id);
  if (lock) select = select.forUpdate();
  const row = (await select.executeTakeFirst()) as Row | undefined;
  if (row === undefined) throw new DomainError('not_found', 'There is no such appointment.');
  return row;
}

/** `GET /v1/appointments/{id}`: the appointment with the changes callers asked for (AppointmentService.changeRequests). */
export async function appointmentDetail(
  tx: OrgTransaction,
  id: AppointmentId,
): Promise<AppointmentJson & { change_requests: ChangeRequestJson[] }> {
  const row = await requireAppointment(tx, id);
  const requests = await changeRequestsOf(tx, id);
  return {
    ...appointmentJson(row),
    change_requests: requests.map((request) => ({
      id: request.id,
      action: request.action,
      slot_id: request.slotId,
      call_id: request.callId,
      requested_at: request.requestedAt.toISOString(),
    })),
  };
}

/** A change a caller asked for, as the API answers it (AppointmentChangeRequestSchema). */
export interface ChangeRequestJson {
  id: string;
  action: 'cancel' | 'reschedule' | 'confirm';
  slot_id: string | null;
  call_id: string;
  requested_at: string;
}

export interface AppointmentCreateInput {
  contactId: string;
  serviceId: string;
  staffId: StaffId | null;
  name: string;
  startsAt: Date;
  status: Exclude<AppointmentStatus, 'cancelled'>;
  reminderCall: boolean;
}

/**
 * `POST /v1/appointments`: books for a contact of the organization, a service it offers and, if
 * named, one of its staff. It lasts the service's duration; a service with none is refused, because
 * the body has no end (QUESTIONS.md Q8). It holds no slot of the rules (`slot_key` null).
 */
export async function createAppointment(
  tx: OrgTransaction,
  deps: Pick<AppointmentDeps, 'now' | 'contacts' | 'events'>,
  input: AppointmentCreateInput,
): Promise<AppointmentJson> {
  if ((await deps.contacts().get(tx, input.contactId)) === null) {
    throw new DomainError('invalid_input', 'contact_id names no contact of this organization.');
  }
  const service = await new ServiceStore({ now: deps.now }).get(tx, input.serviceId);
  if (service === null) {
    throw new DomainError('invalid_input', 'service_id names no service of this organization.');
  }
  if (service.durationMinutes === null) {
    throw new DomainError(
      'invalid_input',
      `${service.name} has no duration, so the appointment would have no end. Set the service's duration first.`,
    );
  }
  if (input.staffId !== null) await requireStaff(tx, input.staffId);
  const endsAt = new Date(input.startsAt.getTime() + service.durationMinutes * MINUTE_MS);
  await refuseDoubleBooking(tx, input.staffId, input.startsAt, endsAt, null);
  const now = deps.now();
  const id = newId('appointment', now.getTime());
  const row = (await orConflict(
    apptDb(tx)
      .insertInto('appointments.appointments')
      .values({
        id,
        org_id: tx.orgId,
        contact_id: input.contactId,
        service_id: service.id,
        staff_id: input.staffId,
        name: input.name.trim(),
        starts_at: input.startsAt,
        ends_at: endsAt,
        status: input.status,
        reminder_call: input.reminderCall,
        created_at: now,
        updated_at: now,
      })
      .returning(COLUMNS)
      .executeTakeFirstOrThrow(),
  )) as Row;
  await deps.events().emit(tx, { type: 'appointment.created', data: { appointment_id: id, status: input.status } });
  await emitAppointment(tx, 'appointments.appointment.booked.v1', row as AppointmentRow);
  return appointmentJson(row);
}

export interface AppointmentPatchInput {
  staffId?: StaffId | null;
  name?: string;
  startsAt?: Date;
  status?: AppointmentStatus;
  reminderCall?: boolean;
}

/**
 * `PATCH /v1/appointments/{id}`: a new time keeps the appointment's length; a new time or staff
 * member lets go of the rules' slot it held. `cancelled` lets go of it too. Emits
 * `appointment.cancelled` when it becomes cancelled, else `appointment.changed` when anything changed.
 */
export async function patchAppointment(
  tx: OrgTransaction,
  deps: Pick<AppointmentDeps, 'now' | 'events'>,
  current: Row,
  input: AppointmentPatchInput,
): Promise<AppointmentJson> {
  const staffId = input.staffId === undefined ? current.staff_id : input.staffId;
  const startsAt = input.startsAt ?? new Date(current.starts_at);
  const length = new Date(current.ends_at).getTime() - new Date(current.starts_at).getTime();
  const endsAt = new Date(startsAt.getTime() + length);
  const status = (input.status ?? current.status) as AppointmentStatus;
  if (staffId !== null && staffId !== current.staff_id) await requireStaff(tx, staffId);
  const moved = startsAt.getTime() !== new Date(current.starts_at).getTime() || staffId !== current.staff_id;
  if (status !== 'cancelled' && (moved || current.status === 'cancelled')) {
    await refuseDoubleBooking(tx, staffId, startsAt, endsAt, current.id);
  }
  const changed =
    moved ||
    status !== current.status ||
    (input.name !== undefined && input.name.trim() !== current.name) ||
    (input.reminderCall !== undefined && input.reminderCall !== current.reminder_call);
  if (!changed) return appointmentJson(current);
  const row = (await orConflict(
    apptDb(tx)
      .updateTable('appointments.appointments')
      .set({
        staff_id: staffId,
        name: input.name?.trim() ?? current.name,
        starts_at: startsAt,
        ends_at: endsAt,
        status,
        reminder_call: input.reminderCall ?? current.reminder_call,
        slot_key: moved || status === 'cancelled' ? null : current.slot_key,
        updated_at: deps.now(),
      })
      .where('org_id', '=', tx.orgId)
      .where('id', '=', current.id)
      .returning(COLUMNS)
      .executeTakeFirstOrThrow(),
  )) as Row;
  const cancelled = status === 'cancelled' && current.status !== 'cancelled';
  await deps.events().emit(tx, {
    type: cancelled ? 'appointment.cancelled' : 'appointment.changed',
    data: { appointment_id: current.id, status },
  });
  if (!cancelled) await emitAppointment(tx, 'appointments.appointment.updated.v1', row as AppointmentRow);
  return appointmentJson(row);
}

/**
 * `DELETE /v1/appointments/{id}`: deletes it for good, with the changes callers asked for. A live one
 * emits `appointment.cancelled`, since the catalog has no deletion event (QUESTIONS.md Q10). Every
 * delete also emits the internal appointments.appointment.deleted.v1.
 */
export async function deleteAppointment(
  tx: OrgTransaction,
  deps: Pick<AppointmentDeps, 'events'>,
  current: Row,
): Promise<void> {
  await apptDb(tx)
    .deleteFrom('appointments.appointments')
    .where('org_id', '=', tx.orgId)
    .where('id', '=', current.id)
    .execute();
  if (current.status !== 'cancelled') {
    await deps.events().emit(tx, {
      type: 'appointment.cancelled',
      data: { appointment_id: current.id, status: 'cancelled' },
    });
  }
  // Internal, for every delete (a cancelled one too, which the public log doesn't tell): a consumer
  // drops what it kept of the appointment (review item 28). The row's version moves past its last change.
  await emit(tx, {
    type: 'appointments.appointment.deleted.v1',
    aggregateType: 'appointment',
    aggregateId: current.id,
    aggregateVersion: Number(current.version) + 1,
    payload: { appointment_id: current.id },
  });
}

async function requireStaff(tx: OrgTransaction, id: StaffId): Promise<void> {
  const found = await apptDb(tx)
    .selectFrom('core.staff')
    .select('id')
    .where('org_id', '=', tx.orgId)
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (found === undefined)
    throw new DomainError('invalid_input', 'staff_id names no staff member of this organization.');
}

/**
 * A staff member is never booked twice at the same time (QUESTIONS.md Q9): `conflict`. With nobody
 * named nothing is refused, but the organization's lock for such appointments is taken, so a booking
 * by phone of a slot with nobody named sees this one (Q9a).
 */
async function refuseDoubleBooking(
  tx: OrgTransaction,
  staffId: StaffId | null,
  startsAt: Date,
  endsAt: Date,
  except: AppointmentId | null,
): Promise<void> {
  await lockStaffMember(tx, staffId);
  if (staffId === null) return;
  let busy = apptDb(tx)
    .selectFrom('appointments.appointments')
    .select('id')
    .where('org_id', '=', tx.orgId)
    .where('staff_id', '=', staffId)
    .where('status', '<>', 'cancelled')
    .where('starts_at', '<', endsAt)
    .where('ends_at', '>', startsAt);
  if (except !== null) busy = busy.where('id', '<>', except);
  if ((await busy.executeTakeFirst()) !== undefined) throw staffBusy();
}

function staffBusy(): DomainError {
  return new DomainError('conflict', 'That staff member already has an appointment at that time.');
}

/** The write, with an exclusion violation (the baseline's backstop for Q9 and Q9a) as `conflict`. */
async function orConflict<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (isTakenViolation(error)) throw staffBusy();
    throw error;
  }
}

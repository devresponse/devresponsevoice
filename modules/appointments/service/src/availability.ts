// Staff and availability rules (8 `availability_rules`; IN-3): what findOpenings builds slots from.
// `/v1/staff` and `/v1/availability-rules` (staff-api.ts; briefs QUESTIONS.md Q17) call these, and
// tests seed through them. Each runs in the organization's transaction it is given, inside
// `scoped(tx, …)`: rules are this module's (`appointments.availability_rules`); staff are core's
// (`core.staff`), read directly and written through core-staff.ts.

import {
  DomainError,
  type LocalDate,
  LocalDateSchema,
  type LocalTime,
  type OrgTransaction,
  type ServiceId,
  type StaffId,
} from '@devresponse/voice-contracts';
import { newId, newPrefixedId } from '@devresponse/voice-core';
import { sql } from 'kysely';
import { APPOINTMENT_COLUMNS, type AppointmentRow, emitAppointment } from './appointments.ts';
import { deleteCoreStaff, insertCoreStaff, renameCoreStaff } from './core-staff.ts';
import { apptDb, scoped } from './db.ts';
import { END_OF_DAY, formatMinutes, parseMinutes } from './time.ts';

/** A staff member, whom findOpenings' `staff` names (10.3). */
export interface StaffMember {
  id: StaffId;
  name: string;
}

/** Adds a staff member. Answers it. */
export async function addStaff(
  tx: OrgTransaction,
  input: { name: string },
  now: Date = new Date(),
): Promise<StaffMember> {
  return scoped(tx, async () => {
    const name = checkedStaffName(input.name);
    const id = newPrefixedId('stf', now.getTime());
    await insertCoreStaff(tx, { id, name });
    return { id, name };
  });
}

/** The organization's staff, by name. */
export async function listStaff(tx: OrgTransaction): Promise<StaffMember[]> {
  return scoped(tx, async () => {
    return apptDb(tx)
      .selectFrom('core.staff')
      .select(['id', 'name'])
      .where('org_id', '=', tx.orgId)
      .where('deleted_at', 'is', null)
      .orderBy(sql`lower(name)`)
      .orderBy('id')
      .execute();
  });
}

/**
 * Removes a staff member and their rules; their appointments stay, with nobody named. False when
 * unknown. The foreign key clears `staff_id` (ON DELETE SET NULL), which emits nothing by itself, so
 * each appointment it changed gets its appointments.appointment.updated.v1 here (review item 28).
 */
export async function removeStaff(tx: OrgTransaction, id: StaffId): Promise<boolean> {
  return scoped(tx, async (db) => {
    const theirs = await db
      .selectFrom('appointments.appointments')
      .select('id')
      .where('org_id', '=', tx.orgId)
      .where('staff_id', '=', id)
      .forUpdate()
      .execute();
    const deleted = await deleteCoreStaff(tx, id);
    if (deleted && theirs.length > 0) {
      const rows = await db
        .selectFrom('appointments.appointments')
        .select(APPOINTMENT_COLUMNS)
        .where('org_id', '=', tx.orgId)
        .where(
          'id',
          'in',
          theirs.map((row) => row.id),
        )
        .orderBy('id')
        .execute();
      for (const row of rows) await emitAppointment(tx, 'appointments.appointment.updated.v1', row as AppointmentRow);
    }
    return deleted;
  });
}

/** A weekly window of the organization's wall clock (8 `availability_rules`). */
export interface AvailabilityRuleInput {
  /** The service it is for; null or absent for every service. */
  serviceId?: ServiceId | null;
  /** Who the slots are with; null or absent when it doesn't matter. */
  staffId?: StaffId | null;
  /** 0 (Sunday) to 6. */
  weekday: number;
  /** HH:MM. */
  start: LocalTime;
  /** HH:MM, after `start`; 24:00 is midnight at the end of the day. */
  end: LocalTime | '24:00';
  /** The first and last dates it holds, inclusive; absent for no bound. */
  validFrom?: LocalDate | null;
  validTo?: LocalDate | null;
  /** How long each slot is; absent for the service's duration, or the whole window when it has none. */
  slotMinutes?: number | null;
}

/** Adds a rule. Answers its ID. */
export async function addAvailabilityRule(
  tx: OrgTransaction,
  input: AvailabilityRuleInput,
  now: Date = new Date(),
): Promise<string> {
  return scoped(tx, async () => {
    const id = newId('availabilityRule', now.getTime());
    await apptDb(tx)
      .insertInto('appointments.availability_rules')
      .values({ id, org_id: tx.orgId, ...asDates(checkedRule(input)) })
      .execute();
    return id;
  });
}

/** Replaces a rule's fields with the input, checked as `addAvailabilityRule` checks. False when unknown. */
export async function updateAvailabilityRule(
  tx: OrgTransaction,
  id: string,
  input: AvailabilityRuleInput,
): Promise<boolean> {
  return scoped(tx, async () => {
    const updated = await apptDb(tx)
      .updateTable('appointments.availability_rules')
      .set(asDates(checkedRule(input)))
      .where('org_id', '=', tx.orgId)
      .where('id', '=', id)
      .executeTakeFirst();
    return Number(updated.numUpdatedRows) > 0;
  });
}

/** Renames a staff member. False when unknown. */
export async function renameStaff(tx: OrgTransaction, id: StaffId, name: string): Promise<boolean> {
  return scoped(tx, async () => {
    return renameCoreStaff(tx, id, checkedStaffName(name));
  });
}

/** The row values of a rule, or `invalid_input`. */
function checkedRule(input: AvailabilityRuleInput) {
  const start = checkedMinutes(input.start, 'start');
  const end = checkedMinutes(input.end, 'end');
  if (!Number.isInteger(input.weekday) || input.weekday < 0 || input.weekday > 6) {
    throw new DomainError('invalid_input', 'weekday is 0 (Sunday) to 6.');
  }
  if (end <= start) throw new DomainError('invalid_input', 'end is after start.');
  for (const [field, value] of [
    ['validFrom', input.validFrom],
    ['validTo', input.validTo],
  ] as const) {
    if (value !== undefined && value !== null && !LocalDateSchema.safeParse(value).success) {
      throw new DomainError('invalid_input', `${field} is a date, YYYY-MM-DD.`);
    }
  }
  if (input.validFrom && input.validTo && input.validTo < input.validFrom) {
    throw new DomainError('invalid_input', 'validTo is on or after validFrom.');
  }
  const slotMinutes = input.slotMinutes ?? null;
  if (slotMinutes !== null && (!Number.isInteger(slotMinutes) || slotMinutes < 1)) {
    throw new DomainError('invalid_input', 'slotMinutes is a whole number of minutes, at least 1.');
  }
  return {
    service_id: input.serviceId ?? null,
    staff_id: input.staffId ?? null,
    weekday: input.weekday,
    start_time: `${formatMinutes(start)}:00`,
    end_time: `${formatMinutes(end)}:00`,
    valid_from: input.validFrom ?? null,
    valid_to: input.validTo ?? null,
    slot_minutes: slotMinutes,
  };
}

/** Removes a rule; appointments already booked stay. False when unknown. */
export async function removeAvailabilityRule(tx: OrgTransaction, id: string): Promise<boolean> {
  return scoped(tx, async () => {
    const deleted = await apptDb(tx)
      .deleteFrom('appointments.availability_rules')
      .where('org_id', '=', tx.orgId)
      .where('id', '=', id)
      .executeTakeFirst();
    return Number(deleted.numDeletedRows) > 0;
  });
}

function checkedMinutes(time: string, field: string): number {
  let minutes: number;
  try {
    minutes = parseMinutes(time);
  } catch {
    throw new DomainError('invalid_input', `${field} is a time, HH:MM.`);
  }
  if (minutes > END_OF_DAY || Number(time.slice(3, 5)) > 59)
    throw new DomainError('invalid_input', `${field} is a time, HH:MM.`);
  return minutes;
}

function checkedStaffName(raw: string): string {
  const name = raw.trim();
  if (name.length === 0 || name.length > 120)
    throw new DomainError('invalid_input', 'A staff name has 1 to 120 characters.');
  return name;
}

/** A rule's dates (YYYY-MM-DD) as `date` values: the column is typed as a Date, the text is exact. */
function asDates<T extends { valid_from: string | null; valid_to: string | null }>(rule: T) {
  const date = (value: string | null) => (value === null ? null : sql<Date>`${value}::date`);
  return { ...rule, valid_from: date(rule.valid_from), valid_to: date(rule.valid_to) };
}

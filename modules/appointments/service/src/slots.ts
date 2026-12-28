// Slots from availability rules (8 `availability_rules`; 10.3 findOpenings; contracts Q22).
//
// A rule is a weekly window of the organization's wall clock, for one service or every service,
// with one staff member or anyone, between two optional dates. The window is cut into slots of the
// rule's `slot_minutes`, else the service's duration, else one slot for the whole window
// (QUESTIONS.md Q2). A slot that breaks ToolSlotSchema's rule (time.ts `slotSpan`) is left out, and
// so is every slot on a day a closure covers (QUESTIONS.md Q5).
//
// A slot's ID names its day and times and carries a hash of the organization, service, staff member,
// day and times: `slot_20261208_0900_0930_<hash>`. The same slot gets the same ID on every search,
// an ID works only in its organization, and an ID is known only while a rule still makes that slot
// (`findSlot` rebuilds the day's slots to find it). Nothing about a slot is stored until it is booked
// (`appointments.slot_key`).

import { createHash } from 'node:crypto';
import type {
  LocalDate,
  OfferedService,
  OrgClosure,
  OrgId,
  OrgTransaction,
  ServiceId,
  StaffId,
  TimeZone,
} from '@devresponse/voice-contracts';
import { orgDb } from '@devresponse/voice-db';
import { sql } from 'kysely';
import type { AppointmentTables } from './tables.ts';
import { addDays, formatMinutes, parseMinutes, slotSpan, weekdayNumber } from './time.ts';

/** A slot a rule makes, with its instants. */
export interface Slot {
  id: string;
  serviceId: ServiceId;
  staffId: StaffId | null;
  date: LocalDate;
  /** Minutes since 00:00. */
  start: number;
  /** Minutes since 00:00; 1440 is 24:00. */
  end: number;
  startsAt: Date;
  endsAt: Date;
}

/** An availability rule as read. */
export interface AvailabilityRule {
  id: string;
  serviceId: ServiceId | null;
  staffId: StaffId | null;
  /** 0 (Sunday) to 6. */
  weekday: number;
  start: number;
  end: number;
  validFrom: LocalDate | null;
  validTo: LocalDate | null;
  slotMinutes: number | null;
}

/** The rules that may make slots for the service between two dates, inclusive. */
export async function readRules(
  tx: OrgTransaction,
  range: { from: LocalDate; to: LocalDate; serviceIds: readonly ServiceId[] | 'all' },
): Promise<AvailabilityRule[]> {
  let query = orgDb<AppointmentTables>(tx)
    .selectFrom('availability_rules')
    .select([
      'id',
      'service_id',
      'staff_id',
      'weekday',
      'start_time',
      'end_time',
      'slot_minutes',
      sql<string | null>`valid_from::text`.as('valid_from'),
      sql<string | null>`valid_to::text`.as('valid_to'),
    ])
    .where('org_id', '=', tx.orgId)
    .where((eb) => eb.or([eb('valid_from', 'is', null), eb('valid_from', '<=', range.to)]))
    .where((eb) => eb.or([eb('valid_to', 'is', null), eb('valid_to', '>=', range.from)]));
  if (range.serviceIds !== 'all') {
    const ids = [...range.serviceIds];
    query = query.where((eb) =>
      ids.length === 0
        ? eb('service_id', 'is', null)
        : eb.or([eb('service_id', 'is', null), eb('service_id', 'in', ids)]),
    );
  }
  const rows = await query.orderBy('id').execute();
  return rows.map((row) => ({
    id: row.id,
    serviceId: row.service_id,
    staffId: row.staff_id,
    weekday: row.weekday,
    start: parseMinutes(row.start_time),
    end: parseMinutes(row.end_time),
    validFrom: row.valid_from,
    validTo: row.valid_to,
    slotMinutes: row.slot_minutes,
  }));
}

/** What `slotsOn` needs besides the rules. */
export interface SlotContext {
  orgId: OrgId;
  timeZone: TimeZone;
  service: Pick<OfferedService, 'id' | 'durationMinutes'>;
  closures: readonly Pick<OrgClosure, 'startDate' | 'endDate'>[];
}

/** Whether a closure covers the date (contracts OrgClosure: every day from startDate to endDate). */
export function closedOn(date: LocalDate, closures: SlotContext['closures']): boolean {
  return closures.some((closure) => closure.startDate <= date && date <= closure.endDate);
}

/**
 * The slots the rules make for the service on one date, ToolSlotSchema's rule and the closures
 * applied, earliest first, without duplicates. Whether one is taken is the caller's question.
 */
export function slotsOn(rules: readonly AvailabilityRule[], date: LocalDate, ctx: SlotContext): Slot[] {
  if (closedOn(date, ctx.closures)) return [];
  const weekday = weekdayNumber(date);
  const found = new Map<string, Slot>();
  for (const rule of rules) {
    if (rule.weekday !== weekday) continue;
    if (rule.serviceId !== null && rule.serviceId !== ctx.service.id) continue;
    if (rule.validFrom !== null && date < rule.validFrom) continue;
    if (rule.validTo !== null && date > rule.validTo) continue;
    const length = rule.slotMinutes ?? ctx.service.durationMinutes ?? rule.end - rule.start;
    for (let start = rule.start; start + length <= rule.end; start += length) {
      const end = start + length;
      const span = slotSpan(date, start, end, ctx.timeZone);
      if (span === null) continue;
      const id = slotId(ctx.orgId, ctx.service.id, rule.staffId, date, start, end);
      if (!found.has(id)) {
        found.set(id, { id, serviceId: ctx.service.id, staffId: rule.staffId, date, start, end, ...span });
      }
    }
  }
  return [...found.values()].sort(bySlotStart);
}

/** Earliest first; slots that start together by their end, then their staff member, then their ID. */
export function bySlotStart(a: Slot, b: Slot): number {
  return (
    a.startsAt.getTime() - b.startsAt.getTime() ||
    a.endsAt.getTime() - b.endsAt.getTime() ||
    (a.staffId ?? '').localeCompare(b.staffId ?? '') ||
    a.id.localeCompare(b.id)
  );
}

/** The opaque slot ID (10.3): the day and times, readable, and a hash that ties it to everything else. */
export function slotId(
  orgId: OrgId,
  serviceId: ServiceId,
  staffId: StaffId | null,
  date: LocalDate,
  start: number,
  end: number,
): string {
  const hash = createHash('sha256')
    .update(JSON.stringify([orgId, serviceId, staffId, date, start, end]))
    .digest('base64url')
    .slice(0, 22);
  return `slot_${date.replaceAll('-', '')}_${compact(start)}_${compact(end)}_${hash}`;
}

function compact(minutes: number): string {
  return formatMinutes(minutes).replace(':', '');
}

const SLOT_ID = /^slot_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})_(\d{2})(\d{2})_[A-Za-z0-9_-]{22}$/;

/** The day and times a slot ID names, or null when it isn't one. Says nothing about whether it exists. */
export function parseSlotId(id: string): { date: LocalDate; start: number; end: number } | null {
  const match = SLOT_ID.exec(id);
  if (match === null) return null;
  const [, year, month, day, startHour, startMinute, endHour, endMinute] = match as unknown as string[];
  const date = `${year}-${month}-${day}`;
  if (Number.isNaN(Date.parse(`${date}T00:00:00Z`)) || addDays(date, 0) !== date) return null;
  const start = Number(startHour) * 60 + Number(startMinute);
  const end = Number(endHour) * 60 + Number(endMinute);
  if (Number(startMinute) > 59 || Number(endMinute) > 59 || start >= end || end > 1_440) return null;
  return { date, start, end };
}

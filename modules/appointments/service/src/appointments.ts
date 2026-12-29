// AppointmentService on the Voice database (W1-APPT; 10.3 findOpenings, bookAppointment,
// findMyAppointment, changeAppointment; IN-3, IN-5, OUT-6; contracts src/domains/appointments.ts,
// QUESTIONS.md Q21, Q22, Q24, Q137, Q241).
//
// Every method runs in the organization's transaction it is given, as the appointments module
// (`scoped`, db.ts); forced row-level security keeps every read and write to that organization. A
// booking or change made on a call names the call as its source (`source_module` 'calls',
// `source_id` the call's ID). Each change emits the public `appointment.*` event through the event
// sink and, besides, `appointments.appointment.booked.v1`, `.updated.v1` or
// `appointments.change.requested.v1` with the row (the sink's own `appointment.cancelled` is
// `appointments.appointment.cancelled.v1`). Times are the organization's wall clock (`orgs.timezone`;
// time.ts), slots come from its availability rules (slots.ts), and an appointment holds the slot it
// was booked on through `slot_key`, which a partial unique index keeps to one live appointment: two
// bookings of one slot at the same time end with one appointment and one `conflict` (Q137). Bookings
// with a staff member also take a transaction lock on that staff member, so two bookings of slots
// that overlap for one person are decided one after the other. Slots with nobody named are one
// resource of the organization (QUESTIONS.md Q9a): they take the organization's lock for them, and a
// live appointment with nobody named takes every such slot it overlaps. Exclusion constraints in the
// baseline back both up; their 23P01 is a `conflict` too.

import {
  type AppointmentChangeRequest,
  type AppointmentId,
  type AppointmentRecord,
  type AppointmentService,
  type AppointmentStatus,
  AppointmentStatusSchema,
  type BookAppointmentInput,
  type BookAppointmentOutput,
  type CallContext,
  type ChangeAppointmentInput,
  type ChangeAppointmentOutput,
  type ContactId,
  DomainError,
  type E164,
  FIND_OPENINGS_MAX_SLOTS,
  type FindMyAppointmentInput,
  type FindMyAppointmentOutput,
  type FindOpeningsInput,
  type FindOpeningsOutput,
  type LocalDate,
  type OfferedService,
  type OrgTransaction,
  type StaffId,
  type TimeZone,
  type ToolAppointment,
  type ToolSlot,
  VERIFY_CALLER_METHODS,
  type VerifiedContact,
  weekdayOf,
} from '@devresponse/voice-contracts';
import { newId } from '@devresponse/voice-core';
import { emit } from '@devresponse/voice-db';
import { sql } from 'kysely';
import { apptDb, scoped } from './db.ts';
import type { AppointmentDeps } from './deps.ts';
import { ServiceStore } from './services.ts';
import { type AvailabilityRule, bySlotStart, parseSlotId, readRules, type Slot, slotsOn } from './slots.ts';
import { queueStaffEmail } from './staff-emails.ts';
import { addDays, formatMinutes, localDateOf, startOfDay, wallClock } from './time.ts';

/**
 * How many days findOpenings searches without `date_to`, its first day included (10.3 leaves the
 * horizon to the implementation; QUESTIONS.md Q6).
 */
export const SEARCH_HORIZON_DAYS = 60;

export interface PostgresAppointmentServiceOptions {
  deps: AppointmentDeps;
  /** Default SEARCH_HORIZON_DAYS. */
  searchHorizonDays?: number;
}

export type AppointmentRow = {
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
};

export const APPOINTMENT_COLUMNS = [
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
] as const;

/** The statuses that hold a slot and that findMyAppointment lists. */
const LIVE_STATUSES: readonly AppointmentStatus[] = ['requested', 'booked', 'confirmed'];

export class PostgresAppointmentService implements AppointmentService {
  readonly #deps: AppointmentDeps;
  readonly #horizonDays: number;
  readonly #services: ServiceStore;

  constructor(options: PostgresAppointmentServiceOptions) {
    this.#deps = options.deps;
    this.#services = new ServiceStore({ now: () => options.deps.now() });
    this.#horizonDays = options.searchHorizonDays ?? SEARCH_HORIZON_DAYS;
    if (!Number.isInteger(this.#horizonDays) || this.#horizonDays < 1) {
      throw new RangeError('searchHorizonDays is a whole number of days, at least 1');
    }
  }

  async findOpenings(tx: OrgTransaction, ctx: CallContext, input: FindOpeningsInput): Promise<FindOpeningsOutput> {
    requireSameOrg(tx, ctx);
    return scoped(tx, () => this.#findOpenings(tx, input));
  }

  async #findOpenings(tx: OrgTransaction, input: FindOpeningsInput): Promise<FindOpeningsOutput> {
    const service = await this.#bookableService(tx, input.service);
    const timeZone = await orgTimeZone(tx);
    const now = this.#deps.now();
    const today = localDateOf(now, timeZone);
    if (input.date_to !== undefined && input.date_to < today) {
      throw new DomainError('invalid_input', `date_to is before today, ${today}. Search from today on.`);
    }
    let staffIds: Set<StaffId> | null = null;
    if (input.staff !== undefined) {
      staffIds = await staffNamed(tx, input.staff);
      if (staffIds.size === 0) {
        throw new DomainError('not_found', `No staff member is called "${input.staff.trim()}". Search without staff.`);
      }
    }
    let from = input.date_from;
    if (from < today) from = today;
    const to = input.date_to ?? addDays(from, this.#horizonDays - 1);
    if (to < from) return { slots: [] };
    const { closures } = await this.#deps.knowledge().openingHours(tx);
    const rules = await readRules(tx, { from, to, serviceIds: [service.id] });
    const offered: Slot[] = [];
    for (let date = from; date <= to && offered.length < FIND_OPENINGS_MAX_SLOTS; date = addDays(date, 1)) {
      const day = slotsOn(rules, date, { orgId: tx.orgId, timeZone, service, closures })
        .filter((slot) => slot.startsAt.getTime() >= now.getTime())
        .filter((slot) => staffIds === null || (slot.staffId !== null && staffIds.has(slot.staffId)));
      if (day.length === 0) continue;
      const taken = await takenSlots(tx, day);
      for (const slot of day) if (!taken.has(slot.id)) offered.push(slot);
    }
    offered.sort(bySlotStart);
    const shown = offered.slice(0, FIND_OPENINGS_MAX_SLOTS);
    const names = await staffNames(tx, shown);
    return { slots: shown.map((slot) => toolSlot(slot, names)) };
  }

  async bookAppointment(
    tx: OrgTransaction,
    ctx: CallContext,
    input: BookAppointmentInput,
  ): Promise<BookAppointmentOutput> {
    requireSameOrg(tx, ctx);
    if (ctx.direction === 'outbound') {
      throw new DomainError('not_allowed', 'Appointments are not booked on outbound calls.');
    }
    return scoped(tx, () => this.#bookAppointment(tx, ctx, input));
  }

  async #bookAppointment(
    tx: OrgTransaction,
    ctx: CallContext,
    input: BookAppointmentInput,
  ): Promise<BookAppointmentOutput> {
    const service = await this.#bookableService(tx, input.service);
    const phone = bookingPhone(ctx, input);
    const timeZone = await orgTimeZone(tx);
    const slot = await this.#knownSlot(tx, input.slot, service, timeZone);
    const db = apptDb(tx);
    const retry = await db
      .selectFrom('appointments.appointments')
      .select(['id', 'status'])
      .where('org_id', '=', tx.orgId)
      .where('source_module', '=', 'calls')
      .where('source_id', '=', ctx.callId)
      .where('slot_key', '=', slot.id)
      .where('status', '<>', 'cancelled')
      .executeTakeFirst();
    if (retry !== undefined) {
      // A row confirmed since is still booked; only a request still waiting is `requested`.
      const booked = retry.status === 'booked' || retry.status === 'confirmed';
      return { appointment_id: retry.id, status: booked ? 'booked' : 'requested' };
    }
    const now = this.#deps.now();
    if (slot.startsAt.getTime() < now.getTime()) {
      throw new DomainError('not_found', 'That slot has passed. Search again with findOpenings.');
    }
    if (slot.serviceId !== service.id) {
      throw new DomainError(
        'invalid_input',
        'That slot is for another service. Use a slot findOpenings gave for this one.',
      );
    }
    await lockStaffMember(tx, slot.staffId);
    if ((await takenSlots(tx, [slot])).has(slot.id)) throw slotTaken();
    const contact = await this.#deps.contacts().findOrCreate(tx, { phone, name: input.name.trim() });
    const status: AppointmentStatus = service.booking === 'book' && input.mode === 'book' ? 'booked' : 'requested';
    const id = newId('appointment', now.getTime());
    const insert = db
      .insertInto('appointments.appointments')
      .values({
        id,
        org_id: tx.orgId,
        contact_id: contact.id,
        service_id: service.id,
        staff_id: slot.staffId,
        name: input.name.trim(),
        starts_at: slot.startsAt,
        ends_at: slot.endsAt,
        status,
        reminder_call: false,
        source_module: 'calls',
        source_id: ctx.callId,
        slot_key: slot.id,
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc
          .columns(['org_id', 'slot_key'])
          .where('slot_key', 'is not', null)
          .where('status', '<>', 'cancelled')
          .doNothing(),
      )
      .returning(APPOINTMENT_COLUMNS);
    const inserted = await asConflict(db, 'appointments_book', () => insert.executeTakeFirst());
    if (inserted === undefined) throw slotTaken();
    await this.#deps.events().emit(tx, { type: 'appointment.created', data: { appointment_id: id, status } });
    await emitAppointment(tx, 'appointments.appointment.booked.v1', inserted as AppointmentRow);
    await queueStaffEmail(this.#deps.jobs(), tx, ctx.callId);
    return { appointment_id: id, status };
  }

  async findMyAppointment(
    tx: OrgTransaction,
    ctx: CallContext,
    input: FindMyAppointmentInput,
  ): Promise<FindMyAppointmentOutput> {
    requireSameOrg(tx, ctx);
    return scoped(tx, () => this.#findMyAppointment(tx, ctx, input));
  }

  async #findMyAppointment(
    tx: OrgTransaction,
    ctx: CallContext,
    input: FindMyAppointmentInput,
  ): Promise<FindMyAppointmentOutput> {
    const timeZone = await orgTimeZone(tx);
    const today = localDateOf(this.#deps.now(), timeZone);
    const byNameAndDate = input.name !== undefined && input.date !== undefined;
    let query = apptDb(tx)
      .selectFrom('appointments.appointments')
      .select(APPOINTMENT_COLUMNS)
      .where('org_id', '=', tx.orgId)
      .where('status', 'in', [...LIVE_STATUSES])
      .where('starts_at', '>=', startOfDay(today, timeZone));
    if (byNameAndDate) {
      const date = input.date as LocalDate;
      query = query
        .where(sql<string>`lower(btrim(name))`, '=', nameKey(input.name as string))
        .where('starts_at', '>=', startOfDay(date, timeZone))
        .where('starts_at', '<', startOfDay(addDays(date, 1), timeZone));
    }
    if (ctx.direction === 'outbound') {
      const subject = await this.#subjectOf(tx, ctx.taskId);
      if (subject === null) return { appointments: [] };
      query = query.where('id', '=', subject);
    } else if (!byNameAndDate) {
      const caller = ctx.phone === null ? null : await this.#deps.contacts().findByNumber(tx, ctx.phone);
      if (caller === null) return { appointments: [] };
      query = query.where('contact_id', '=', caller.id);
    }
    const rows = (await query.orderBy('starts_at').orderBy('id').execute()) as AppointmentRow[];
    if (rows.length === 0) return { appointments: [] };
    const state = await this.#deps.verification().state(tx, ctx.callId);
    const serviceNames = new Map<string, string>();
    const appointments: ToolAppointment[] = [];
    for (const row of rows) {
      const verified = verifiedOn(state.verified, row.contact_id, ctx.direction);
      let service: string | null = null;
      if (verified) {
        if (!serviceNames.has(row.service_id)) {
          const found = await this.#services.get(tx, row.service_id);
          serviceNames.set(row.service_id, found?.name ?? 'the booked service');
        }
        service = serviceNames.get(row.service_id) ?? null;
      }
      appointments.push(toolAppointment(row, timeZone, service));
    }
    return { appointments };
  }

  async changeAppointment(
    tx: OrgTransaction,
    ctx: CallContext,
    input: ChangeAppointmentInput,
  ): Promise<ChangeAppointmentOutput> {
    requireSameOrg(tx, ctx);
    return scoped(tx, () => this.#changeAppointment(tx, ctx, input));
  }

  async #changeAppointment(
    tx: OrgTransaction,
    ctx: CallContext,
    input: ChangeAppointmentInput,
  ): Promise<ChangeAppointmentOutput> {
    const db = apptDb(tx);
    let reachable = true;
    if (ctx.direction === 'outbound') reachable = (await this.#subjectOf(tx, ctx.taskId)) === input.appointment_id;
    const row = reachable ? await lockedAppointment(tx, input.appointment_id) : null;
    if (row === null) {
      throw new DomainError('not_found', 'No such appointment on this call. Find it with findMyAppointment.');
    }
    const state = await this.#deps.verification().state(tx, ctx.callId);
    if (!verifiedOn(state.verified, row.contact_id, ctx.direction)) {
      throw new DomainError(
        'not_verified',
        ctx.direction === 'inbound'
          ? "Verify the appointment's owner with verifyCaller first, by pin or text_code with its appointment_id."
          : 'Confirm who you are speaking to with verifyCaller and confirm_subject first.',
      );
    }
    const inputKey = JSON.stringify([input.action, input.slot ?? null, input.mode]);
    const retry = await db
      .selectFrom('appointments.tool_changes')
      .select('result')
      .where('org_id', '=', tx.orgId)
      .where('source_module', '=', 'calls')
      .where('source_id', '=', ctx.callId)
      .where('appointment_id', '=', row.id)
      .where('input_key', '=', inputKey)
      .executeTakeFirst();
    // A retry of a change this call made is answered with its result while the appointment still
    // shows that change (review item 25): comparing versions missed retries after any other update
    // of the row, since every update bumps it. A change undone since (moved back, say) is made again.
    if (retry !== undefined && (await this.#stillShows(tx, ctx, row, input, retry.result))) {
      return { result: retry.result as ChangeAppointmentOutput['result'], reason: null };
    }
    const now = this.#deps.now();
    const reason = refusalOf(row, input.action, now);
    if (reason !== null) return { result: 'refused', reason };
    const service = await this.#services.get(tx, row.service_id);
    let slot: Slot | null = null;
    if (input.action === 'reschedule') {
      if (input.slot === undefined)
        throw new DomainError('invalid_input', 'A reschedule needs a slot from findOpenings.');
      slot = await this.#openSlotFor(tx, row, input.slot, service, now);
    } else if (input.slot !== undefined) {
      throw new DomainError('invalid_input', 'Only a reschedule takes a slot.');
    }
    let result: Exclude<ChangeAppointmentOutput['result'], 'refused'>;
    let version = Number(row.version);
    if (changeWaits(service?.booking ?? 'none', input)) {
      const request = await db
        .insertInto('appointments.change_requests')
        .values({
          id: newId('appointmentChangeRequest', now.getTime()),
          org_id: tx.orgId,
          appointment_id: row.id,
          action: input.action,
          slot_id: slot?.id ?? null,
          source_module: 'calls',
          source_id: ctx.callId,
          requested_at: now,
        })
        .returning(['id', 'requested_at'])
        .executeTakeFirstOrThrow();
      await this.#deps.events().emit(tx, {
        type: 'appointment.change_requested',
        data: { appointment_id: row.id, action: input.action, call_id: ctx.callId },
      });
      await emit(tx, {
        type: 'appointments.change.requested.v1',
        aggregateType: 'appointment',
        aggregateId: row.id,
        aggregateVersion: row.version,
        payload: {
          change_request_id: request.id,
          appointment_id: row.id,
          action: input.action,
          slot_id: slot?.id ?? null,
          source_module: 'calls',
          source_id: ctx.callId,
          requested_at: request.requested_at.toISOString(),
        },
      });
      result = 'requested';
    } else {
      result = await this.#apply(tx, row, input.action, slot);
      version = Number(row.version) + 1;
    }
    await db
      .insertInto('appointments.tool_changes')
      .values({
        org_id: tx.orgId,
        source_module: 'calls',
        source_id: ctx.callId,
        appointment_id: row.id,
        input_key: inputKey,
        version: String(version),
        result,
      })
      .onConflict((oc) =>
        oc
          .columns(['org_id', 'source_module', 'source_id', 'appointment_id', 'input_key'])
          .doUpdateSet({ version: String(version), result }),
      )
      .execute();
    // A confirmation leaves nothing for the staff; a move, a cancellation or a request does (10.4).
    if (result !== 'confirmed') await queueStaffEmail(this.#deps.jobs(), tx, ctx.callId);
    return { result, reason: null };
  }

  async get(tx: OrgTransaction, id: AppointmentId): Promise<AppointmentRecord | null> {
    const row = (await scoped(tx, (db) =>
      db
        .selectFrom('appointments.appointments')
        .select(APPOINTMENT_COLUMNS)
        .where('org_id', '=', tx.orgId)
        .where('id', '=', id)
        .executeTakeFirst(),
    )) as AppointmentRow | undefined;
    return row === undefined ? null : toRecord(row);
  }

  async changeRequests(tx: OrgTransaction, id: AppointmentId): Promise<AppointmentChangeRequest[]> {
    return scoped(tx, () => changeRequestsOf(tx, id));
  }

  /** Whether the appointment still shows the change this call made with the same input. */
  async #stillShows(
    tx: OrgTransaction,
    ctx: CallContext,
    row: AppointmentRow,
    input: ChangeAppointmentInput,
    result: string,
  ): Promise<boolean> {
    switch (result) {
      case 'cancelled':
        return row.status === 'cancelled';
      case 'confirmed':
        return row.status === 'confirmed';
      case 'rescheduled':
        return row.status !== 'cancelled' && input.slot !== undefined && row.slot_key === input.slot;
      case 'requested': {
        let waiting = apptDb(tx)
          .selectFrom('appointments.change_requests')
          .select('id')
          .where('org_id', '=', tx.orgId)
          .where('appointment_id', '=', row.id)
          .where('source_module', '=', 'calls')
          .where('source_id', '=', ctx.callId)
          .where('action', '=', input.action)
          .where('handled_at', 'is', null);
        waiting =
          input.slot === undefined ? waiting.where('slot_id', 'is', null) : waiting.where('slot_id', '=', input.slot);
        return (await waiting.executeTakeFirst()) !== undefined;
      }
      default:
        return false;
    }
  }

  /** Makes the change at once and answers its result (10.3 changeAppointment; Q137). */
  async #apply(
    tx: OrgTransaction,
    row: AppointmentRow,
    action: ChangeAppointmentInput['action'],
    slot: Slot | null,
  ): Promise<'cancelled' | 'rescheduled' | 'confirmed'> {
    const db = apptDb(tx);
    const base = db
      .updateTable('appointments.appointments')
      .where('org_id', '=', tx.orgId)
      .where('id', '=', row.id)
      .returning(APPOINTMENT_COLUMNS);
    const now = this.#deps.now();
    if (action === 'confirm') {
      const changed = await base.set({ status: 'confirmed', updated_at: now }).executeTakeFirstOrThrow();
      await this.#emit(tx, 'appointment.changed', row.id, 'confirmed');
      await emitAppointment(tx, 'appointments.appointment.updated.v1', changed as AppointmentRow);
      return 'confirmed';
    }
    if (action === 'cancel' || slot === null) {
      await base.set({ status: 'cancelled', slot_key: null, updated_at: now }).executeTakeFirstOrThrow();
      // The sink's appointment.cancelled is appointments.appointment.cancelled.v1 in the outbox.
      await this.#emit(tx, 'appointment.cancelled', row.id, 'cancelled');
      return 'cancelled';
    }
    const status: AppointmentStatus = row.status === 'confirmed' ? 'booked' : (row.status as AppointmentStatus);
    const moved = (await asConflict(db, 'appointments_reschedule', () =>
      base
        .set({
          starts_at: slot.startsAt,
          ends_at: slot.endsAt,
          staff_id: slot.staffId,
          slot_key: slot.id,
          status,
          updated_at: now,
        })
        .executeTakeFirstOrThrow(),
    )) as AppointmentRow;
    await this.#emit(tx, 'appointment.changed', row.id, status);
    await emitAppointment(tx, 'appointments.appointment.updated.v1', moved);
    return 'rescheduled';
  }

  async #emit(
    tx: OrgTransaction,
    type: 'appointment.changed' | 'appointment.cancelled',
    id: AppointmentId,
    status: AppointmentStatus,
  ): Promise<void> {
    await this.#deps.events().emit(tx, { type, data: { appointment_id: id, status } });
  }

  /**
   * The `service` of findOpenings and bookAppointment, by ID or by a name only one service has
   * (ServiceStore.find), bookable by phone.
   */
  async #bookableService(tx: OrgTransaction, ref: string): Promise<OfferedService> {
    const service = await this.#services.find(tx, ref);
    if (service === null) {
      throw new DomainError(
        'not_found',
        `No service matches "${ref.trim()}". Check getServices for the services offered.`,
      );
    }
    if (service.booking === 'none') {
      throw new DomainError(
        'not_allowed',
        `${service.name} can't be booked by phone. Offer to take a message instead.`,
      );
    }
    return service;
  }

  /**
   * The slot a slot ID names, while a rule still makes it on a day no closure covers: of `service`,
   * or of another service whose own rules make it (so a slot of another service is told apart from
   * an unknown one). `not_found` otherwise.
   */
  async #knownSlot(
    tx: OrgTransaction,
    id: string,
    service: Pick<OfferedService, 'id' | 'durationMinutes'>,
    timeZone: TimeZone,
  ): Promise<Slot> {
    const unknown = new DomainError('not_found', 'No such slot. Search again with findOpenings.');
    const named = parseSlotId(id);
    if (named === null) throw unknown;
    const rules = await readRules(tx, { from: named.date, to: named.date, serviceIds: 'all' });
    const { closures } = await this.#deps.knowledge().openingHours(tx);
    const candidates = new Map<string, Pick<OfferedService, 'id' | 'durationMinutes'>>([[service.id, service]]);
    for (const serviceId of serviceIdsOf(rules)) {
      if (candidates.has(serviceId)) continue;
      const other = await this.#services.get(tx, serviceId);
      if (other !== null) candidates.set(serviceId, other);
    }
    for (const candidate of candidates.values()) {
      const slot = slotsOn(rules, named.date, { orgId: tx.orgId, timeZone, service: candidate, closures }).find(
        (made) => made.id === id,
      );
      if (slot !== undefined) return slot;
    }
    throw unknown;
  }

  /** The slot a reschedule moves to, or the refusal the interface names. */
  async #openSlotFor(
    tx: OrgTransaction,
    row: AppointmentRow,
    id: string,
    service: OfferedService | null,
    now: Date,
  ): Promise<Slot> {
    const timeZone = await orgTimeZone(tx);
    const own = service ?? { id: row.service_id, durationMinutes: null };
    const slot = await this.#knownSlot(tx, id, own, timeZone);
    if (slot.startsAt.getTime() < now.getTime()) {
      throw new DomainError('not_found', 'No such slot, or it has passed. Search again with findOpenings.');
    }
    if (slot.serviceId !== row.service_id) {
      throw new DomainError('invalid_input', "That slot is for another service than the appointment's.");
    }
    await lockStaffMember(tx, slot.staffId);
    if ((await takenSlots(tx, [slot], row.id)).has(slot.id)) throw slotTaken();
    return slot;
  }

  /** An outbound call's subject appointment (TaskService.get(ctx.taskId); OUT-6), or null. */
  async #subjectOf(tx: OrgTransaction, taskId: string): Promise<AppointmentId | null> {
    const task = await this.#deps.tasks().get(tx, taskId);
    return task?.subject?.kind === 'appointment' ? task.subject.id : null;
  }
}

/** The changes callers asked for on the appointment, oldest first (AppointmentService.changeRequests; Q241). */
export async function changeRequestsOf(tx: OrgTransaction, id: AppointmentId): Promise<AppointmentChangeRequest[]> {
  const rows = await apptDb(tx)
    .selectFrom('appointments.change_requests')
    .select(['id', 'appointment_id', 'action', 'slot_id', 'source_module', 'source_id', 'requested_at'])
    .where('org_id', '=', tx.orgId)
    .where('appointment_id', '=', id)
    .orderBy('requested_at')
    .orderBy('seq')
    .execute();
  return rows.map((row) => ({
    id: row.id,
    appointmentId: row.appointment_id,
    action: row.action as AppointmentChangeRequest['action'],
    slotId: row.slot_id,
    // Changes wait for the staff only from calls today (changeAppointment), so the source is a call.
    callId: row.source_id,
    requestedAt: new Date(row.requested_at),
  }));
}

/** A CallContext naming another organization is the caller's bug, never a refusal (contracts Q24). */
export function requireSameOrg(tx: OrgTransaction, ctx: CallContext): void {
  if (ctx.orgId !== tx.orgId) {
    throw new Error(`the call context names organization ${ctx.orgId}, but the transaction runs as ${tx.orgId}`);
  }
}

/** The organization's time zone (8 `orgs.timezone`; Q22). */
export async function orgTimeZone(tx: OrgTransaction): Promise<TimeZone> {
  const row = await apptDb(tx).selectFrom('core.orgs').select('timezone').where('id', '=', tx.orgId).executeTakeFirst();
  if (row === undefined) throw new DomainError('not_found', 'Voice is not enabled for this organization.');
  return row.timezone;
}

/** Names compared as the tools compare them: ignoring case and surrounding spaces. */
export function nameKey(name: string): string {
  return name.trim().toLowerCase();
}

/** The staff members called `name`, ignoring case and surrounding spaces. */
async function staffNamed(tx: OrgTransaction, name: string): Promise<Set<StaffId>> {
  const rows = await apptDb(tx)
    .selectFrom('core.staff')
    .select('id')
    .where('org_id', '=', tx.orgId)
    .where('deleted_at', 'is', null)
    .where(sql<string>`lower(btrim(name))`, '=', nameKey(name))
    .execute();
  return new Set(rows.map((row) => row.id));
}

async function staffNames(tx: OrgTransaction, slots: readonly Slot[]): Promise<Map<StaffId, string>> {
  const ids = [...new Set(slots.flatMap((slot) => (slot.staffId === null ? [] : [slot.staffId])))];
  if (ids.length === 0) return new Map();
  const rows = await apptDb(tx)
    .selectFrom('core.staff')
    .select(['id', 'name'])
    .where('org_id', '=', tx.orgId)
    .where('id', 'in', ids)
    .execute();
  return new Map(rows.map((row) => [row.id, row.name]));
}

/**
 * The slots among `slots` that are taken: held by a live appointment (`slot_key`), or overlapping a
 * live appointment of the slot's staff member, or, for a slot with nobody named, a live appointment
 * with nobody named (QUESTIONS.md Q9a). `except` is an appointment to leave out, the one a
 * reschedule moves.
 */
async function takenSlots(tx: OrgTransaction, slots: readonly Slot[], except?: AppointmentId): Promise<Set<string>> {
  if (slots.length === 0) return new Set();
  const db = apptDb(tx);
  let held = db
    .selectFrom('appointments.appointments')
    .select('slot_key')
    .where('org_id', '=', tx.orgId)
    .where('status', '<>', 'cancelled')
    .where(
      'slot_key',
      'in',
      slots.map((slot) => slot.id),
    );
  if (except !== undefined) held = held.where('id', '<>', except);
  const taken = new Set((await held.execute()).flatMap((row) => (row.slot_key === null ? [] : [row.slot_key])));
  const staffIds = [...new Set(slots.flatMap((slot) => (slot.staffId === null ? [] : [slot.staffId])))];
  const unstaffed = slots.some((slot) => slot.staffId === null);
  const earliest = new Date(Math.min(...slots.map((slot) => slot.startsAt.getTime())));
  const latest = new Date(Math.max(...slots.map((slot) => slot.endsAt.getTime())));
  let busy = db
    .selectFrom('appointments.appointments')
    .select(['staff_id', 'starts_at', 'ends_at'])
    .where('org_id', '=', tx.orgId)
    .where('status', '<>', 'cancelled')
    .where((eb) =>
      eb.or([
        ...(staffIds.length > 0 ? [eb('staff_id', 'in', staffIds)] : []),
        ...(unstaffed ? [eb('staff_id', 'is', null)] : []),
      ]),
    )
    .where('starts_at', '<', latest)
    .where('ends_at', '>', earliest);
  if (except !== undefined) busy = busy.where('id', '<>', except);
  for (const row of await busy.execute()) {
    for (const slot of slots) {
      if (
        slot.staffId === row.staff_id &&
        slot.startsAt.getTime() < new Date(row.ends_at).getTime() &&
        new Date(row.starts_at).getTime() < slot.endsAt.getTime()
      ) {
        taken.add(slot.id);
      }
    }
  }
  return taken;
}

/**
 * Takes the transaction lock of the organization's staff member, so bookings that would overlap for
 * one person are decided one after the other; the lock ends with the transaction. With nobody named
 * (null) it is the organization's lock for appointments with nobody named (QUESTIONS.md Q9a).
 */
export async function lockStaffMember(tx: OrgTransaction, staffId: StaffId | null): Promise<void> {
  const resource = staffId === null ? 'unstaffed' : `staff:${staffId}`;
  await sql`select pg_advisory_xact_lock(hashtextextended(${`appointments:${tx.orgId}:${resource}`}, 0))`.execute(
    apptDb(tx),
  );
}

/** The appointment, locked for the change; null when it doesn't exist. */
async function lockedAppointment(tx: OrgTransaction, id: AppointmentId): Promise<AppointmentRow | null> {
  const row = await apptDb(tx)
    .selectFrom('appointments.appointments')
    .select(APPOINTMENT_COLUMNS)
    .where('org_id', '=', tx.orgId)
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
  return (row as AppointmentRow | undefined) ?? null;
}

function serviceIdsOf(rules: readonly AvailabilityRule[]): string[] {
  return [...new Set(rules.flatMap((rule) => (rule.serviceId === null ? [] : [rule.serviceId])))];
}

function slotTaken(): DomainError {
  return new DomainError('conflict', 'That slot was just taken. Search again with findOpenings.');
}

/** A unique (23505) or exclusion (23P01) violation: the slot or the time is taken. */
export function isTakenViolation(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return code === '23505' || code === '23P01';
}

/**
 * Runs one write under a savepoint, so a unique or exclusion violation leaves the transaction usable
 * and answers `conflict` (slotTaken) instead.
 */
async function asConflict<T>(db: ReturnType<typeof apptDb>, name: string, work: () => Promise<T>): Promise<T> {
  await sql.raw(`savepoint ${name}`).execute(db);
  try {
    const result = await work();
    await sql.raw(`release savepoint ${name}`).execute(db);
    return result;
  } catch (error) {
    await sql.raw(`rollback to savepoint ${name}`).execute(db);
    if (isTakenViolation(error)) throw slotTaken();
    throw error;
  }
}

/**
 * The number a booking goes under: the caller's, or, when theirs is withheld, the one they gave
 * (`phone`; review item 26).
 */
function bookingPhone(ctx: CallContext, input: BookAppointmentInput): E164 {
  if (ctx.phone === null) {
    if (input.phone === undefined) {
      throw new DomainError(
        'invalid_input',
        "The caller's number is withheld. Ask for the number to book under, read it back, and pass it as phone.",
      );
    }
    return input.phone;
  }
  if (input.phone !== undefined) {
    throw new DomainError(
      'invalid_input',
      "The caller's number is known, so leave phone out: the booking goes under the number they are calling from.",
    );
  }
  return ctx.phone;
}

/** Whether the contact was verified on the call by a method its direction accepts (IN-5, OUT-6; Q21). */
export function verifiedOn(
  verified: readonly VerifiedContact[],
  contactId: ContactId,
  direction: CallContext['direction'],
): boolean {
  return verified.some(
    (entry) => entry.contactId === contactId && VERIFY_CALLER_METHODS[direction].includes(entry.method),
  );
}

/** Why the appointment can't take the change as it stands (`refused`), or null. */
function refusalOf(row: AppointmentRow, action: ChangeAppointmentInput['action'], now: Date): string | null {
  if (row.status === 'cancelled') return 'This appointment was cancelled, so it can no longer be changed.';
  if (new Date(row.starts_at).getTime() < now.getTime()) {
    return 'This appointment has already passed, so it can no longer be changed.';
  }
  if (action === 'confirm' && row.status === 'requested') {
    return 'This appointment is still waiting for the organization to confirm it, so it can only be confirmed once they have.';
  }
  return null;
}

/**
 * Whether a change waits for the organization: `mode` request, a service not booked by phone, and,
 * on a service whose bookings the organization approves, a new time only (review item 27).
 */
function changeWaits(booking: OfferedService['booking'], input: ChangeAppointmentInput): boolean {
  if (input.mode === 'request' || booking === 'none') return true;
  return booking === 'request' && input.action === 'reschedule';
}

function toolSlot(slot: Slot, staff: Map<StaffId, string>): ToolSlot {
  return {
    id: slot.id,
    date: slot.date,
    weekday: weekdayOf(slot.date),
    start_time: formatMinutes(slot.start),
    end_time: formatMinutes(slot.end),
    staff_name: slot.staffId === null ? null : (staff.get(slot.staffId) ?? null),
  };
}

/** The name's initials, such as `J. D.` for Jane Doe (10.3 `name_masked`). */
export function initialsOf(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .map((word) => `${(Array.from(word)[0] ?? '').toUpperCase()}.`)
    .join(' ');
}

function toolAppointment(row: AppointmentRow, timeZone: TimeZone, service: string | null): ToolAppointment {
  const wall = wallClock(new Date(row.starts_at), timeZone);
  const status = row.status as ToolAppointment['status'];
  return {
    id: row.id,
    service,
    date: wall.date,
    weekday: weekdayOf(wall.date),
    time: service === null ? null : wall.time,
    name_masked: service === null ? initialsOf(row.name) : row.name,
    status,
  };
}

export function toRecord(row: AppointmentRow): AppointmentRecord {
  return {
    id: row.id,
    contactId: row.contact_id,
    serviceId: row.service_id,
    staffId: row.staff_id,
    name: row.name,
    startsAt: new Date(row.starts_at),
    endsAt: new Date(row.ends_at),
    status: AppointmentStatusSchema.parse(row.status),
    reminderCall: row.reminder_call,
    createdAt: new Date(row.created_at),
  };
}

/**
 * `appointments.appointment.booked.v1` or `.updated.v1` (baseline header): the appointment as it is
 * now, with the row's version, so a consumer can drop an older event.
 */
export async function emitAppointment(
  tx: OrgTransaction,
  type: 'appointments.appointment.booked.v1' | 'appointments.appointment.updated.v1',
  row: AppointmentRow,
): Promise<void> {
  await emit(tx, {
    type,
    aggregateType: 'appointment',
    aggregateId: row.id,
    aggregateVersion: row.version,
    payload: {
      appointment_id: row.id,
      status: row.status,
      contact_id: row.contact_id,
      service_id: row.service_id,
      staff_id: row.staff_id,
      name: row.name,
      starts_at: new Date(row.starts_at).toISOString(),
      ends_at: new Date(row.ends_at).toISOString(),
      reminder_call: row.reminder_call,
      source_module: row.source_module,
      source_id: row.source_id,
    },
  });
}

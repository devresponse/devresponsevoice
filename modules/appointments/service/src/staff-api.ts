// `/v1/staff` and `/v1/availability-rules` (design 10.4 "Staff and availability"; briefs
// QUESTIONS.md Q17) as the API answers them, over availability.ts. Lists run in creation order, so a
// page never skips or repeats a row added while paging. Each function runs in the organization's
// transaction it is given, inside `scoped(tx, …)` (db.ts). Staff are `core.staff`, read directly and
// locked or written as core (core-staff.ts).

import { ApiProblem, fieldError } from '@devresponse/voice-api-kit';
import {
  DomainError,
  type OrgTransaction,
  type ServiceId,
  type StaffId,
  type Weekday,
} from '@devresponse/voice-contracts';
import { sql } from 'kysely';
import { type AvailabilityRuleInput, addAvailabilityRule, updateAvailabilityRule } from './availability.ts';
import { lockCoreStaff } from './core-staff.ts';
import { apptDb } from './db.ts';
import type { AppointmentDeps } from './deps.ts';
import { ServiceStore } from './services.ts';

/** Where a page ends: the row's `created_at` to the microsecond, and its ID. */
export interface CreatedPosition {
  createdAt: string;
  id: string;
}

const POSITION = sql<string>`to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const POSITION_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

/**
 * Whether a decoded cursor position is one these lists wrote: the shape, and a date and time the
 * calendar has, so Postgres never sees one it refuses (2026-02-30, 25:00).
 */
export function isCreatedPosition(createdAt: unknown, id: unknown): boolean {
  if (typeof createdAt !== 'string' || !POSITION_PATTERN.test(createdAt) || typeof id !== 'string') return false;
  const millis = new Date(`${createdAt.slice(0, 23)}Z`);
  return !Number.isNaN(millis.getTime()) && millis.toISOString().slice(0, 23) === createdAt.slice(0, 23);
}

function stamps(row: { created_at: Date; updated_at: Date }) {
  return { created_at: row.created_at.toISOString(), updated_at: row.updated_at.toISOString() };
}

// Staff ----------------------------------------------------------------------------------------------

export interface StaffJson {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
}

export async function listStaffPage(
  tx: OrgTransaction,
  query: { limit: number; after?: CreatedPosition },
): Promise<{ items: StaffJson[]; next: CreatedPosition | null }> {
  let select = apptDb(tx)
    .selectFrom('core.staff')
    .select(['id', 'name', 'created_at', 'updated_at'])
    .select(POSITION.as('position'))
    .where('org_id', '=', tx.orgId)
    .where('deleted_at', 'is', null);
  const after = query.after;
  if (after !== undefined) {
    select = select.where(sql<boolean>`(created_at, id) > (${after.createdAt}::timestamptz, ${after.id})`);
  }
  const rows = await select
    .orderBy('created_at')
    .orderBy('id')
    .limit(query.limit + 1)
    .execute();
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => ({ id: row.id, name: row.name, ...stamps(row) })),
    next: rows.length > query.limit && last !== undefined ? { createdAt: last.position, id: last.id } : null,
  };
}

/** The staff member, or `not_found`; `lock` takes the row for a change. */
export async function requireStaff(tx: OrgTransaction, id: string, lock = false): Promise<StaffJson> {
  // Only core may lock its rows (FOR UPDATE needs the right to update them).
  if (lock) await lockCoreStaff(tx, id as StaffId);
  const row = await apptDb(tx)
    .selectFrom('core.staff')
    .select(['id', 'name', 'created_at', 'updated_at'])
    .where('org_id', '=', tx.orgId)
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (row === undefined) throw new DomainError('not_found', 'There is no such staff member.');
  return { id: row.id, name: row.name, ...stamps(row) };
}

// Availability rules ---------------------------------------------------------------------------------

const DAYS: readonly Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export interface AvailabilityRuleJson {
  id: string;
  staff_id: string | null;
  service_id: string | null;
  day: Weekday;
  starts: string;
  ends: string;
  valid_from: string | null;
  valid_to: string | null;
  slot_minutes: number | null;
  created_at: string;
  updated_at: string;
}

/** A rule's fields as the API writes them (`AvailabilityRuleCreate`). */
export interface AvailabilityRuleBody {
  staff_id?: string | null | undefined;
  service_id?: string | null | undefined;
  day: Weekday;
  starts: string;
  ends: string;
  valid_from?: string | null | undefined;
  valid_to?: string | null | undefined;
  slot_minutes?: number | null | undefined;
}

function ruleSelect(tx: OrgTransaction) {
  return apptDb(tx)
    .selectFrom('appointments.availability_rules')
    .select(['id', 'staff_id', 'service_id', 'weekday', 'start_time', 'end_time', 'slot_minutes'])
    .select(['created_at', 'updated_at'])
    .select(sql<string | null>`valid_from::text`.as('valid_from_text'))
    .select(sql<string | null>`valid_to::text`.as('valid_to_text'))
    .select(POSITION.as('position'))
    .where('org_id', '=', tx.orgId);
}

type RuleRow = Awaited<ReturnType<ReturnType<typeof ruleSelect>['executeTakeFirstOrThrow']>>;

/** The API writes midnight at the end of the day as 00:00; the rule keeps it as 24:00. */
function ruleJson(row: RuleRow): AvailabilityRuleJson {
  const ends = row.end_time.slice(0, 5);
  return {
    id: row.id,
    staff_id: row.staff_id,
    service_id: row.service_id,
    day: DAYS[row.weekday] ?? 'sun',
    starts: row.start_time.slice(0, 5),
    ends: ends === '24:00' ? '00:00' : ends,
    valid_from: row.valid_from_text,
    valid_to: row.valid_to_text,
    slot_minutes: row.slot_minutes,
    ...stamps(row),
  };
}

export async function listRulePage(
  tx: OrgTransaction,
  query: { limit: number; after?: CreatedPosition },
): Promise<{ items: AvailabilityRuleJson[]; next: CreatedPosition | null }> {
  let select = ruleSelect(tx);
  const after = query.after;
  if (after !== undefined) {
    select = select.where(sql<boolean>`(created_at, id) > (${after.createdAt}::timestamptz, ${after.id})`);
  }
  const rows = await select
    .orderBy('created_at')
    .orderBy('id')
    .limit(query.limit + 1)
    .execute();
  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];
  return {
    items: page.map(ruleJson),
    next: rows.length > query.limit && last !== undefined ? { createdAt: last.position, id: last.id } : null,
  };
}

/** The rule, or `not_found`; `lock` takes the row for a change. */
export async function requireRule(tx: OrgTransaction, id: string, lock = false): Promise<AvailabilityRuleJson> {
  let select = ruleSelect(tx).where('id', '=', id);
  if (lock) select = select.forUpdate();
  const row = await select.executeTakeFirst();
  if (row === undefined) throw new DomainError('not_found', 'There is no such availability rule.');
  return ruleJson(row);
}

/** The API's fields as a rule: day to weekday, and an `ends` of 00:00 to 24:00. */
function ruleInput(body: AvailabilityRuleBody): AvailabilityRuleInput {
  return {
    staffId: (body.staff_id ?? null) as StaffId | null,
    serviceId: (body.service_id ?? null) as ServiceId | null,
    weekday: DAYS.indexOf(body.day),
    start: body.starts,
    end: body.ends === '00:00' ? '24:00' : body.ends,
    validFrom: body.valid_from ?? null,
    validTo: body.valid_to ?? null,
    slotMinutes: body.slot_minutes ?? null,
  };
}

/**
 * Refuses a staff member or service that isn't this organization's, as a 422 on the field
 * (QUESTIONS.md Q20): the path names a rule, so a 404 would say the rule is missing.
 */
async function checkReferences(tx: OrgTransaction, deps: AppointmentDeps, body: AvailabilityRuleBody): Promise<void> {
  if (body.staff_id !== undefined && body.staff_id !== null) {
    const found = await apptDb(tx)
      .selectFrom('core.staff')
      .select('id')
      .where('org_id', '=', tx.orgId)
      .where('id', '=', body.staff_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (found === undefined) throw unknownReference('staff_id', 'There is no such staff member.');
  }
  if (body.service_id !== undefined && body.service_id !== null) {
    // Only a service with exactly this ID counts.
    const service = await new ServiceStore({ now: deps.now }).get(tx, body.service_id);
    if (service === null) {
      throw unknownReference('service_id', 'There is no such service.');
    }
  }
}

/** availability.ts's field names, as the API writes them. */
const API_FIELDS: Record<string, string> = {
  weekday: 'day',
  start: 'starts',
  end: 'ends',
  validFrom: 'valid_from',
  validTo: 'valid_to',
  slotMinutes: 'slot_minutes',
};

/** A refused rule as the 422 it is, naming the API's field. */
async function inApiTerms<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof DomainError) || error.code !== 'invalid_input') throw error;
    const field = Object.keys(API_FIELDS).find((key) => error.message.startsWith(`${key} `));
    const detail = error.message.replace(
      /\b(weekday|start|end|validFrom|validTo|slotMinutes)\b/g,
      (word) => API_FIELDS[word] ?? word,
    );
    throw new ApiProblem('invalid_input', {
      detail,
      ...(field === undefined ? {} : { errors: [fieldError('body', [API_FIELDS[field] ?? field], detail)] }),
    });
  }
}

function unknownReference(field: string, detail: string): ApiProblem {
  return new ApiProblem('invalid_input', { detail, errors: [fieldError('body', [field], detail)] });
}

/** Adds a rule (`POST /v1/availability-rules`). Answers it. */
export async function createRule(
  tx: OrgTransaction,
  deps: AppointmentDeps,
  body: AvailabilityRuleBody,
  now: Date,
): Promise<AvailabilityRuleJson> {
  await checkReferences(tx, deps, body);
  const id = await inApiTerms(() => addAvailabilityRule(tx, ruleInput(body), now));
  return requireRule(tx, id);
}

/** Changes a rule (`PATCH`): the fields given over the current ones, checked as a new rule is. */
export async function patchRule(
  tx: OrgTransaction,
  deps: AppointmentDeps,
  current: AvailabilityRuleJson,
  patch: Partial<AvailabilityRuleBody>,
): Promise<AvailabilityRuleJson> {
  const merged: AvailabilityRuleBody = {
    staff_id: patch.staff_id === undefined ? current.staff_id : patch.staff_id,
    service_id: patch.service_id === undefined ? current.service_id : patch.service_id,
    day: patch.day ?? current.day,
    starts: patch.starts ?? current.starts,
    ends: patch.ends ?? current.ends,
    valid_from: patch.valid_from === undefined ? current.valid_from : patch.valid_from,
    valid_to: patch.valid_to === undefined ? current.valid_to : patch.valid_to,
    slot_minutes: patch.slot_minutes === undefined ? current.slot_minutes : patch.slot_minutes,
  };
  // Only a reference the patch names is checked: a rule keeps a service that was since removed.
  await checkReferences(tx, deps, {
    ...merged,
    staff_id: patch.staff_id === undefined ? null : patch.staff_id,
    service_id: patch.service_id === undefined ? null : patch.service_id,
  });
  await inApiTerms(() => updateAvailabilityRule(tx, current.id, ruleInput(merged)));
  return requireRule(tx, current.id);
}

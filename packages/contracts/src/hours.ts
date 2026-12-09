// Opening hours and wall-clock time in a zone: the one reading of OrgOpeningInterval and OrgClosure
// (domains/knowledge.ts; QUESTIONS.md Q22, Q153, Q263). Every package that asks whether an
// organization is open applies it, so no two can disagree on any instant: getOrgHours' `open_now`
// (W1-KNOW), mayCall's window (11.2 step 5; `referenceMayCall`, then W2-RULES), call setup's hours
// line (6.2; W1-SETUP) and the dialer (W2-DIAL). Each end of an interval is one instant: a time the
// clocks repeat is its first pass, and a time they skip moves later by the gap. A closure's days have
// no hours. Time zones come from the runtime's IANA data (Intl); CI, the image and local runs give
// both runtimes the same release (toolchain/ci/README.md, "Time zone data").

import type { LocalDate, TimeZone } from './common.ts';
import type { OrgOpeningHours } from './domains/knowledge.ts';
import { weekdayOf } from './tools.ts';

const SECOND_MS = 1_000;
const DAY_MS = 86_400_000;

/**
 * How far ahead `referenceOpeningAt` looks for the next opening, in days: two weeks covers any weekly
 * pattern with a holiday in it (Q263).
 */
export const OPENING_LOOK_AHEAD_DAYS = 15;

/** The instants from `start` up to, not including, `end`, in milliseconds since the epoch. */
export type InstantSpan = readonly [start: number, end: number];

/** Where an organization stands at an instant (6.2: call setup tells the agent). */
export interface OpeningAt {
  open: boolean;
  /** When it next opens: null when it is open, or when it doesn't open within OPENING_LOOK_AHEAD_DAYS. */
  nextOpening: Date | null;
}

/**
 * Whether the organization is open at the instant. FakeKnowledgeService answers getOrgHours'
 * `open_now` with it and `referenceMayCall` reads its window with it, so the reference implementations
 * can't disagree either.
 */
export function referenceOpenAt(hours: OrgOpeningHours, at: Date): boolean {
  const instant = at.getTime();
  return referenceOpenSpans(hours, instant, instant + 1).length > 0;
}

/** Whether the organization is open at the instant, and when it isn't, when it next opens (Q263). */
export function referenceOpeningAt(hours: OrgOpeningHours, at: Date): OpeningAt {
  const instant = at.getTime();
  const [first] = referenceOpenSpans(hours, instant, instant + OPENING_LOOK_AHEAD_DAYS * DAY_MS);
  if (first === undefined) return { open: false, nextOpening: null };
  if (first[0] <= instant) return { open: true, nextOpening: null };
  return { open: false, nextOpening: new Date(first[0]) };
}

/** The instants within [from, to) the organization is open: merged and in order. */
export function referenceOpenSpans(hours: OrgOpeningHours, from: number, to: number): InstantSpan[] {
  return zonedDailySpans(hours.timeZone, from, to, (date) => {
    if (hours.closures.some((closure) => closure.startDate <= date && date <= closure.endDate)) return [];
    const day = weekdayOf(date);
    return hours.weekly
      .filter((interval) => interval.day === day)
      .map((interval) => [interval.opens, interval.closes] as const);
  });
}

/**
 * The instants within [from, to) that each local date's wall-clock spans cover in a zone: merged and
 * in order. `daily` gives a date's spans as times of day, `HH:MM`, each from its start up to its end,
 * with `24:00` for the end of the day. A span runs from its start's instant to its end's
 * (`zonedInstant`), so on a day the clocks change it is as long as it really is.
 */
export function zonedDailySpans(
  zone: TimeZone,
  from: number,
  to: number,
  daily: (date: LocalDate) => ReadonlyArray<readonly [start: string, end: string]>,
): InstantSpan[] {
  const spans: Array<[number, number]> = [];
  const last = localDateAt(to, zone);
  for (let date = addLocalDays(localDateAt(from, zone), -1); date <= last; date = addLocalDays(date, 1)) {
    for (const [start, end] of daily(date)) {
      const s = Math.max(zonedInstant(date, start, zone), from);
      const e = Math.min(zonedInstant(date, end, zone), to);
      if (s < e) spans.push([s, e]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of spans) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

const wallClockFormats = new Map<TimeZone, Intl.DateTimeFormat>();

function wallClockFormat(zone: TimeZone): Intl.DateTimeFormat {
  let format = wallClockFormats.get(zone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    wallClockFormats.set(zone, format);
  }
  return format;
}

/**
 * What a clock in the zone reads at the instant, in whole seconds, written as if it were UTC: the
 * date and time of `new Date(wallClockMs(instant, zone)).toISOString()` are the local ones.
 */
export function wallClockMs(instant: number, zone: TimeZone): number {
  const fields = new Map<string, number>();
  for (const part of wallClockFormat(zone).formatToParts(new Date(instant))) {
    if (part.type !== 'literal') fields.set(part.type, Number(part.value));
  }
  const field = (name: string): number => fields.get(name) ?? 0;
  return Date.UTC(field('year'), field('month') - 1, field('day'), field('hour'), field('minute'), field('second'));
}

function offsetMsAt(instant: number, zone: TimeZone): number {
  const whole = Math.floor(instant / SECOND_MS) * SECOND_MS;
  return wallClockMs(whole, zone) - whole;
}

/** A local date and time of day as if it were UTC; `24:00` is the next day's midnight. */
function wallMsFromParts(date: LocalDate, time: string): number {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  return Date.UTC(year, month - 1, day, hour, minute);
}

/**
 * The instant a clock in the zone reads the date and time of day (`HH:MM`, `24:00` for the end of the
 * day): the earlier one when the clocks go back and the time happens twice, and the time moved later
 * by the gap when the clocks skip it.
 */
export function zonedInstant(date: LocalDate, time: string, zone: TimeZone): number {
  const wall = wallMsFromParts(date, time);
  const offsets = new Set([wall - DAY_MS, wall, wall + DAY_MS].map((probe) => offsetMsAt(probe, zone)));
  const instants = [...offsets]
    .map((offset) => wall - offset)
    .filter((instant) => wallClockMs(instant, zone) === wall)
    .sort((a, b) => a - b);
  return instants[0] ?? wall - offsetMsAt(wall - DAY_MS, zone);
}

/** The local date in the zone at the instant. */
export function localDateAt(instant: number, zone: TimeZone): LocalDate {
  return new Date(wallClockMs(instant, zone)).toISOString().slice(0, 10);
}

/** The date `days` after a local date, or before it when `days` is negative. */
export function addLocalDays(date: LocalDate, days: number): LocalDate {
  return new Date(wallMsFromParts(date, '00:00') + days * DAY_MS).toISOString().slice(0, 10);
}

// Opening hours by the organization's wall clock (10.3 getOrgHours; contracts OrgOpeningInterval,
// OrgClosure; contracts QUESTIONS.md Q22, Q121, Q153, Q154). Each end of an interval is one instant:
// a time the clocks repeat is its first pass, and a time they skip is moved later by the jump. The
// organization is open for the whole span between the two ends, and never on a day a closure covers.
// This is the reading mayCall's window applies (contracts `referenceOpenAt`), so the two agree on
// every instant.

import {
  type LocalDate,
  type LocalTime,
  type OrgClosure,
  type OrgOpeningHours,
  type OrgOpeningInterval,
  type TimeZone,
  type Weekday,
  weekdayOf,
} from '@devresponse/voice-contracts';

const DAY_MS = 86_400_000;

/** The organization's wall clock at one instant (contracts QUESTIONS.md Q22). */
export interface WallClock {
  date: LocalDate;
  /** HH:MM, seconds dropped. */
  time: LocalTime;
  weekday: Weekday;
}

const formats = new Map<TimeZone, Intl.DateTimeFormat>();

function format(zone: TimeZone): Intl.DateTimeFormat {
  let found = formats.get(zone);
  if (found === undefined) {
    found = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formats.set(zone, found);
  }
  return found;
}

/** What a clock in the zone reads at the instant, written as if it were UTC, in milliseconds (whole seconds). */
function wallMs(instant: number, zone: TimeZone): number {
  const fields: Record<string, number> = {};
  for (const part of format(zone).formatToParts(new Date(instant))) {
    if (part.type !== 'literal') fields[part.type] = Number(part.value);
  }
  const field = (name: string): number => fields[name] ?? 0;
  return Date.UTC(field('year'), field('month') - 1, field('day'), field('hour'), field('minute'), field('second'));
}

function offsetMs(instant: number, zone: TimeZone): number {
  const whole = Math.floor(instant / 1000) * 1000;
  return wallMs(whole, zone) - whole;
}

/** The wall clock in the zone at the instant. */
export function wallClock(at: Date, zone: TimeZone): WallClock {
  const iso = new Date(wallMs(at.getTime(), zone)).toISOString();
  const date = iso.slice(0, 10);
  return { date, time: iso.slice(11, 16), weekday: weekdayOf(date) };
}

/** A wall-clock date and time written as if UTC; `24:00` is the next day's midnight. */
function wallFromParts(date: LocalDate, time: string): number {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  return Date.UTC(year, month - 1, day, hour, minute);
}

/**
 * The instant a clock in the zone reads that date and time: the earlier pass when the clocks go back
 * and the time happens twice, and the time moved later by the gap when the clocks skip it.
 */
export function instantOf(date: LocalDate, time: string, zone: TimeZone): number {
  const wall = wallFromParts(date, time);
  const offsets = new Set([wall - DAY_MS, wall, wall + DAY_MS].map((probe) => offsetMs(probe, zone)));
  const instants = [...offsets]
    .map((offset) => wall - offset)
    .filter((instant) => wallMs(instant, zone) === wall)
    .sort((a, b) => a - b);
  // A skipped time: no instant reads it, so take the offset from before the jump, which lands after it.
  return instants[0] ?? wall - offsetMs(wall - DAY_MS, zone);
}

function addDays(date: LocalDate, days: number): LocalDate {
  return new Date(wallFromParts(date, '00:00') + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whether a closure covers the local date (contracts OrgClosure). */
export function closedOn(closures: readonly OrgClosure[], date: LocalDate): boolean {
  return closures.some((closure) => closure.startDate <= date && date <= closure.endDate);
}

/**
 * Whether the organization is open at the instant (contracts OrgOpeningInterval, OrgClosure; Q153):
 * from an interval's `opens` up to, not including, its `closes`, on a local day no closure covers.
 * An organization with no hours is never open (Q121).
 */
export function openAt(hours: OrgOpeningHours, at: Date): boolean {
  const instant = at.getTime();
  const today = wallClock(at, hours.timeZone).date;
  // An interval of the day before can't reach today past 24:00, but a clock change can shift an
  // instant across midnight: look at the days around today.
  for (const date of [addDays(today, -1), today, addDays(today, 1)]) {
    if (closedOn(hours.closures, date)) continue;
    const day = weekdayOf(date);
    for (const interval of hours.weekly) {
      if (interval.day !== day) continue;
      const opens = instantOf(date, interval.opens, hours.timeZone);
      const closes = instantOf(date, interval.closes, hours.timeZone);
      if (opens <= instant && instant < closes) return true;
    }
  }
  return false;
}

/** Monday first, the order getOrgHours lists the weekly hours in (Q154). */
export const WEEKDAYS_FROM_MONDAY: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** The weekly hours, Monday first, each day's intervals by opening time (Q154). Copies. */
export function sortedWeekly(weekly: readonly OrgOpeningInterval[]): OrgOpeningInterval[] {
  return weekly
    .map((interval) => ({ day: interval.day, opens: interval.opens, closes: interval.closes }))
    .sort(
      (a, b) =>
        WEEKDAYS_FROM_MONDAY.indexOf(a.day) - WEEKDAYS_FROM_MONDAY.indexOf(b.day) || compareText(a.opens, b.opens),
    );
}

/** Closures that end on `today` or later, nearest first (10.3 getOrgHours). Copies. */
export function upcomingClosures(closures: readonly OrgClosure[], today: LocalDate): OrgClosure[] {
  return closures
    .filter((closure) => closure.endDate >= today)
    .map((closure) => ({ startDate: closure.startDate, endDate: closure.endDate, note: closure.note }))
    .sort((a, b) => compareText(a.startDate, b.startDate) || compareText(a.endDate, b.endDate));
}

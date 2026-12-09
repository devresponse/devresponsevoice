// Opening hours as getOrgHours lists them (10.3 getOrgHours; contracts OrgOpeningInterval, OrgClosure;
// contracts QUESTIONS.md Q121, Q154). Whether the organization is open at an instant is the contracts'
// one reading, `referenceOpenAt` (Q153, Q263), which mayCall's window and call setup apply too, so no
// two can disagree. This file keeps what the contracts don't have: the organization's wall clock as a
// date, time and weekday, and the order the hours and closures are listed in.

import {
  type LocalDate,
  type LocalTime,
  type OrgClosure,
  type OrgOpeningInterval,
  type TimeZone,
  type Weekday,
  wallClockMs,
  weekdayOf,
} from '@devresponse/voice-contracts';

/** The organization's wall clock at one instant (contracts QUESTIONS.md Q22). */
export interface WallClock {
  date: LocalDate;
  /** HH:MM, seconds dropped. */
  time: LocalTime;
  weekday: Weekday;
}

/** The wall clock in the zone at the instant (contracts `wallClockMs`). */
export function wallClock(at: Date, zone: TimeZone): WallClock {
  const iso = new Date(wallClockMs(at.getTime(), zone)).toISOString();
  const date = iso.slice(0, 10);
  return { date, time: iso.slice(11, 16), weekday: weekdayOf(date) };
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

// Whether the organization is open now, and when it next opens (6.2 "checks ... hours"; briefs
// QUESTIONS.md Q19): the hours never refuse a call, they only tell the agent what to say. Read by the
// rules of OrgOpeningInterval and OrgClosure (contracts src/domains/knowledge.ts; contracts Q153), as
// getOrgHours' `open_now` and mayCall's window read them, a day the clocks skip or repeat a time
// included. The contracts keep that reading in a fake only (`referenceOpenAt`), which src may not
// import, so it is written again here (QUESTIONS.md Q4).

import type { LocalDate, OrgOpeningHours, TimeZone, Weekday } from '@devresponse/voice-contracts';

const SECOND_MS = 1_000;
const DAY_MS = 86_400_000;
/** How far ahead the next opening is looked for: two weeks covers any weekly pattern and a holiday. */
const LOOK_AHEAD_DAYS = 15;
const WEEKDAYS: readonly Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Where the organization stands at an instant. */
export interface HoursNow {
  open: boolean;
  /** When it next opens, if it is closed and opens within LOOK_AHEAD_DAYS; null otherwise. */
  nextOpening: Date | null;
}

/** Open now, and the next opening when closed (Q19). */
export function hoursAt(hours: OrgOpeningHours, at: Date): HoursNow {
  const instant = at.getTime();
  const spans = openSpans(hours, instant - DAY_MS, instant + LOOK_AHEAD_DAYS * DAY_MS);
  const open = spans.some(([start, end]) => start <= instant && instant < end);
  if (open) return { open, nextOpening: null };
  const next = spans.find(([start]) => start > instant);
  return { open, nextOpening: next === undefined ? null : new Date(next[0]) };
}

type Span = [number, number];

/** The instants the organization is open within [from, to), merged and in order. */
function openSpans(hours: OrgOpeningHours, from: number, to: number): Span[] {
  const zone = hours.timeZone;
  const spans: Span[] = [];
  const last = localDateOf(to, zone);
  for (let date = addDays(localDateOf(from, zone), -1); date <= last; date = addDays(date, 1)) {
    if (hours.closures.some((closure) => closure.startDate <= date && date <= closure.endDate)) continue;
    const day = weekdayOf(date);
    for (const interval of hours.weekly) {
      if (interval.day !== day) continue;
      const start = Math.max(instantOf(date, interval.opens, zone), from);
      const end = Math.min(instantOf(date, interval.closes, zone), to);
      if (start < end) spans.push([start, end]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Span[] = [];
  for (const [start, end] of spans) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && start <= previous[1]) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

const formats = new Map<TimeZone, Intl.DateTimeFormat>();

function formatOf(zone: TimeZone): Intl.DateTimeFormat {
  let format = formats.get(zone);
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
    formats.set(zone, format);
  }
  return format;
}

/** What a clock in the zone reads at the instant (whole seconds), written as if it were UTC. */
export function wallMsOf(instant: number, zone: TimeZone): number {
  const fields = new Map<string, number>();
  for (const part of formatOf(zone).formatToParts(new Date(instant))) {
    if (part.type !== 'literal') fields.set(part.type, Number(part.value));
  }
  const field = (name: string): number => fields.get(name) ?? 0;
  return Date.UTC(field('year'), field('month') - 1, field('day'), field('hour'), field('minute'), field('second'));
}

function offsetMsAt(instant: number, zone: TimeZone): number {
  const whole = Math.floor(instant / SECOND_MS) * SECOND_MS;
  return wallMsOf(whole, zone) - whole;
}

function wallMsFromParts(date: LocalDate, time: string): number {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  return Date.UTC(year, month - 1, day, hour, minute);
}

/**
 * The instant a clock in the zone reads that date and time: the earlier one when the clocks go back
 * and the time happens twice, and the time moved forward by the gap when the clocks skip it.
 */
function instantOf(date: LocalDate, time: string, zone: TimeZone): number {
  const wall = wallMsFromParts(date, time);
  const offsets = new Set([wall - DAY_MS, wall, wall + DAY_MS].map((probe) => offsetMsAt(probe, zone)));
  const instants = [...offsets]
    .map((offset) => wall - offset)
    .filter((instant) => wallMsOf(instant, zone) === wall)
    .sort((a, b) => a - b);
  return instants[0] ?? wall - offsetMsAt(wall - DAY_MS, zone);
}

/** The local date at the instant in the zone. */
export function localDateOf(instant: number, zone: TimeZone): LocalDate {
  return new Date(wallMsOf(instant, zone)).toISOString().slice(0, 10);
}

function addDays(date: LocalDate, days: number): LocalDate {
  return new Date(wallMsFromParts(date, '00:00') + days * DAY_MS).toISOString().slice(0, 10);
}

function weekdayOf(date: LocalDate): Weekday {
  return WEEKDAYS[new Date(wallMsFromParts(date, '00:00')).getUTCDay()] ?? 'sun';
}

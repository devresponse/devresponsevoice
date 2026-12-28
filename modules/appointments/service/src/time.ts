// Wall-clock time in an organization's time zone (contracts QUESTIONS.md Q22): the one place this
// package turns a local date and time into instants and back. It reads the time zone data through
// `Intl`, which both runtimes take from ICU_TIMEZONE_FILES_DIR (AGENTS.md "Toolchain"), so Bun and
// Node agree on every clock change.
//
// A local time is a whole minute of a day: 0 (00:00) to 1440 (24:00, midnight at the end of the day).
// On the day the clocks change, a local time can name no instant (the clocks skip it), one, or two
// (the clocks repeat it): `instantsOf` answers all of them, and callers decide.

import type { LocalDate, LocalTime, TimeZone } from '@devresponse/voice-contracts';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** Minutes in a day: 24:00. */
export const END_OF_DAY = 1_440;

const formatters = new Map<TimeZone, Intl.DateTimeFormat>();

function formatter(timeZone: TimeZone): Intl.DateTimeFormat {
  let found = formatters.get(timeZone);
  if (found === undefined) {
    found = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, found);
  }
  return found;
}

/** The organization's wall clock at an instant. */
export interface WallClock {
  date: LocalDate;
  /** HH:MM. */
  time: LocalTime;
  /** Minutes since the day's 00:00, 0 to 1439. */
  minutes: number;
  /** Seconds past the minute. */
  seconds: number;
}

/** The wall clock in the time zone at an instant. */
export function wallClock(instant: Date, timeZone: TimeZone): WallClock {
  const parts: Record<string, string> = {};
  for (const part of formatter(timeZone).formatToParts(instant)) parts[part.type] = part.value;
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return {
    date,
    time: formatMinutes(hour * 60 + minute),
    minutes: hour * 60 + minute,
    seconds: Number(parts.second),
  };
}

/** The local date in the time zone at an instant. */
export function localDateOf(instant: Date, timeZone: TimeZone): LocalDate {
  return wallClock(instant, timeZone).date;
}

/** HH:MM (or 24:00) for minutes since 00:00. */
export function formatMinutes(minutes: number): LocalTime {
  const hours = Math.floor(minutes / 60);
  return `${String(hours).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** Minutes since 00:00 of HH:MM, HH:MM:SS (seconds dropped) or 24:00. */
export function parseMinutes(time: string): number {
  const match = /^(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(time);
  if (match === null) throw new RangeError(`not a time of day: ${time}`);
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  if (minutes > END_OF_DAY) throw new RangeError(`not a time of day: ${time}`);
  return minutes;
}

/** The date `days` after `date` (before, when negative). */
export function addDays(date: LocalDate, days: number): LocalDate {
  const ms = Date.parse(`${date}T00:00:00Z`) + days * DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to`. */
export function daysBetween(from: LocalDate, to: LocalDate): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** 0 (Sunday) to 6, as `availability_rules.weekday` stores it. */
export function weekdayNumber(date: LocalDate): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

/**
 * Every instant at which the time zone's clocks read `minutes` on `date`, earliest first: none when
 * the clocks skip that time, two when they repeat it. 1440 (24:00) is the next day's 00:00.
 */
export function instantsOf(date: LocalDate, minutes: number, timeZone: TimeZone): Date[] {
  if (minutes === END_OF_DAY) return instantsOf(addDays(date, 1), 0, timeZone);
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const asUtc = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);
  const offsets = new Set<number>();
  for (const probe of [asUtc - DAY_MS, asUtc, asUtc + DAY_MS]) offsets.add(offsetAt(probe, timeZone));
  const found = new Set<number>();
  for (const offset of offsets) {
    const candidate = asUtc - offset;
    const wall = wallClock(new Date(candidate), timeZone);
    if (wall.date === date && wall.minutes === minutes && wall.seconds === 0) found.add(candidate);
  }
  return [...found].sort((a, b) => a - b).map((ms) => new Date(ms));
}

/** The time zone's offset from UTC at an instant, in milliseconds, whole minutes. */
function offsetAt(ms: number, timeZone: TimeZone): number {
  const wall = wallClock(new Date(ms), timeZone);
  const [year, month, day] = wall.date.split('-').map(Number) as [number, number, number];
  const asUtc = Date.UTC(year, month - 1, day, Math.floor(wall.minutes / 60), wall.minutes % 60, wall.seconds);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / MINUTE_MS) * MINUTE_MS;
}

/** The one instant the clocks read `minutes` on `date`, or null when they skip or repeat it. */
export function uniqueInstant(date: LocalDate, minutes: number, timeZone: TimeZone): Date | null {
  const found = instantsOf(date, minutes, timeZone);
  return found.length === 1 ? (found[0] ?? null) : null;
}

/**
 * When the local day starts: its 00:00, or, where the clocks skip midnight, the first minute that
 * day that happens. The earlier pass when 00:00 repeats.
 */
export function startOfDay(date: LocalDate, timeZone: TimeZone): Date {
  for (let minutes = 0; minutes < END_OF_DAY; minutes += 1) {
    const found = instantsOf(date, minutes, timeZone);
    if (found[0] !== undefined) return found[0];
  }
  throw new RangeError(`no time of ${date} happens in ${timeZone}`);
}

/**
 * The span of a slot from `start` to `end` minutes on `date` (Q22; ToolSlotSchema): null when it
 * breaks the rule a slot follows, so it is left out, never moved or shortened. A slot starts and ends
 * on its date (24:00 at the latest), neither starts nor ends at a time the clocks skip or repeat,
 * and contains no clock change: its two instants lie exactly as far apart as its two wall-clock
 * times.
 */
export function slotSpan(
  date: LocalDate,
  start: number,
  end: number,
  timeZone: TimeZone,
): { startsAt: Date; endsAt: Date } | null {
  if (!(start >= 0 && start < end && end <= END_OF_DAY)) return null;
  const startsAt = uniqueInstant(date, start, timeZone);
  const endsAt = uniqueInstant(date, end, timeZone);
  if (startsAt === null || endsAt === null) return null;
  if (endsAt.getTime() - startsAt.getTime() !== (end - start) * MINUTE_MS) return null;
  return { startsAt, endsAt };
}

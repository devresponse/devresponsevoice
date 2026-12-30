// How a month steps to the next (BL-6), and the currency of accounts nobody priced yet.

/** The currency of accounts nobody priced yet (Free, managed): the launch catalog's (14.3; QUESTIONS.md Q6). */
export const DEFAULT_CURRENCY = 'CAD';

/** The instant `months` whole months after `instant`, on the same day of the month or the month's last (BL-6), in UTC. */
export function addMonths(instant: Date, months: number): Date {
  const year = instant.getUTCFullYear();
  const month = instant.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(
    Date.UTC(
      year,
      month,
      Math.min(instant.getUTCDate(), lastDay),
      instant.getUTCHours(),
      instant.getUTCMinutes(),
      instant.getUTCSeconds(),
      instant.getUTCMilliseconds(),
    ),
  );
}

/**
 * The cycle that follows one ending at `end`: it starts at that instant and ends at the first whole
 * month from `anchor` after it (BillingLimits.rollCycle), so a cycle that ended on the 28th of
 * February because the anchor is the 31st ends on the 31st of March again.
 */
export function nextCycle(end: Date, anchor: Date): { start: Date; end: Date } {
  // Whole months from the anchor to `end`, give or take one; step until past `end`.
  let months = (end.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + (end.getUTCMonth() - anchor.getUTCMonth()) - 1;
  let next = addMonths(anchor, months);
  while (next.getTime() <= end.getTime()) {
    months += 1;
    next = addMonths(anchor, months);
  }
  return { start: end, end: next };
}

/** The local date of an instant in a time zone, as YYYY-MM-DD (contracts LocalDateSchema). */
export function localDate(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** How far a provider's idea of a period may be from ours: the length of a month, on another day. */
export const PERIOD_SLACK_MS = 4 * 86_400_000;

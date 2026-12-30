// The allowances the limits apply (14.3), and how a cycle steps from month to month (BL-6).

import { PLAN_CALL_LIMIT_SECONDS } from '@devresponse/voice-contracts';

/** One plan's allowances per cycle and its call limit, as the limits read them. */
export interface LimitsAllowances {
  voiceMinutes: number;
  textSegments: number;
  transfers: number;
  /** How many numbers the organization may hold (14.3); the limits don't count numbers. */
  phoneNumbers: number;
  /** The longest one call may last, in seconds (IN-6; contracts Q196). */
  callLimitSeconds: number;
}

/**
 * The Free plan of 14.3's draft launch catalog: 30 voice minutes, 10 text segments, 2 transfers and
 * no numbers a cycle, calls of up to 30 minutes. Catalog data, not a design constant: until W4-CAT's
 * catalog tables exist, the limits read it from here, and the factory takes another
 * (CreateBillingLimitsOptions.freePlan; QUESTIONS.md Q5). It is FakeBillingLimits' Free plan too.
 */
export const FREE_PLAN: LimitsAllowances = {
  voiceMinutes: 30,
  textSegments: 10,
  transfers: 2,
  phoneNumbers: 0,
  callLimitSeconds: PLAN_CALL_LIMIT_SECONDS,
};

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

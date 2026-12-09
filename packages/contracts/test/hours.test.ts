// The opening-hours reading every package applies (src/hours.ts; QUESTIONS.md Q22, Q153, Q263).

import { describe, expect, it } from '@devresponse/voice-testing';
import type { LocalDate } from '../src/common.ts';
import type { OrgClosure, OrgOpeningHours, OrgOpeningInterval } from '../src/domains/knowledge.ts';
import { referenceOpenAt as fakeReferenceOpenAt } from '../src/fakes/rules.ts';
import {
  addLocalDays,
  localDateAt,
  OPENING_LOOK_AHEAD_DAYS,
  referenceOpenAt,
  referenceOpeningAt,
  referenceOpenSpans,
  wallClockMs,
  zonedDailySpans,
  zonedInstant,
} from '../src/hours.ts';
import type { Weekday } from '../src/tools.ts';

const TORONTO = 'America/Toronto';
const WEEKDAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri'];

function every(days: readonly Weekday[], opens: string, closes: string): OrgOpeningInterval[] {
  return days.map((day) => ({ day, opens, closes }));
}

function hours(weekly: OrgOpeningInterval[], closures: OrgClosure[] = [], timeZone = TORONTO): OrgOpeningHours {
  return { timeZone, weekly, closures };
}

function closure(startDate: LocalDate, endDate: LocalDate): OrgClosure {
  return { startDate, endDate, note: null };
}

const at = (iso: string): Date => new Date(iso);

describe('opening hours (src/hours.ts; Q153, Q263)', () => {
  // Wednesday 9 December 2026: Toronto is on EST, UTC-5.
  const office = hours(every(WEEKDAYS, '09:00', '17:00'));

  it('is open from `opens` up to, not including, `closes`, by the organization’s wall clock (Q153)', () => {
    expect(referenceOpenAt(office, at('2026-12-09T13:59:59.999Z'))).toBe(false);
    expect(referenceOpenAt(office, at('2026-12-09T14:00:00Z'))).toBe(true);
    expect(referenceOpenAt(office, at('2026-12-09T21:59:59.999Z'))).toBe(true);
    expect(referenceOpenAt(office, at('2026-12-09T22:00:00Z'))).toBe(false);
    // Saturday has no interval.
    expect(referenceOpenAt(office, at('2026-12-12T15:00:00Z'))).toBe(false);
    // No weekly hours: never open.
    expect(referenceOpenAt(hours([]), at('2026-12-09T15:00:00Z'))).toBe(false);
  });

  it('is closed on every day a closure covers, and the day after keeps its hours (OrgClosure)', () => {
    const holiday = hours(every(WEEKDAYS, '09:00', '17:00'), [closure('2026-12-24', '2026-12-25')]);
    expect(referenceOpenAt(holiday, at('2026-12-23T15:00:00Z'))).toBe(true);
    expect(referenceOpenAt(holiday, at('2026-12-24T15:00:00Z'))).toBe(false);
    expect(referenceOpenAt(holiday, at('2026-12-25T15:00:00Z'))).toBe(false);
    expect(referenceOpenAt(holiday, at('2026-12-28T15:00:00Z'))).toBe(true);
  });

  it('reads `24:00` as midnight at the end of the day, and a 00:00 entry continues it (Q22)', () => {
    const late = hours([
      { day: 'fri', opens: '18:00', closes: '24:00' },
      { day: 'sat', opens: '00:00', closes: '02:00' },
    ]);
    // Friday 11 December 2026, 23:59 and Saturday 01:59 in Toronto are open; Saturday 02:00 isn't.
    expect(referenceOpenAt(late, at('2026-12-12T04:59:00Z'))).toBe(true);
    expect(referenceOpenAt(late, at('2026-12-12T06:59:00Z'))).toBe(true);
    expect(referenceOpenAt(late, at('2026-12-12T07:00:00Z'))).toBe(false);
    // The two entries make one span.
    const spans = referenceOpenSpans(late, Date.parse('2026-12-11T12:00:00Z'), Date.parse('2026-12-12T12:00:00Z'));
    expect(spans).toEqual([[Date.parse('2026-12-11T23:00:00Z'), Date.parse('2026-12-12T07:00:00Z')]]);
  });

  it('moves a skipped time later by the jump, and takes the first pass of a repeated one (Q153)', () => {
    // Sunday 14 March 2027: Toronto skips 02:00 to 03:00, so 02:30 opens at 03:30 EDT (07:30Z).
    const spring = hours([{ day: 'sun', opens: '02:30', closes: '05:00' }]);
    expect(zonedInstant('2027-03-14', '02:30', TORONTO)).toBe(Date.parse('2027-03-14T07:30:00Z'));
    expect(referenceOpenAt(spring, at('2027-03-14T07:29:59Z'))).toBe(false);
    expect(referenceOpenAt(spring, at('2027-03-14T07:30:00Z'))).toBe(true);
    expect(referenceOpenAt(spring, at('2027-03-14T08:59:59Z'))).toBe(true);
    expect(referenceOpenAt(spring, at('2027-03-14T09:00:00Z'))).toBe(false);
    // Sunday 1 November 2026: Toronto repeats 01:00 to 02:00, so 01:30 is its first pass, 01:30 EDT (05:30Z).
    const autumn = hours([{ day: 'sun', opens: '01:30', closes: '03:00' }]);
    expect(zonedInstant('2026-11-01', '01:30', TORONTO)).toBe(Date.parse('2026-11-01T05:30:00Z'));
    expect(referenceOpenAt(autumn, at('2026-11-01T05:29:59Z'))).toBe(false);
    expect(referenceOpenAt(autumn, at('2026-11-01T05:30:00Z'))).toBe(true);
    // Open for the whole span between the two ends: 2 h 30 min that day, not 1 h 30 min.
    expect(referenceOpenAt(autumn, at('2026-11-01T07:59:59Z'))).toBe(true);
    expect(referenceOpenAt(autumn, at('2026-11-01T08:00:00Z'))).toBe(false);
  });

  it('gives the next opening when closed, and none when open or when nothing opens within OPENING_LOOK_AHEAD_DAYS', () => {
    expect(OPENING_LOOK_AHEAD_DAYS).toBe(15);
    expect(referenceOpeningAt(office, at('2026-12-09T15:00:00Z'))).toEqual({ open: true, nextOpening: null });
    // Wednesday evening: Thursday 09:00.
    expect(referenceOpeningAt(office, at('2026-12-09T23:00:00Z'))).toEqual({
      open: false,
      nextOpening: at('2026-12-10T14:00:00Z'),
    });
    // At closing time it is closed, and opens again the next morning.
    expect(referenceOpeningAt(office, at('2026-12-09T22:00:00Z')).nextOpening).toEqual(at('2026-12-10T14:00:00Z'));
    // Friday evening: Monday 09:00.
    expect(referenceOpeningAt(office, at('2026-12-11T23:00:00Z')).nextOpening).toEqual(at('2026-12-14T14:00:00Z'));
    // Over a holiday: the first day after it.
    const holiday = hours(every(WEEKDAYS, '09:00', '17:00'), [closure('2026-12-24', '2027-01-01')]);
    expect(referenceOpeningAt(holiday, at('2026-12-23T23:00:00Z')).nextOpening).toEqual(at('2027-01-04T14:00:00Z'));
    // Closed for longer than the look-ahead, or with no hours at all: no next opening.
    const long = hours(every(WEEKDAYS, '09:00', '17:00'), [closure('2026-12-10', '2026-12-31')]);
    expect(referenceOpeningAt(long, at('2026-12-09T23:00:00Z'))).toEqual({ open: false, nextOpening: null });
    expect(referenceOpeningAt(hours([]), at('2026-12-09T15:00:00Z'))).toEqual({ open: false, nextOpening: null });
    // The look-ahead counts from the instant asked: an opening exactly OPENING_LOOK_AHEAD_DAYS later is outside it.
    const thursdays = hours(
      [{ day: 'thu', opens: '09:00', closes: '10:00' }],
      [closure('2026-12-10', '2026-12-17')],
      'UTC',
    );
    expect(referenceOpeningAt(thursdays, at('2026-12-09T09:00:00Z')).nextOpening).toBeNull();
    expect(referenceOpeningAt(thursdays, at('2026-12-09T09:00:01Z')).nextOpening).toEqual(at('2026-12-24T09:00:00Z'));
  });

  it('merges spans that touch, in order, and clips them to the range asked', () => {
    const split = hours([
      { day: 'wed', opens: '12:00', closes: '17:00' },
      { day: 'wed', opens: '09:00', closes: '12:00' },
    ]);
    expect(referenceOpenSpans(split, Date.parse('2026-12-09T15:00:00Z'), Date.parse('2026-12-10T00:00:00Z'))).toEqual([
      [Date.parse('2026-12-09T15:00:00Z'), Date.parse('2026-12-09T22:00:00Z')],
    ]);
    const daily = zonedDailySpans('UTC', Date.parse('2026-12-09T00:00:00Z'), Date.parse('2026-12-11T00:00:00Z'), () => [
      ['08:00', '09:00'],
      ['10:00', '11:00'],
    ]);
    expect(daily.map(([start]) => new Date(start).toISOString())).toEqual([
      '2026-12-09T08:00:00.000Z',
      '2026-12-09T10:00:00.000Z',
      '2026-12-10T08:00:00.000Z',
      '2026-12-10T10:00:00.000Z',
    ]);
  });

  it('reads local dates and wall-clock times in the zone', () => {
    // 04:30Z on 10 December 2026 is still 9 December in Toronto (EST, UTC-5).
    expect(localDateAt(Date.parse('2026-12-10T04:30:00Z'), TORONTO)).toBe('2026-12-09');
    expect(localDateAt(Date.parse('2026-12-10T05:00:00Z'), TORONTO)).toBe('2026-12-10');
    expect(new Date(wallClockMs(Date.parse('2026-12-10T04:30:42.500Z'), TORONTO)).toISOString()).toBe(
      '2026-12-09T23:30:42.000Z',
    );
    expect(addLocalDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addLocalDays('2027-03-01', -1)).toBe('2027-02-28');
    expect(addLocalDays('2028-03-01', -1)).toBe('2028-02-29');
    expect(zonedInstant('2026-12-09', '24:00', TORONTO)).toBe(Date.parse('2026-12-10T05:00:00Z'));
  });

  it('is the same reading the fakes apply (referenceMayCall, FakeKnowledgeService)', () => {
    expect(fakeReferenceOpenAt).toBe(referenceOpenAt);
  });
});

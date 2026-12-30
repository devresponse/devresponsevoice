// The cycle arithmetic (BL-6), the local cycle date of the events (contracts Q35) and the wrap-up
// when nothing is left (14.5 "During a call").

import { CALL_TIMING } from '@devresponse/voice-contracts';
import { describe, expect, it } from '@devresponse/voice-testing';
import { addMonths, localDate, nextCycle } from '../src/plans.ts';
import { wrapUpFor } from '../src/wrap-up.ts';

describe('cycles (BL-6)', () => {
  const cases: Array<{ name: string; end: string; anchor: string; next: string }> = [
    {
      name: 'a month on the same day',
      end: '2026-12-15T17:00:00.000Z',
      anchor: '2026-12-15T17:00:00.000Z',
      next: '2027-01-15T17:00:00.000Z',
    },
    {
      name: 'the 31st ends on the last of February',
      end: '2027-01-31T05:00:00.000Z',
      anchor: '2026-12-31T05:00:00.000Z',
      next: '2027-02-28T05:00:00.000Z',
    },
    {
      name: 'and on the 31st again after February',
      end: '2027-02-28T05:00:00.000Z',
      anchor: '2026-12-31T05:00:00.000Z',
      next: '2027-03-31T05:00:00.000Z',
    },
    {
      name: 'a leap year keeps the 29th',
      end: '2028-01-29T00:00:00.000Z',
      anchor: '2027-11-29T00:00:00.000Z',
      next: '2028-02-29T00:00:00.000Z',
    },
    {
      name: 'across the year',
      end: '2026-12-01T00:00:00.000Z',
      anchor: '2026-01-01T00:00:00.000Z',
      next: '2027-01-01T00:00:00.000Z',
    },
  ];
  for (const { name, end, anchor, next } of cases) {
    it(name, () => {
      const cycle = nextCycle(new Date(end), new Date(anchor));
      expect(cycle.start.toISOString()).toBe(end);
      expect(cycle.end.toISOString()).toBe(next);
    });
  }

  it('addMonths counts in UTC, on the month’s last day when it has no such day', () => {
    expect(addMonths(new Date('2027-01-31T23:30:00Z'), 1).toISOString()).toBe('2027-02-28T23:30:00.000Z');
    expect(addMonths(new Date('2027-01-31T23:30:00Z'), 12).toISOString()).toBe('2028-01-31T23:30:00.000Z');
  });

  it('the cycle date of an event is the first day in the organization’s time zone', () => {
    expect(localDate(new Date('2026-12-15T03:00:00Z'), 'America/Toronto')).toBe('2026-12-14');
    expect(localDate(new Date('2026-12-15T03:00:00Z'), 'Europe/Paris')).toBe('2026-12-15');
  });
});

describe('wrapUpFor (14.5 "During a call")', () => {
  const now = new Date('2026-12-09T15:00:00Z');
  const hangUpBy = new Date(now.getTime() + CALL_TIMING.NO_MINUTES_WRAP_UP_MS);
  const cases: Array<{ name: string; secondsLeft: number | null; since: Date | null; want: unknown }> = [
    {
      name: 'nothing limits the call',
      secondsLeft: null,
      since: null,
      want: { action: 'continue', checkAgainInMs: null },
    },
    { name: 'time is left', secondsLeft: 90, since: null, want: { action: 'continue', checkAgainInMs: 90_000 } },
    {
      name: 'nothing is left: warn, and hang up within 60 s',
      secondsLeft: 0,
      since: null,
      want: { action: 'wrap_up', warn: true, hangUpBy },
    },
    {
      name: 'already wrapping up: keep the first deadline, no second warning',
      secondsLeft: 0,
      since: new Date(now.getTime() - 20_000),
      want: { action: 'wrap_up', warn: false, hangUpBy: new Date(now.getTime() + 40_000) },
    },
  ];
  for (const { name, secondsLeft, since, want } of cases) {
    it(name, () => {
      expect(wrapUpFor({ secondsLeft }, now, since)).toEqual(want);
    });
  }
});

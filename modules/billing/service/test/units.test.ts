// How months follow each other (BL-6), and the local date of the events (contracts Q35).

import { describe, expect, it } from '@devresponse/voice-testing';
import { addMonths, localDate, nextCycle } from '../src/months.ts';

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

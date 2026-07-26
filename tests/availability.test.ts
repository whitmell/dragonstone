import { describe, expect, it } from 'vitest';
import {
  CalendarParseError,
  CURRENT_MONTH_CLASS,
  DISABLED_CLASS,
  assertPlausibleCalendar,
  daysInMonth,
  findAvailableWantedDays,
  parseDayCells,
  type DayCell,
  type RawDayCell,
} from '../src/availability.js';

const BASE = ['bookly:h-10', 'bookly:flex'];

/** Mirrors the real DOM: unavailable cells carry the class AND disabled="true". */
function cell(
  text: string,
  opts: { currentMonth?: boolean; disabled?: boolean; disabledAttr?: string | null } = {},
): RawDayCell {
  const classes = [...BASE];
  if (opts.currentMonth !== false) classes.push(CURRENT_MONTH_CLASS);
  if (opts.disabled) classes.push(DISABLED_CLASS);
  const disabledAttr =
    opts.disabledAttr !== undefined ? opts.disabledAttr : opts.disabled ? 'true' : 'false';
  return { text, classes, disabledAttr };
}

/** A full month where only `open` days are bookable. */
function month(length = 31, open: number[] = []): DayCell[] {
  return Array.from({ length }, (_, i) => ({ day: i + 1, available: open.includes(i + 1) }));
}

describe('daysInMonth', () => {
  it('knows August 2026 has 31 days', () => {
    expect(daysInMonth('Aug', 2026)).toBe(31);
  });

  it('knows September 2026 has 30 days', () => {
    expect(daysInMonth('Sep', 2026)).toBe(30);
  });

  it('handles common-year February', () => {
    expect(daysInMonth('Feb', 2026)).toBe(28);
  });

  it('handles leap-year February', () => {
    expect(daysInMonth('Feb', 2028)).toBe(29);
  });

  it('handles the December boundary', () => {
    expect(daysInMonth('Dec', 2026)).toBe(31);
  });
});

describe('parseDayCells', () => {
  it('marks a cell available when the disabled class is absent', () => {
    expect(parseDayCells([cell('14')])).toEqual([{ day: 14, available: true }]);
  });

  it('marks a cell unavailable when the disabled class is present', () => {
    expect(parseDayCells([cell('14', { disabled: true })])).toEqual([{ day: 14, available: false }]);
  });

  it('drops cells from adjacent months', () => {
    const raw = [cell('30', { currentMonth: false }), cell('1'), cell('2')];
    expect(parseDayCells(raw).map((c) => c.day)).toEqual([1, 2]);
  });

  it('drops non-numeric cells such as month-picker entries', () => {
    expect(parseDayCells([cell('Aug'), cell('Aug 2026'), cell('7')])).toEqual([
      { day: 7, available: true },
    ]);
  });

  it('tolerates the whitespace the widget wraps day numbers in', () => {
    expect(
      parseDayCells([{ text: ' \n 4 ', classes: [...BASE, CURRENT_MONTH_CLASS], disabledAttr: 'false' }]),
    ).toEqual([{ day: 4, available: true }]);
  });

  it('accepts a missing disabled attribute', () => {
    expect(parseDayCells([cell('9', { disabledAttr: null })])).toEqual([{ day: 9, available: true }]);
  });

  it('throws when the class and the disabled attribute disagree', () => {
    expect(() => parseDayCells([cell('9', { disabled: true, disabledAttr: 'false' })])).toThrow(
      CalendarParseError,
    );
    expect(() => parseDayCells([cell('9', { disabledAttr: 'true' })])).toThrow(/disagree/i);
  });

  it('returns an empty array for an empty input', () => {
    expect(parseDayCells([])).toEqual([]);
  });
});

describe('assertPlausibleCalendar', () => {
  it('accepts a complete 31-day month', () => {
    expect(() => assertPlausibleCalendar(month(31), 31)).not.toThrow();
  });

  it('accepts a complete 28-day month', () => {
    expect(() => assertPlausibleCalendar(month(28), 28)).not.toThrow();
  });

  it('rejects an empty calendar', () => {
    expect(() => assertPlausibleCalendar([], 31)).toThrow(CalendarParseError);
  });

  it('rejects the exact month-revert signature: 30 cells when 31 were expected', () => {
    expect(() => assertPlausibleCalendar(month(30), 31)).toThrow(/expected 31[\s\S]*found 30/i);
  });

  it('rejects a truncated calendar', () => {
    expect(() => assertPlausibleCalendar(month(31).slice(0, 10), 31)).toThrow(/found 10/);
  });

  it('rejects a calendar with a hole in it', () => {
    const cells = month(31).filter((c) => c.day !== 9);
    expect(() => assertPlausibleCalendar(cells, 30)).toThrow(/day 9/i);
  });

  it('rejects duplicated day numbers', () => {
    const cells = [...month(30), { day: 5, available: true }];
    expect(() => assertPlausibleCalendar(cells, 31)).toThrow(/duplicate/i);
  });
});

describe('findAvailableWantedDays', () => {
  it('returns only the wanted days that are available', () => {
    expect(findAvailableWantedDays(month(31, [14, 16, 20]), [14, 15, 16])).toEqual([14, 16]);
  });

  it('returns an empty array when none of the wanted days are available', () => {
    expect(findAvailableWantedDays(month(31, [1, 2]), [14, 15, 16])).toEqual([]);
  });

  it('returns results in ascending day order regardless of input order', () => {
    expect(findAvailableWantedDays(month(31, [14, 15, 16]), [16, 14, 15])).toEqual([14, 15, 16]);
  });

  it('throws when a configured day does not exist in the month', () => {
    expect(() => findAvailableWantedDays(month(30), [31])).toThrow(CalendarParseError);
    expect(() => findAvailableWantedDays(month(30), [31])).toThrow(/31/);
  });
});

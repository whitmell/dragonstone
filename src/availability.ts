import { MONTH_ABBREVS, type MonthAbbrev } from './config.js';

/** Bookly marks cells belonging to the displayed month with this class. */
export const CURRENT_MONTH_CLASS = 'bookly-calendar-current-month-mark';

/** Bookly disables an unbookable day by adding this class. */
export const DISABLED_CLASS = 'pointer-events-none';

export interface RawDayCell {
  /** Trimmed textContent of the cell, e.g. "14". */
  text: string;
  /** The cell's classList as an array. */
  classes: string[];
  /** The `disabled` attribute, used as an independent cross-check. */
  disabledAttr: string | null;
}

export interface DayCell {
  day: number;
  available: boolean;
}

export class CalendarParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CalendarParseError';
  }
}

export function daysInMonth(month: MonthAbbrev, year: number): number {
  const index = MONTH_ABBREVS.indexOf(month);
  // Day 0 of the following month is the last day of this one.
  return new Date(year, index + 1, 0).getDate();
}

export function parseDayCells(raw: RawDayCell[]): DayCell[] {
  const cells: DayCell[] = [];
  for (const c of raw) {
    if (!c.classes.includes(CURRENT_MONTH_CLASS)) continue;
    const match = c.text.trim().match(/^(\d{1,2})$/);
    if (!match) continue;

    const disabledByClass = c.classes.includes(DISABLED_CLASS);

    // On the live site these two signals were perfectly correlated. If they ever
    // disagree, Bookly changed convention and guessing would risk a false alert.
    if (c.disabledAttr !== null) {
      const disabledByAttr = c.disabledAttr === 'true';
      if (disabledByAttr !== disabledByClass) {
        throw new CalendarParseError(
          `Day ${match[1]}: the "${DISABLED_CLASS}" class (${disabledByClass}) and the disabled attribute ("${c.disabledAttr}") disagree. Bookly's markup convention has changed — update src/availability.ts.`,
        );
      }
    }

    cells.push({ day: Number(match[1]), available: !disabledByClass });
  }
  return cells;
}

/**
 * Guards against reporting "nothing available" — or worse, the wrong month's
 * availability — when the real cause is a failed or stale extraction.
 * `expectedDays` must come from daysInMonth(configured month, configured year).
 */
export function assertPlausibleCalendar(cells: DayCell[], expectedDays: number): void {
  if (cells.length !== expectedDays) {
    throw new CalendarParseError(
      `Calendar grid does not match the requested month: expected ${expectedDays} day cells, found ${cells.length}. The widget may have reverted to a different month, or the layout changed.`,
    );
  }
  const days = new Set(cells.map((c) => c.day));
  if (days.size !== cells.length) {
    throw new CalendarParseError(
      `Calendar contains duplicate day numbers (${cells.length} cells, ${days.size} distinct days). More than one month may have been captured.`,
    );
  }
  for (let d = 1; d <= expectedDays; d += 1) {
    if (!days.has(d)) {
      throw new CalendarParseError(`Calendar is missing day ${d}. The page layout has probably changed.`);
    }
  }
}

export function findAvailableWantedDays(cells: DayCell[], wanted: number[]): number[] {
  const byDay = new Map(cells.map((c) => [c.day, c]));
  const missing = wanted.filter((d) => !byDay.has(d));
  if (missing.length > 0) {
    throw new CalendarParseError(
      `Configured day(s) ${missing.join(', ')} are not present in the displayed month. Check the "days" setting in config.json.`,
    );
  }
  return wanted.filter((d) => byDay.get(d)!.available).sort((a, b) => a - b);
}

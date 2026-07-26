import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLogger } from '../src/logger.js';
import {
  assertPlausibleCalendar,
  daysInMonth,
  findAvailableWantedDays,
  parseDayCells,
  type RawDayCell,
} from '../src/availability.js';
import { runBookingFlow, type ScrapeOutcome } from '../src/scraper.js';
import type { Config } from '../src/config.js';

const FIXTURE = pathToFileURL(resolve('tests/fixtures/bookly-page.html')).href;
const silentLog = createLogger('error', () => {});

const CFG: Config = {
  url: FIXTURE,
  ticketType: 'Individual',
  numberOfTickets: 2,
  month: 'Aug',
  year: 2026,
  days: [14, 15, 16],
  intervalSeconds: 900,
  jitterSeconds: 0,
  headless: true,
  navigationTimeoutMs: 15_000,
  cookieWaitMs: 20,
  monthSettleMs: 3_000,
  monthLockHoldMs: 1_000,
  failureAlertThreshold: 3,
  ntfy: { server: 'https://ntfy.sh', topic: 'dragonstone-alerts', priority: 'high' },
};

interface FixtureOpts {
  availableDays?: number[];
  enabledMonths?: string[];
  startMonth?: string;
  nextDelayMs?: number;
  revertToMonth?: string | null;
  revertAfterMs?: number;
  monthApplyDelayMs?: number;
  ignoreMonthClicks?: boolean;
}

let browser: Browser;
let page: Page;

async function openFixture(opts: FixtureOpts = {}): Promise<Page> {
  const p = await browser.newPage();
  await p.addInitScript(
    (o) => {
      (window as unknown as { __FIXTURE__: unknown }).__FIXTURE__ = o;
    },
    { startMonth: 'Sep', ...opts },
  );
  await p.goto(FIXTURE);
  return p;
}

/** Fails the test loudly if the flow did not produce a grid. */
function expectCalendar(outcome: ScrapeOutcome): RawDayCell[] {
  if (outcome.kind !== 'calendar') {
    throw new Error(`expected a calendar, got month-not-open (${outcome.reason}): ${outcome.detail}`);
  }
  return outcome.cells;
}

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
});

afterEach(async () => {
  if (page && !page.isClosed()) await page.close();
});

describe('runBookingFlow — happy path', () => {
  it('walks the whole flow and returns a parseable 31-day August', async () => {
    page = await openFixture({ availableDays: [14, 16] });
    const cells = parseDayCells(expectCalendar(await runBookingFlow(page, CFG, silentLog)));
    expect(() => assertPlausibleCalendar(cells, daysInMonth('Aug', 2026))).not.toThrow();
    expect(cells).toHaveLength(31);
  });

  it('reports exactly the days that are open', async () => {
    page = await openFixture({ availableDays: [14, 16] });
    const cells = parseDayCells(expectCalendar(await runBookingFlow(page, CFG, silentLog)));
    expect(findAvailableWantedDays(cells, CFG.days)).toEqual([14, 16]);
  });

  it('reports no wanted days when the month is fully booked', async () => {
    page = await openFixture({ availableDays: [] });
    const cells = parseDayCells(expectCalendar(await runBookingFlow(page, CFG, silentLog)));
    expect(findAvailableWantedDays(cells, CFG.days)).toEqual([]);
  });

  it('ignores availability outside the configured days', async () => {
    page = await openFixture({ availableDays: [1, 2, 3, 30] });
    const cells = parseDayCells(expectCalendar(await runBookingFlow(page, CFG, silentLog)));
    expect(findAvailableWantedDays(cells, CFG.days)).toEqual([]);
  });

  it('dismisses the consent banner as part of the flow', async () => {
    page = await openFixture({ availableDays: [14] });
    await runBookingFlow(page, CFG, silentLog);
    expect(await page.locator('#cmplz-cookiebanner-container .cmplz-show').count()).toBe(0);
  });

  it('selects the configured ticket type and quantity', async () => {
    page = await openFixture({ availableDays: [14] });
    await runBookingFlow(page, CFG, silentLog);
    expect(await page.locator('#type-visible').inputValue()).toBe('i');
    expect(await page.locator('#qty-visible').inputValue()).toBe('2');
  });

  it('waits for the calendar instead of sleeping a fixed interval', async () => {
    page = await openFixture({ availableDays: [15], nextDelayMs: 2_000 });
    const cells = parseDayCells(expectCalendar(await runBookingFlow(page, CFG, silentLog)));
    expect(findAvailableWantedDays(cells, CFG.days)).toEqual([15]);
  });
});

describe('runBookingFlow — month-not-open is a normal outcome', () => {
  it('reports month-reverted rather than returning the wrong month', async () => {
    page = await openFixture({ availableDays: [14, 15, 16], revertToMonth: 'Sep', revertAfterMs: 400 });
    const outcome = await runBookingFlow(page, { ...CFG, monthLockHoldMs: 2_000 }, silentLog);
    expect(outcome.kind).toBe('month-not-open');
    if (outcome.kind === 'month-not-open') expect(outcome.reason).toBe('month-reverted');
  });

  it('never reports September availability as August', async () => {
    // September is fully open; a broken guard would surface [14,15,16] for August.
    page = await openFixture({
      startMonth: 'Sep',
      availableDays: [14, 15, 16],
      revertToMonth: 'Sep',
      revertAfterMs: 400,
    });
    const outcome = await runBookingFlow(page, { ...CFG, monthLockHoldMs: 2_000 }, silentLog);
    expect(outcome.kind).toBe('month-not-open');
    if (outcome.kind === 'month-not-open') {
      expect(outcome.detail).toContain('Aug 2026');
      expect(outcome.detail).toContain('Sep 2026');
    }
  });

  it('reports month-disabled when the picker has the month greyed out', async () => {
    page = await openFixture({ enabledMonths: ['Jul', 'Sep', 'Oct'], availableDays: [14] });
    const outcome = await runBookingFlow(page, CFG, silentLog);
    expect(outcome.kind).toBe('month-not-open');
    if (outcome.kind === 'month-not-open') expect(outcome.reason).toBe('month-disabled');
  });

  it('returns as soon as the revert is seen rather than running out the hold window', async () => {
    page = await openFixture({ availableDays: [14], revertToMonth: 'Sep', revertAfterMs: 500 });
    const started = Date.now();
    const outcome = await runBookingFlow(page, { ...CFG, monthLockHoldMs: 30_000 }, silentLog);
    const elapsed = Date.now() - started;
    expect(outcome.kind).toBe('month-not-open');
    expect(elapsed).toBeLessThan(10_000);
  });

  /**
   * The safety property, stated directly: whatever the revert timing, the flow
   * either reports month-not-open or returns a grid that really is the requested
   * month. It must never hand back the fallback month's availability.
   *
   * Swept across timings that straddle the hold window — including the narrow
   * gap between the last hold poll and the post-extraction header re-read, which
   * is exactly what that re-read exists to cover.
   */
  it.each([200, 600, 1_000, 1_400, 1_800])(
    'never returns another month\'s grid when the revert lands at %ims',
    async (revertAfterMs) => {
      // September is 30 days and fully open; August is 31 days and empty here.
      // Returning September's grid would show as 30 cells or as open days.
      page = await openFixture({
        startMonth: 'Sep',
        availableDays: [14, 15, 16],
        revertToMonth: 'Sep',
        revertAfterMs,
      });
      const outcome = await runBookingFlow(page, { ...CFG, monthLockHoldMs: 1_000 }, silentLog);

      if (outcome.kind === 'calendar') {
        const cells = parseDayCells(outcome.cells);
        // If we got a grid at all, it must be August's — 31 days, not 30.
        expect(() => assertPlausibleCalendar(cells, daysInMonth('Aug', 2026))).not.toThrow();
        expect(cells).toHaveLength(31);
      } else {
        expect(outcome.reason).toMatch(/month-reverted|header-changed-during-extraction/);
      }
    },
  );
});

describe('runBookingFlow — settle phase', () => {
  it('tolerates a widget that applies the month slowly', async () => {
    // Without a settle phase the first header read would still say "2026" and
    // the flow would wrongly conclude the month reverted.
    page = await openFixture({ startMonth: 'Sep', availableDays: [14, 16], monthApplyDelayMs: 2_000 });
    const cells = parseDayCells(expectCalendar(await runBookingFlow(page, CFG, silentLog)));
    expect(cells).toHaveLength(31);
    expect(findAvailableWantedDays(cells, CFG.days)).toEqual([14, 16]);
  });

  it('throws rather than reporting "not open" when the click never registers', async () => {
    // Header stays on the year view. That is broken automation, not a full
    // month — it must stay loud instead of masquerading as "no availability".
    page = await openFixture({ startMonth: 'Sep', ignoreMonthClicks: true });
    await expect(runBookingFlow(page, { ...CFG, monthSettleMs: 1_000 }, silentLog)).rejects.toThrow(
      /never became a month view/,
    );
  });
});

describe('runBookingFlow — genuine failures still throw', () => {
  it('throws a SelectorError naming the ticket type when it is not offered', async () => {
    page = await openFixture({ availableDays: [14] });
    await expect(runBookingFlow(page, { ...CFG, ticketType: 'Submarine' }, silentLog)).rejects.toThrow(
      /Submarine/,
    );
  });

  it('throws when the requested quantity is not offered', async () => {
    page = await openFixture({ availableDays: [14] });
    await expect(runBookingFlow(page, { ...CFG, numberOfTickets: 99 }, silentLog)).rejects.toThrow(/99/);
  });
});

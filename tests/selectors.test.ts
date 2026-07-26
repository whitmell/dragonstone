import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLogger } from '../src/logger.js';
import * as sel from '../src/selectors.js';

const FIXTURE = pathToFileURL(resolve('tests/fixtures/bookly-page.html')).href;
const silentLog = createLogger('error', () => {});

interface FixtureOpts {
  availableDays?: number[];
  enabledMonths?: string[];
  startMonth?: string;
  nextDelayMs?: number;
  revertToMonth?: string | null;
  revertAfterMs?: number;
  acceptDelayMs?: number;
  monthApplyDelayMs?: number;
  ignoreMonthClicks?: boolean;
}

let browser: Browser;
let page: Page;

async function openFixture(opts: FixtureOpts = {}): Promise<Page> {
  const p = await browser.newPage();
  await p.addInitScript((o) => {
    (window as unknown as { __FIXTURE__: unknown }).__FIXTURE__ = o;
  }, opts);
  await p.goto(FIXTURE);
  return p;
}

/** Advances past the form screen to the calendar. */
async function toCalendar(p: Page): Promise<void> {
  await sel.dismissCookieBanner(p, silentLog, 20);
  await sel.nextButton(sel.booklyRoot(p)).click();
  await sel.monthToggle(sel.booklyRoot(p)).waitFor({ state: 'visible' });
}

/**
 * Picks a month the way the real flow does: open, click, then wait for the
 * calendar to actually apply it. The widget renders asynchronously, so reading
 * the header straight after the click sees the year view, not the month.
 */
async function selectMonth(root: Locator, month: 'Aug' | 'Sep' | 'Oct', settleMs = 3_000): Promise<void> {
  await sel.openMonthPicker(root);
  await sel.clickMonth(root, month);
  await sel.waitForMonthHeader(root, `${month} 2026`, settleMs);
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

describe('booklyRoot', () => {
  it('finds the form by its stable class, not the hashed id', async () => {
    page = await openFixture();
    expect(await page.locator(sel.BOOKLY_ROOT).count()).toBe(1);
    expect(await sel.booklyRoot(page).getAttribute('id')).toMatch(/^bookly-form-/);
  });
});

describe('dismissCookieBanner', () => {
  it('clicks accept and reports that it acted', async () => {
    page = await openFixture();
    expect(await sel.dismissCookieBanner(page, silentLog, 20)).toBe(true);
    expect(await page.locator('#cmplz-cookiebanner-container .cmplz-show').count()).toBe(0);
  });

  it('is a no-op when the banner is already dismissed', async () => {
    page = await openFixture();
    await sel.dismissCookieBanner(page, silentLog, 20);
    expect(await sel.dismissCookieBanner(page, silentLog, 20)).toBe(false);
  });

  it('is a no-op when the banner element is absent entirely', async () => {
    page = await openFixture();
    await page.evaluate(() => document.getElementById('cmplz-cookiebanner-container')?.remove());
    expect(await sel.dismissCookieBanner(page, silentLog, 20)).toBe(false);
  });

  it('waits for an accept button that renders after the banner (live-site regression)', async () => {
    // The container carries cmplz-show immediately but the button appears 1.2s
    // later. A count()-based lookup saw zero buttons and threw on the real site.
    page = await openFixture({ acceptDelayMs: 1_200 });
    expect(await page.locator('.cmplz-accept').count()).toBe(0);
    expect(await sel.dismissCookieBanner(page, silentLog, 20)).toBe(true);
    expect(await page.locator('#cmplz-cookiebanner-container .cmplz-show').count()).toBe(0);
  });

  it('finds the accept button by Complianz class, not by button order', async () => {
    page = await openFixture();
    // Put a decoy first so a positional lookup would pick the wrong control.
    await page.evaluate(() => {
      const parent = document.querySelector('.cmplz-accept')!.parentNode!;
      const decoy = document.createElement('button');
      decoy.textContent = 'Something else';
      parent.insertBefore(decoy, parent.firstChild);
    });
    expect(await sel.dismissCookieBanner(page, silentLog, 20)).toBe(true);
    expect(await page.locator('#cmplz-cookiebanner-container .cmplz-show').count()).toBe(0);
  });
});

describe('visibleSelects', () => {
  it('returns only the two visible selects, skipping the hidden decoys', async () => {
    page = await openFixture();
    const selects = await sel.visibleSelects(sel.booklyRoot(page));
    expect(selects).toHaveLength(2);
    expect(await selects[0]!.getAttribute('id')).toBe('type-visible');
    expect(await selects[1]!.getAttribute('id')).toBe('qty-visible');
  });
});

describe('findTicketTypeSelect', () => {
  it('picks the visible select, not the hidden Spanish decoy that also matches', async () => {
    page = await openFixture();
    const { select, label } = await sel.findTicketTypeSelect(sel.booklyRoot(page), 'Individual');
    expect(await select.getAttribute('id')).toBe('type-visible');
    expect(label).toBe('Individual (1–10 people)');
  });

  it('matches case-insensitively', async () => {
    page = await openFixture();
    const { label } = await sel.findTicketTypeSelect(sel.booklyRoot(page), 'iNdIvIdUaL');
    expect(label).toBe('Individual (1–10 people)');
  });

  it('throws a SelectorError naming the needle when nothing matches', async () => {
    page = await openFixture();
    await expect(sel.findTicketTypeSelect(sel.booklyRoot(page), 'Submarine')).rejects.toThrow(
      sel.SelectorError,
    );
    await expect(sel.findTicketTypeSelect(sel.booklyRoot(page), 'Submarine')).rejects.toThrow(/Submarine/);
  });
});

describe('findQuantitySelect / selectQuantity', () => {
  it('picks the visible numeric select, not the hidden all-numeric decoy', async () => {
    page = await openFixture();
    const q = await sel.findQuantitySelect(sel.booklyRoot(page));
    expect(await q.getAttribute('id')).toBe('qty-visible');
  });

  it('selects the exact numeric option', async () => {
    page = await openFixture();
    const q = await sel.findQuantitySelect(sel.booklyRoot(page));
    await sel.selectQuantity(q, 2);
    expect(await q.inputValue()).toBe('2');
  });

  it('does not settle for a substring match such as 10 when asked for 1', async () => {
    page = await openFixture();
    const q = await sel.findQuantitySelect(sel.booklyRoot(page));
    await sel.selectQuantity(q, 1);
    expect(await q.inputValue()).toBe('1');
  });

  it('throws when the requested quantity is unavailable', async () => {
    page = await openFixture();
    const q = await sel.findQuantitySelect(sel.booklyRoot(page));
    await expect(sel.selectQuantity(q, 9)).rejects.toThrow(sel.SelectorError);
  });
});

describe('nextButton', () => {
  it('resolves the visible NEXT button by its stable hook class', async () => {
    page = await openFixture();
    const btn = sel.nextButton(sel.booklyRoot(page));
    expect(await btn.count()).toBe(1);
    expect((await btn.textContent())?.trim()).toBe('NEXT');
  });
});

describe('readMonthHeader / openMonthPicker / clickMonth', () => {
  it('reads the month header from the middle-button hook', async () => {
    page = await openFixture({ startMonth: 'Sep' });
    await toCalendar(page);
    expect(await sel.readMonthHeader(sel.booklyRoot(page))).toBe('Sep 2026');
  });

  it('selects an enabled month and updates the header', async () => {
    page = await openFixture({ startMonth: 'Sep' });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await selectMonth(root, 'Aug');
    expect(await sel.readMonthHeader(root)).toBe('Aug 2026');
  });

  it('waits through a slow month render instead of calling it a revert', async () => {
    page = await openFixture({ startMonth: 'Sep', monthApplyDelayMs: 1_500 });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await sel.openMonthPicker(root);
    await sel.clickMonth(root, 'Aug');
    // Header is still the year view at this instant.
    expect(await sel.readMonthHeader(root)).toBe('2026');
    await sel.waitForMonthHeader(root, 'Aug 2026', 5_000);
    expect(await sel.readMonthHeader(root)).toBe('Aug 2026');
  });

  it('raises SelectorError, not a revert, when the header never becomes a month', async () => {
    page = await openFixture({ startMonth: 'Sep', ignoreMonthClicks: true });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await sel.openMonthPicker(root);
    await sel.clickMonth(root, 'Aug');
    await expect(sel.waitForMonthHeader(root, 'Aug 2026', 800)).rejects.toThrow(sel.SelectorError);
  });

  it('reports a revert when the calendar settles on a different month', async () => {
    page = await openFixture({ startMonth: 'Sep', revertToMonth: 'Sep', revertAfterMs: 100 });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await sel.openMonthPicker(root);
    await sel.clickMonth(root, 'Oct');
    await expect(sel.waitForMonthHeader(root, 'Oct 2026', 2_000)).rejects.toThrow(
      sel.MonthRevertedError,
    );
  });

  it('refuses to click a month that is disabled', async () => {
    page = await openFixture({ startMonth: 'Sep', enabledMonths: ['Jul', 'Sep', 'Oct'] });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await sel.openMonthPicker(root);
    await expect(sel.clickMonth(root, 'Aug')).rejects.toThrow(sel.MonthUnavailableError);
  });

  it('throws a SelectorError when the month is not in the picker at all', async () => {
    page = await openFixture({ startMonth: 'Sep' });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await sel.openMonthPicker(root);
    await page.evaluate(() => {
      const picker = document.getElementById('month-picker')!;
      Array.from(picker.children).forEach((c) => {
        if (c.textContent?.trim() === 'Aug') c.remove();
      });
    });
    await expect(sel.clickMonth(root, 'Aug')).rejects.toThrow(sel.SelectorError);
  });
});

describe('holdMonth — the anti-revert guard', () => {
  it('resolves when the header stays put', async () => {
    page = await openFixture({ startMonth: 'Sep' });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await selectMonth(root, 'Aug');
    await expect(sel.holdMonth(root, 'Aug 2026', 1500)).resolves.toBeUndefined();
  });

  it('throws MonthRevertedError when the widget snaps back, as the live site does', async () => {
    page = await openFixture({ startMonth: 'Sep', revertToMonth: 'Sep', revertAfterMs: 800 });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await selectMonth(root, 'Aug');
    await expect(sel.holdMonth(root, 'Aug 2026', 3000)).rejects.toThrow(sel.MonthRevertedError);
  });

  it('names both the expected and the actual month in the error', async () => {
    page = await openFixture({ startMonth: 'Sep', revertToMonth: 'Sep', revertAfterMs: 900 });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await selectMonth(root, 'Aug');
    await expect(sel.holdMonth(root, 'Aug 2026', 2500)).rejects.toThrow(/Aug 2026[\s\S]*Sep 2026/);
  });

  it('would have passed a naive short wait — proving the hold duration matters', async () => {
    page = await openFixture({ startMonth: 'Sep', revertToMonth: 'Sep', revertAfterMs: 1500 });
    await toCalendar(page);
    const root = sel.booklyRoot(page);
    await selectMonth(root, 'Aug');
    await expect(sel.holdMonth(root, 'Aug 2026', 300)).resolves.toBeUndefined();
    await expect(sel.holdMonth(root, 'Aug 2026', 2500)).rejects.toThrow(sel.MonthRevertedError);
  });
});

describe('extractDayCells', () => {
  it('returns unavailable cells too, even though they have no role attribute', async () => {
    page = await openFixture({ startMonth: 'Aug', availableDays: [14, 16] });
    await toCalendar(page);
    const cells = await sel.extractDayCells(sel.booklyRoot(page));
    const currentMonth = cells.filter((c) => c.classes.includes('bookly-calendar-current-month-mark'));
    expect(currentMonth).toHaveLength(31);
  });

  it('would under-count if it selected on [role=button] — regression guard', async () => {
    page = await openFixture({ startMonth: 'Aug', availableDays: [14, 16] });
    await toCalendar(page);
    const roleOnly = await page.locator('#day-grid [role="button"]').count();
    expect(roleOnly).toBe(2);
    const cells = await sel.extractDayCells(sel.booklyRoot(page));
    expect(cells.filter((c) => c.classes.includes('bookly-calendar-current-month-mark'))).toHaveLength(31);
  });

  it('reports the disabled attribute alongside the classes', async () => {
    page = await openFixture({ startMonth: 'Aug', availableDays: [14] });
    await toCalendar(page);
    const cells = await sel.extractDayCells(sel.booklyRoot(page));
    const day14 = cells.find((c) => c.text === '14')!;
    const day15 = cells.find((c) => c.text === '15')!;
    expect(day14.disabledAttr).toBe('false');
    expect(day15.disabledAttr).toBe('true');
  });

  it('excludes adjacent-month cells from the current-month set', async () => {
    page = await openFixture({ startMonth: 'Aug', availableDays: [] });
    await toCalendar(page);
    const cells = await sel.extractDayCells(sel.booklyRoot(page));
    expect(cells.length).toBeGreaterThan(31);
    expect(cells.filter((c) => c.classes.includes('bookly-calendar-current-month-mark'))).toHaveLength(31);
  });
});

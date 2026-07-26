import { chromium, type Page } from 'playwright';
import type { Config } from './config.js';
import type { Logger } from './logger.js';
import type { RawDayCell } from './availability.js';
import * as sel from './selectors.js';

/** Why the widget refused to show the requested month. */
export type MonthNotOpenReason =
  | 'month-disabled'
  | 'month-reverted'
  | 'header-changed-during-extraction';

/**
 * A poll either produced a trustworthy grid, or established that the requested
 * month is not open for booking. The latter is a normal, successful outcome —
 * NOT an error — so it is modelled in the return type rather than thrown.
 */
export type ScrapeOutcome =
  | { kind: 'calendar'; cells: RawDayCell[] }
  | { kind: 'month-not-open'; reason: MonthNotOpenReason; detail: string };

/**
 * Executes the ordered flow described in xpath.txt against an already-navigated page.
 * Kept separate from browser lifecycle so it can be exercised against the local fixture.
 */
export async function runBookingFlow(page: Page, cfg: Config, log: Logger): Promise<ScrapeOutcome> {
  // Step 1: consent banner. It overlaps the NEXT button, so this is not optional.
  await sel.dismissCookieBanner(page, log, cfg.cookieWaitMs);

  const root = sel.booklyRoot(page);
  await root.waitFor({ state: 'visible' });

  // Step 2: reservation type (visible select only).
  const { select: typeSelect, label } = await sel.findTicketTypeSelect(root, cfg.ticketType);
  await typeSelect.selectOption({ label });
  log.debug('selected reservation type', { label });

  // Step 3: number of people (visible select only).
  const qtySelect = await sel.findQuantitySelect(root);
  await sel.selectQuantity(qtySelect, cfg.numberOfTickets);
  log.debug('selected quantity', { quantity: cfg.numberOfTickets });

  // Step 4: NEXT, then wait for the calendar rather than sleeping.
  await sel.nextButton(root).click();
  await sel.monthToggle(root).waitFor({ state: 'visible' });
  log.debug('calendar opened', { header: await sel.readMonthHeader(root) });

  const expectedHeader = `${cfg.month} ${cfg.year}`;

  // Step 5: month picker.
  try {
    await sel.openMonthPicker(root);
    await sel.clickMonth(root, cfg.month);
  } catch (err) {
    if (err instanceof sel.MonthUnavailableError) {
      return { kind: 'month-not-open', reason: 'month-disabled', detail: err.message };
    }
    throw err;
  }

  // Let the widget actually apply the month first, so a slow render is not
  // mistaken for a revert. Then hold: the widget shows a slotless month for
  // ~3 s before snapping back, and holding past that is how we tell the two
  // apart. Both return the moment a revert is seen, so this poll ends there.
  try {
    await sel.waitForMonthHeader(root, expectedHeader, cfg.monthSettleMs);
    await sel.holdMonth(root, expectedHeader, cfg.monthLockHoldMs);
  } catch (err) {
    if (err instanceof sel.MonthRevertedError) {
      return { kind: 'month-not-open', reason: 'month-reverted', detail: err.message };
    }
    throw err;
  }
  log.debug('month locked', { month: expectedHeader, holdMs: cfg.monthLockHoldMs });

  // Step 6: read the grid, then re-read the header to catch a late revert.
  const cells = await sel.extractDayCells(root);
  const headerAfter = await sel.readMonthHeader(root);
  if (headerAfter !== expectedHeader) {
    return {
      kind: 'month-not-open',
      reason: 'header-changed-during-extraction',
      detail: `Calendar changed from "${expectedHeader}" to "${headerAfter}" while the grid was being read.`,
    };
  }

  log.debug('extracted candidate cells', { count: cells.length, month: expectedHeader });
  return { kind: 'calendar', cells };
}

/** Launches a browser, runs one flow, and always closes the browser. */
export async function scrapeAvailability(cfg: Config, log: Logger): Promise<ScrapeOutcome> {
  const browser = await chromium.launch({ headless: cfg.headless });
  try {
    const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
    const page = await context.newPage();
    page.setDefaultTimeout(cfg.navigationTimeoutMs);
    page.setDefaultNavigationTimeout(cfg.navigationTimeoutMs);
    log.debug('navigating', { url: cfg.url });
    await page.goto(cfg.url, { waitUntil: 'domcontentloaded' });
    return await runBookingFlow(page, cfg, log);
  } finally {
    await browser.close();
  }
}

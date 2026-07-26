import type { Locator, Page } from 'playwright';
import type { MonthAbbrev } from './config.js';
import { CURRENT_MONTH_CLASS, DISABLED_CLASS, type RawDayCell } from './availability.js';
import type { Logger } from './logger.js';

export class SelectorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SelectorError';
  }
}

/**
 * The requested month exists in the picker but Bookly has disabled it.
 * Means "no bookable slots in that month", not a malfunction.
 */
export class MonthUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MonthUnavailableError';
  }
}

/**
 * The widget snapped back to a different month after we selected ours.
 * Measured behaviour: this is how the site says "that month has no slots".
 */
export class MonthRevertedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MonthRevertedError';
  }
}

// Stable Bookly hook classes. The form's id contains a per-render hash and must
// never be used. See "Verified DOM Facts" in resources/PROMPT.md.
export const BOOKLY_ROOT = '.bookly-form';
export const CALENDAR = '.bookly-js-slot-calendar';
export const MONTH_TOGGLE = '.bookly-calendar-middle-button-mark';
export const DAY_CELL = `.${CURRENT_MONTH_CLASS}`;
export const NEXT_BUTTON = '.bookly-js-next-step';
export const COOKIE_CONTAINER = '#cmplz-cookiebanner-container';
export const COOKIE_SHOW_CLASS = 'cmplz-show';
/** Complianz's own class on the accept button — stable across its themes. */
export const COOKIE_ACCEPT = '.cmplz-accept';

export function booklyRoot(page: Page): Locator {
  return page.locator(BOOKLY_ROOT).first();
}

/** xpath.txt step 1. Returns true only if the banner was actually shown and accepted. */
export async function dismissCookieBanner(page: Page, log: Logger, waitMs: number): Promise<boolean> {
  const shown = page.locator(
    `${COOKIE_CONTAINER}.${COOKIE_SHOW_CLASS}, ${COOKIE_CONTAINER} .${COOKIE_SHOW_CLASS}`,
  );
  if ((await shown.count()) === 0) {
    log.debug('consent banner not shown, skipping');
    return false;
  }
  // Complianz renders the banner progressively, so the button can lag the
  // container's cmplz-show class. Wait for it rather than sampling once.
  const byClass = page.locator(`${COOKIE_CONTAINER} ${COOKIE_ACCEPT}`).first();
  const byName = page
    .locator(COOKIE_CONTAINER)
    .getByRole('button', { name: /^\s*(accept|agree|allow)/i })
    .first();

  let accept = byClass;
  try {
    await byClass.waitFor({ state: 'visible', timeout: 10_000 });
  } catch {
    accept = byName;
    try {
      await byName.waitFor({ state: 'visible', timeout: 5_000 });
    } catch {
      throw new SelectorError(
        `Consent banner is shown but no accept button could be found (tried "${COOKIE_CONTAINER} ${COOKIE_ACCEPT}" and an accessible-name match).`,
      );
    }
  }
  await accept.click();
  if (waitMs > 0) await page.waitForTimeout(waitMs);
  log.info('accepted consent banner');
  return true;
}

/**
 * The form renders each control twice — a stale hidden native select plus the visible
 * one. The hidden reservation-type select is in Spanish and still matches "individual",
 * so every select lookup must be restricted to what the user can actually see.
 */
export async function visibleSelects(root: Locator): Promise<Locator[]> {
  const all = root.locator('select');
  const count = await all.count();
  const out: Locator[] = [];
  for (let i = 0; i < count; i += 1) {
    const s = all.nth(i);
    if (await s.isVisible()) out.push(s);
  }
  return out;
}

/** xpath.txt step 2. Returns the select plus the full label to pass to selectOption. */
export async function findTicketTypeSelect(
  root: Locator,
  needle: string,
): Promise<{ select: Locator; label: string }> {
  const wanted = needle.toLowerCase();
  for (const select of await visibleSelects(root)) {
    const labels = (await select.locator('option').allTextContents()).map((l) => l.trim());
    const label = labels.find((l) => l.toLowerCase().includes(wanted));
    if (label) return { select, label };
  }
  throw new SelectorError(
    `No visible <select> in the Bookly form has an option containing "${needle}".`,
  );
}

/** xpath.txt step 3. The quantity select is the visible one whose options are all numeric. */
export async function findQuantitySelect(root: Locator): Promise<Locator> {
  for (const select of await visibleSelects(root)) {
    const labels = (await select.locator('option').allTextContents())
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (labels.length > 0 && labels.every((l) => /^\d+$/.test(l))) return select;
  }
  throw new SelectorError('No visible all-numeric quantity <select> found in the Bookly form.');
}

export async function selectQuantity(select: Locator, count: number): Promise<void> {
  const labels = (await select.locator('option').allTextContents()).map((l) => l.trim());
  const wanted = String(count);
  const chosen = labels.find((l) => l === wanted);
  if (!chosen) {
    throw new SelectorError(`Quantity ${count} is not offered. Available options: ${labels.join(' | ')}`);
  }
  await select.selectOption({ label: chosen });
}

/** xpath.txt step 4. Two hidden mobile variants share the class, so filter to visible. */
export function nextButton(root: Locator): Locator {
  return root.locator(`${NEXT_BUTTON}:visible`);
}

export function monthToggle(root: Locator): Locator {
  return root.locator(MONTH_TOGGLE).first();
}

export async function readMonthHeader(root: Locator): Promise<string> {
  return (await monthToggle(root).innerText()).trim();
}

/** xpath.txt step 5, first click. */
export async function openMonthPicker(root: Locator): Promise<void> {
  await monthToggle(root).click();
}

/**
 * xpath.txt step 5, second click. Disabled month entries carry no `role`
 * attribute on the live site, so absence of the role is the availability signal.
 */
export async function clickMonth(root: Locator, month: MonthAbbrev): Promise<void> {
  const entry = root.locator(`${CALENDAR} div:has(> span:text-is("${month}"))`).first();
  if ((await entry.count()) === 0) {
    throw new SelectorError(`Month "${month}" is not present in the calendar's month picker.`);
  }
  const role = await entry.getAttribute('role');
  const classes = (await entry.getAttribute('class')) ?? '';
  if (role !== 'button' || classes.includes(DISABLED_CLASS)) {
    throw new MonthUnavailableError(
      `Month "${month}" is disabled in the picker — the widget is offering no slots for it.`,
    );
  }
  await entry.click();
}

/** e.g. "Sep 2026". The year-only view ("2026") deliberately does not match. */
const MONTH_HEADER_RE = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{4}$/;

export function looksLikeMonthHeader(text: string): boolean {
  return MONTH_HEADER_RE.test(text.trim());
}

/**
 * Wait for the calendar to actually apply the month we clicked, before judging
 * whether it sticks. Without this, a widget that is merely slow would be
 * misread as an instant revert.
 *
 * Distinguishes two very different endings:
 *  - settled on some other month  -> MonthRevertedError (no slots; normal)
 *  - never became a month view at all -> SelectorError (the click did not take;
 *    genuine breakage, and must stay loud rather than look like "no slots")
 */
export async function waitForMonthHeader(
  root: Locator,
  expectedHeader: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let actual = '';
  for (;;) {
    actual = await readMonthHeader(root);
    if (actual === expectedHeader) return;
    if (Date.now() >= deadline) break;
    await root.page().waitForTimeout(200);
  }

  if (looksLikeMonthHeader(actual)) {
    throw new MonthRevertedError(
      `Calendar never settled on "${expectedHeader}" — it reads "${actual}". The widget reverts when the requested month has no bookable slots.`,
    );
  }
  throw new SelectorError(
    `Calendar header never became a month view after selecting "${expectedHeader}"; it still reads "${actual}". The month click probably did not register.`,
  );
}

/**
 * The live widget displays the selected month for ~3 s and then reverts when that
 * month has no bookable slots, so a short wait proves nothing. Poll the header for
 * the whole hold window and bail the instant it diverges — which is also why a
 * "no availability" poll finishes as soon as the revert happens rather than
 * running out the full window.
 */
export async function holdMonth(root: Locator, expectedHeader: string, holdMs: number): Promise<void> {
  const deadline = Date.now() + holdMs;
  for (;;) {
    const actual = await readMonthHeader(root);
    if (actual !== expectedHeader) {
      throw new MonthRevertedError(
        `Calendar did not stay on "${expectedHeader}" — it now reads "${actual}". The widget reverts when the requested month has no bookable slots.`,
      );
    }
    if (Date.now() >= deadline) return;
    await root.page().waitForTimeout(250);
  }
}

/**
 * xpath.txt step 6. Collects every numeric-looking cell in the calendar; the pure
 * parser filters to the current month. Deliberately does NOT select on
 * [role="button"] — unavailable cells have no role and would silently vanish.
 */
export async function extractDayCells(root: Locator): Promise<RawDayCell[]> {
  return root.locator(`${CALENDAR} div`).evaluateAll((els) =>
    els
      .filter((el) => /^\s*\d{1,2}\s*$/.test(el.textContent ?? ''))
      .map((el) => ({
        text: (el.textContent ?? '').trim(),
        classes: Array.from(el.classList),
        disabledAttr: el.getAttribute('disabled'),
      })),
  );
}

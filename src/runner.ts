import type { Config } from './config.js';
import type { Logger } from './logger.js';
import type { Notification, NtfyOptions } from './notifier.js';
import {
  assertPlausibleCalendar,
  daysInMonth,
  findAvailableWantedDays,
  parseDayCells,
} from './availability.js';
import type { ScrapeOutcome } from './scraper.js';
import type { FailureTracker } from './failureTracker.js';

export interface RunnerDeps {
  scrape: (cfg: Config, log: Logger) => Promise<ScrapeOutcome>;
  notify: (opts: NtfyOptions, n: Notification) => Promise<void>;
  log: Logger;
  tracker: FailureTracker;
}

/** Notification delivery must never derail the check loop or the failure counter. */
async function safeNotify(deps: RunnerDeps, cfg: Config, n: Notification): Promise<void> {
  try {
    await deps.notify(cfg.ntfy, n);
    deps.log.debug('notification sent', { title: n.title });
  } catch (err) {
    deps.log.error('notification failed', { error: (err as Error).message, title: n.title });
  }
}

/** Runs exactly one check. Never throws. */
export async function runCheck(cfg: Config, deps: RunnerDeps): Promise<void> {
  const monthLabel = `${cfg.month} ${cfg.year}`;

  /**
   * Only call once a trustworthy verdict has been reached. Calling it merely
   * because the scrape returned would reset the streak on every run, so a
   * persistently unparseable calendar could never reach the alert threshold.
   */
  const noteWorkingCheck = async (): Promise<void> => {
    if (!deps.tracker.recordSuccess()) return;
    await safeNotify(deps, cfg, {
      title: 'Ticket checker recovered',
      message: 'The checker is reading the calendar again after a run of failures.',
      priority: 'low',
      tags: ['white_check_mark'],
    });
  };

  try {
    const outcome = await deps.scrape(cfg, deps.log);

    // The widget refuses to stay on a month it has no slots for. That is a
    // definitive "nothing available" answer, not a malfunction — log and stop.
    if (outcome.kind === 'month-not-open') {
      await noteWorkingCheck();
      deps.log.info('configured month is not open for booking', {
        month: monthLabel,
        reason: outcome.reason,
        detail: outcome.detail,
      });
      return;
    }

    const cells = parseDayCells(outcome.cells);

    // The grid must be the right size for the month we asked for. A 30-cell grid
    // for August means we are looking at some other month and must not report it.
    assertPlausibleCalendar(cells, daysInMonth(cfg.month, cfg.year));

    const availableDays = findAvailableWantedDays(cells, cfg.days);

    // Everything below this line is a verified read of the requested month.
    await noteWorkingCheck();

    if (availableDays.length === 0) {
      deps.log.info('no wanted dates available', { month: monthLabel, wanted: cfg.days });
      return;
    }

    const daysText = availableDays.join(', ');
    deps.log.info('wanted dates available', { month: monthLabel, days: availableDays });
    await safeNotify(deps, cfg, {
      title: `Tickets available: ${monthLabel} — ${daysText}`,
      message:
        `${cfg.numberOfTickets} x "${cfg.ticketType}" appears bookable on ${monthLabel}: ${daysText}.\n` +
        `Open the booking page to grab them.`,
      priority: cfg.ntfy.priority,
      tags: ['tada', 'ticket'],
      clickUrl: cfg.url,
    });
  } catch (err) {
    const error = err as Error;
    const shouldAlert = deps.tracker.recordFailure();
    deps.log.error('check failed', {
      error: error.message,
      name: error.name,
      month: monthLabel,
      consecutiveFailures: deps.tracker.consecutiveFailures,
    });
    if (shouldAlert) {
      await safeNotify(deps, cfg, {
        title: 'Ticket checker is failing',
        message: `${deps.tracker.consecutiveFailures} consecutive failed checks.\nLatest error (${error.name}): ${error.message}`,
        priority: 'low',
        tags: ['warning'],
      });
    }
  }
}

import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/logger.js';
import { FailureTracker } from '../src/failureTracker.js';
import { runCheck, type RunnerDeps } from '../src/runner.js';
import { CURRENT_MONTH_CLASS, DISABLED_CLASS, type RawDayCell } from '../src/availability.js';
import type { ScrapeOutcome } from '../src/scraper.js';
import type { Config } from '../src/config.js';
import type { Notification, NtfyOptions } from '../src/notifier.js';

const CFG: Config = {
  url: 'https://public.tiketa.eus/gaztelugatxe/?lang=en',
  ticketType: 'Individual',
  numberOfTickets: 2,
  month: 'Aug',
  year: 2026,
  days: [14, 15, 16],
  intervalSeconds: 900,
  jitterSeconds: 0,
  headless: true,
  navigationTimeoutMs: 60_000,
  cookieWaitMs: 0,
  monthSettleMs: 0,
  monthLockHoldMs: 0,
  failureAlertThreshold: 3,
  ntfy: { server: 'https://ntfy.sh', topic: 'dragonstone-alerts', priority: 'high' },
};

/** Builds a `length`-day month where `open` days are bookable. */
function rawMonth(open: number[], length = 31): RawDayCell[] {
  return Array.from({ length }, (_, i) => {
    const day = i + 1;
    const isOpen = open.includes(day);
    const classes = ['bookly:h-10', CURRENT_MONTH_CLASS];
    if (!isOpen) classes.push(DISABLED_CLASS);
    return { text: String(day), classes, disabledAttr: isOpen ? 'false' : 'true' };
  });
}

function calendar(open: number[], length = 31): ScrapeOutcome {
  return { kind: 'calendar', cells: rawMonth(open, length) };
}

const NOT_OPEN: ScrapeOutcome = {
  kind: 'month-not-open',
  reason: 'month-reverted',
  detail: 'Calendar did not stay on "Aug 2026" — it now reads "Sep 2026".',
};

function makeDeps(overrides: Partial<RunnerDeps> = {}): RunnerDeps & {
  sent: { opts: NtfyOptions; n: Notification }[];
  lines: string[];
} {
  const sent: { opts: NtfyOptions; n: Notification }[] = [];
  const lines: string[] = [];
  return {
    scrape: vi.fn(async () => calendar([])),
    notify: vi.fn(async (opts: NtfyOptions, n: Notification) => {
      sent.push({ opts, n });
    }),
    log: createLogger('debug', (l) => lines.push(l)),
    tracker: new FailureTracker(CFG.failureAlertThreshold),
    ...overrides,
    sent,
    lines,
  };
}

describe('runCheck — availability path', () => {
  it('sends no notification when no wanted day is open', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => calendar([1, 2, 30])) });
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(0);
  });

  it('notifies once listing every open wanted day', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => calendar([14, 16])) });
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(1);
    expect(deps.sent[0]!.n.title).toContain('Aug 2026');
    expect(deps.sent[0]!.n.title).toContain('14');
    expect(deps.sent[0]!.n.title).toContain('16');
    expect(deps.sent[0]!.n.clickUrl).toBe(CFG.url);
  });

  it('notifies again on the next poll while the date stays open', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => calendar([15])) });
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(2);
  });

  it('passes the configured ntfy options through', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => calendar([14])) });
    await runCheck(CFG, deps);
    expect(deps.sent[0]!.opts).toEqual(CFG.ntfy);
  });
});

describe('runCheck — month-not-open is quiet and successful', () => {
  it('sends no notification at all', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => NOT_OPEN) });
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(0);
  });

  it('does not count as a failure, however many times it repeats', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => NOT_OPEN) });
    for (let i = 0; i < 10; i += 1) await runCheck(CFG, deps);
    expect(deps.tracker.consecutiveFailures).toBe(0);
    expect(deps.sent).toHaveLength(0);
  });

  it('logs the reason at info level for diagnosis', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => NOT_OPEN) });
    await runCheck(CFG, deps);
    const entry = deps.lines.map((l) => JSON.parse(l) as Record<string, unknown>).find(
      (e) => e.msg === 'configured month is not open for booking',
    );
    expect(entry).toBeDefined();
    expect(entry!.level).toBe('info');
    expect(entry!.reason).toBe('month-reverted');
  });

  it('clears an existing failure streak and sends the recovery notice', async () => {
    const scrape = vi
      .fn<RunnerDeps['scrape']>()
      .mockRejectedValueOnce(new Error('a'))
      .mockRejectedValueOnce(new Error('b'))
      .mockRejectedValueOnce(new Error('c'))
      .mockResolvedValueOnce(NOT_OPEN);
    const deps = makeDeps({ scrape });
    for (let i = 0; i < 4; i += 1) await runCheck(CFG, deps);
    expect(deps.tracker.consecutiveFailures).toBe(0);
    expect(deps.sent).toHaveLength(2);
    expect(deps.sent[1]!.n.title).toMatch(/recovered/i);
  });
});

describe('runCheck — failure path', () => {
  it('never throws when the scrape throws', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => { throw new Error('boom'); }) });
    await expect(runCheck(CFG, deps)).resolves.toBeUndefined();
  });

  it('stays quiet below the failure threshold', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => { throw new Error('boom'); }) });
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(0);
  });

  it('sends a low-priority alert once the threshold is reached', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => { throw new Error('boom'); }) });
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(1);
    expect(deps.sent[0]!.n.priority).toBe('low');
    expect(deps.sent[0]!.n.message).toContain('boom');
  });

  it('rejects a 30-day grid for a 31-day month — the month-revert signature', async () => {
    const deps = makeDeps({ scrape: vi.fn(async () => calendar([14, 15, 16], 30)) });
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(0);
    expect(deps.tracker.consecutiveFailures).toBe(1);
  });

  it('treats an implausible calendar as a failure rather than "nothing available"', async () => {
    const deps = makeDeps({
      scrape: vi.fn(async () => ({ kind: 'calendar', cells: rawMonth([]).slice(0, 5) }) as ScrapeOutcome),
    });
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(1);
    expect(deps.sent[0]!.n.title).toMatch(/failing/i);
  });

  it('sends a recovery notice after a run of alerting failures succeeds', async () => {
    const scrape = vi
      .fn<RunnerDeps['scrape']>()
      .mockRejectedValueOnce(new Error('a'))
      .mockRejectedValueOnce(new Error('b'))
      .mockRejectedValueOnce(new Error('c'))
      .mockResolvedValueOnce(calendar([]));
    const deps = makeDeps({ scrape });
    for (let i = 0; i < 4; i += 1) await runCheck(CFG, deps);
    expect(deps.sent).toHaveLength(2);
    expect(deps.sent[1]!.n.title).toMatch(/recovered/i);
  });

  it('does not count a notifier outage as a scrape failure', async () => {
    const deps = makeDeps({
      scrape: vi.fn(async () => calendar([14])),
      notify: vi.fn(async () => { throw new Error('ntfy down'); }),
    });
    await runCheck(CFG, deps);
    expect(deps.tracker.consecutiveFailures).toBe(0);
    expect(deps.lines.some((l) => l.includes('ntfy down'))).toBe(true);
  });
});

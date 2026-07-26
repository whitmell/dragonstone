import { loadConfig } from './config.js';
import { createLogger, type LogLevel } from './logger.js';
import { sendNtfy } from './notifier.js';
import { scrapeAvailability } from './scraper.js';
import { FailureTracker } from './failureTracker.js';
import { runCheck, type RunnerDeps } from './runner.js';
import { createAbortableSleep, runForever } from './scheduler.js';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const once = args.includes('--once');
  const configPath = args.find((a) => !a.startsWith('--')) ?? 'config.json';

  const level = (process.env.LOG_LEVEL as LogLevel | undefined) ?? 'info';
  const log = createLogger(level);

  const cfg = await loadConfig(configPath);

  const controller = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      log.info('shutdown requested', { signal: sig });
      controller.abort();
    });
  }

  const deps: RunnerDeps = {
    scrape: scrapeAvailability,
    notify: sendNtfy,
    log,
    tracker: new FailureTracker(cfg.failureAlertThreshold),
  };

  log.info('starting ticket monitor', {
    url: cfg.url,
    ticketType: cfg.ticketType,
    numberOfTickets: cfg.numberOfTickets,
    month: `${cfg.month} ${cfg.year}`,
    days: cfg.days,
    intervalSeconds: cfg.intervalSeconds,
    jitterSeconds: cfg.jitterSeconds,
    headless: cfg.headless,
    once,
  });

  if (once) {
    await runCheck(cfg, deps);
    return;
  }

  await runForever(
    cfg,
    () => runCheck(cfg, deps),
    { sleep: createAbortableSleep(controller.signal), random: Math.random, log },
    controller.signal,
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});

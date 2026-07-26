import type { Config } from './config.js';
import type { Logger } from './logger.js';

export interface SchedulerDeps {
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  log: Logger;
}

/** A sleep that returns early when the process is asked to shut down. */
export function createAbortableSleep(signal: AbortSignal): (ms: number) => Promise<void> {
  return (ms: number) =>
    new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      signal.addEventListener('abort', finish, { once: true });
    });
}

/**
 * Runs `runOnce` immediately and then every intervalSeconds (+ up to jitterSeconds).
 * A rejection from `runOnce` is swallowed so a single bad iteration cannot kill the loop.
 */
export async function runForever(
  cfg: Config,
  runOnce: () => Promise<void>,
  deps: SchedulerDeps,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await runOnce();
    } catch (err) {
      deps.log.error('unhandled error in check', { error: (err as Error).message });
    }
    if (signal.aborted) break;

    const jitter = Math.floor(deps.random() * (cfg.jitterSeconds + 1));
    const seconds = cfg.intervalSeconds + jitter;
    deps.log.info('sleeping until next check', { seconds });
    await deps.sleep(seconds * 1000);
  }
  deps.log.info('scheduler stopped');
}

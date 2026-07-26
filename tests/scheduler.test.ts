import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/logger.js';
import { createAbortableSleep, runForever, type SchedulerDeps } from '../src/scheduler.js';
import type { Config } from '../src/config.js';

const CFG = {
  intervalSeconds: 900,
  jitterSeconds: 0,
} as unknown as Config;

function deps(random = () => 0): SchedulerDeps & { slept: number[] } {
  const slept: number[] = [];
  return {
    sleep: async (ms: number) => {
      slept.push(ms);
    },
    random,
    log: createLogger('error', () => {}),
    slept,
  };
}

/** Aborts the controller after `n` invocations so the loop terminates. */
function runOnceAfter(controller: AbortController, n: number) {
  let calls = 0;
  return vi.fn(async () => {
    calls += 1;
    if (calls >= n) controller.abort();
  });
}

describe('runForever', () => {
  it('runs the check immediately without sleeping first', async () => {
    const c = new AbortController();
    const d = deps();
    const run = runOnceAfter(c, 1);
    await runForever(CFG, run, d, c.signal);
    expect(run).toHaveBeenCalledTimes(1);
    expect(d.slept).toEqual([]);
  });

  it('sleeps the configured interval between checks', async () => {
    const c = new AbortController();
    const d = deps();
    await runForever(CFG, runOnceAfter(c, 3), d, c.signal);
    expect(d.slept).toEqual([900_000, 900_000]);
  });

  it('adds jitter drawn from random()', async () => {
    const c = new AbortController();
    const d = deps(() => 0.5);
    await runForever({ ...CFG, jitterSeconds: 120 } as Config, runOnceAfter(c, 2), d, c.signal);
    expect(d.slept).toEqual([960_000]);
  });

  it('does not run at all when already aborted', async () => {
    const c = new AbortController();
    c.abort();
    const run = vi.fn(async () => {});
    await runForever(CFG, run, deps(), c.signal);
    expect(run).not.toHaveBeenCalled();
  });

  it('keeps looping when runOnce rejects', async () => {
    const c = new AbortController();
    let calls = 0;
    const run = vi.fn(async () => {
      calls += 1;
      if (calls >= 3) c.abort();
      throw new Error('should not stop the loop');
    });
    await expect(runForever(CFG, run, deps(), c.signal)).resolves.toBeUndefined();
    expect(run).toHaveBeenCalledTimes(3);
  });
});

describe('createAbortableSleep', () => {
  it('resolves after the delay', async () => {
    const c = new AbortController();
    const start = Date.now();
    await createAbortableSleep(c.signal)(60);
    expect(Date.now() - start).toBeGreaterThanOrEqual(45);
  });

  it('resolves immediately when aborted mid-sleep', async () => {
    const c = new AbortController();
    const start = Date.now();
    const p = createAbortableSleep(c.signal)(10_000);
    c.abort();
    await p;
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});

import { describe, expect, it } from 'vitest';
import { FailureTracker } from '../src/failureTracker.js';

describe('FailureTracker', () => {
  it('starts at zero consecutive failures', () => {
    expect(new FailureTracker(3).consecutiveFailures).toBe(0);
  });

  it('does not alert before the threshold is reached', () => {
    const t = new FailureTracker(3);
    expect(t.recordFailure()).toBe(false);
    expect(t.recordFailure()).toBe(false);
  });

  it('alerts exactly at the threshold', () => {
    const t = new FailureTracker(3);
    t.recordFailure();
    t.recordFailure();
    expect(t.recordFailure()).toBe(true);
  });

  it('re-alerts every `threshold` further failures, not on every one', () => {
    const t = new FailureTracker(3);
    const alerts = Array.from({ length: 9 }, () => t.recordFailure());
    expect(alerts).toEqual([false, false, true, false, false, true, false, false, true]);
  });

  it('resets the streak on success', () => {
    const t = new FailureTracker(2);
    t.recordFailure();
    t.recordSuccess();
    expect(t.consecutiveFailures).toBe(0);
    expect(t.recordFailure()).toBe(false);
  });

  it('reports recovery only when the alerting threshold had been crossed', () => {
    const t = new FailureTracker(2);
    expect(t.recordSuccess()).toBe(false);
    t.recordFailure();
    expect(t.recordSuccess()).toBe(false);
    t.recordFailure();
    t.recordFailure();
    expect(t.recordSuccess()).toBe(true);
  });

  it('honours a threshold of 1', () => {
    const t = new FailureTracker(1);
    expect(t.recordFailure()).toBe(true);
    expect(t.recordFailure()).toBe(true);
  });
});

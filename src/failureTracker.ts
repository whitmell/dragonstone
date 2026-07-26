/**
 * Counts consecutive failures and decides when to alert. Alerts fire at the
 * threshold and then every `threshold` further failures, so a permanently broken
 * site nags occasionally rather than continuously.
 */
export class FailureTracker {
  private consecutive = 0;

  constructor(private readonly threshold: number) {}

  get consecutiveFailures(): number {
    return this.consecutive;
  }

  /** Returns true if we had previously alerted, i.e. a recovery notice is warranted. */
  recordSuccess(): boolean {
    const wasAlerting = this.consecutive >= this.threshold;
    this.consecutive = 0;
    return wasAlerting;
  }

  /** Returns true if this failure should trigger an alert. */
  recordFailure(): boolean {
    this.consecutive += 1;
    if (this.consecutive < this.threshold) return false;
    return (this.consecutive - this.threshold) % this.threshold === 0;
  }
}

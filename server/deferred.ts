/** Timeout recovery registry: jobs whose first wait exceeded the budget are
 * recovered immediately on `agent.turn.after` via `triggerNow()`, with a
 * low-frequency 60s timer retained purely as a crash/missed-event backstop. */
export class DeferredRegistry {
  private readonly tracked = new Map<string, true>();
  private readonly handlers: { sweep: (jobId: string) => Promise<boolean>; intervalMs?: number };
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private readonly inFlightJobs = new Set<string>();

  constructor(handlers: { sweep: (jobId: string) => Promise<boolean>; intervalMs?: number }) {
    this.handlers = handlers;
  }

  track(jobId: string): void {
    this.tracked.set(jobId, true);
    this.ensureTimer();
  }

  resolve(jobId: string): void {
    this.tracked.delete(jobId);
  }

  has(jobId: string): boolean {
    return this.tracked.has(jobId);
  }

  trackedIds(): string[] {
    return [...this.tracked.keys()];
  }

  count(): number {
    return this.tracked.size;
  }

  /** Event-driven immediate recovery (invoked on `agent.turn.after`) without waiting for 60s sweep. */
  async triggerNow(jobId: string): Promise<boolean> {
    if (!this.tracked.has(jobId) || this.inFlightJobs.has(jobId)) return false;
    this.inFlightJobs.add(jobId);
    try {
      const done = await this.handlers.sweep(jobId);
      if (done) {
        this.tracked.delete(jobId);
        if (!this.tracked.size && this.timer) {
          clearInterval(this.timer);
          this.timer = undefined;
        }
      }
      return done;
    } catch {
      return false;
    } finally {
      this.inFlightJobs.delete(jobId);
    }
  }

  private ensureTimer(): void {
    if (this.timer || this.running) return;
    const intervalMs = this.handlers.intervalMs ?? 60_000;
    this.timer = setInterval(() => {
      void this.sweepOnce();
    }, intervalMs);
    this.timer.unref?.();
  }

  private async sweepOnce(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const jobId of [...this.tracked.keys()]) {
        if (this.inFlightJobs.has(jobId)) continue;
        this.inFlightJobs.add(jobId);
        try {
          const done = await this.handlers.sweep(jobId);
          if (done) this.tracked.delete(jobId);
        } catch {
          // Sweep failures retry on the next tick; the job stays tracked.
        } finally {
          this.inFlightJobs.delete(jobId);
        }
      }
    } finally {
      this.running = false;
      if (!this.tracked.size) {
        clearInterval(this.timer);
        this.timer = undefined;
      } else if (!this.timer) {
        this.ensureTimer();
      }
    }
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.tracked.clear();
    this.inFlightJobs.clear();
  }
}

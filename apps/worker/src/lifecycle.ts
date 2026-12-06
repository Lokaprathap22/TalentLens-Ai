export interface WorkerLifecycleDependencies {
  processNextJob: () => Promise<boolean>;
  processNextEmail: () => Promise<boolean>;
  processNextDeletion?: (() => Promise<boolean>) | undefined;
  pollIntervalMs?: number | undefined;
  shutdownGraceMs?: number | undefined;
  maxJobsPerCycle?: number | undefined;
  maxEmailsPerCycle?: number | undefined;
  onWorkCompleted?: (() => void) | undefined;
  onPollCycleCompleted?: (() => void) | undefined;
  onError?: ((err: unknown) => void) | undefined;
  onShuttingDown?: ((signal: string) => void) | undefined;
  onShutdownDrainTimeout?: ((signal: string) => void) | undefined;
  disconnectDatabase: () => Promise<void>;
  clearReadiness?: (() => void) | undefined;
  stopHeartbeat?: (() => void) | undefined;
}

/**
 * Coordinates the PostgreSQL-backed worker polling loop and bounded graceful
 * shutdown draining on SIGTERM/SIGINT.
 *
 * When a shutdown signal arrives:
 * 1. Stops acquiring any new jobs, emails, or deletion requests immediately.
 * 2. Cancels any idle sleep timer immediately.
 * 3. Awaits completion of the single in-flight operation (if any) up to shutdownGraceMs.
 * 4. Disconnects from PostgreSQL only AFTER in-flight draining completes or times out.
 */
export class WorkerLifecycleController {
  private readonly deps: WorkerLifecycleDependencies;
  private readonly pollIntervalMs: number;
  private readonly shutdownGraceMs: number;
  private readonly maxJobsPerCycle: number;
  private readonly maxEmailsPerCycle: number;

  private running = false;
  private shuttingDown = false;
  private sleepTimer: NodeJS.Timeout | null = null;
  private sleepResolve: (() => void) | null = null;
  private inFlightWork: Promise<unknown> | null = null;
  private loopPromise: Promise<void> | null = null;
  private shutdownPromise: Promise<{ drained: boolean }> | null = null;

  constructor(deps: WorkerLifecycleDependencies) {
    this.deps = deps;
    this.pollIntervalMs = deps.pollIntervalMs ?? 2000;
    this.shutdownGraceMs = deps.shutdownGraceMs ?? 25_000;
    this.maxJobsPerCycle = deps.maxJobsPerCycle ?? 5;
    this.maxEmailsPerCycle = deps.maxEmailsPerCycle ?? 10;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public start(): Promise<void> {
    if (this.loopPromise) {
      return this.loopPromise;
    }
    this.running = true;
    this.loopPromise = this.runLoop();
    return this.loopPromise;
  }

  private async runTracked<T>(fn: () => Promise<T>): Promise<T> {
    const task = fn();
    this.inFlightWork = task;
    try {
      return await task;
    } finally {
      if (this.inFlightWork === task) {
        this.inFlightWork = null;
      }
    }
  }

  private waitForNextPoll(): Promise<void> {
    if (!this.running) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.sleepResolve = resolve;
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = null;
        this.sleepResolve = null;
        resolve();
      }, this.pollIntervalMs);
    });
  }

  private wakeSleep(): void {
    if (this.sleepTimer) {
      clearTimeout(this.sleepTimer);
      this.sleepTimer = null;
    }
    if (this.sleepResolve) {
      const resolve = this.sleepResolve;
      this.sleepResolve = null;
      resolve();
    }
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      try {
        let processed = true;
        let jobBatchCount = 0;
        while (processed && this.running && jobBatchCount < this.maxJobsPerCycle) {
          processed = await this.runTracked(() => this.deps.processNextJob());
          if (processed) {
            jobBatchCount += 1;
            if (this.running) {
              this.deps.onWorkCompleted?.();
            }
          }
        }

        let emailProcessed = true;
        let emailBatchCount = 0;
        while (emailProcessed && this.running && emailBatchCount < this.maxEmailsPerCycle) {
          emailProcessed = await this.runTracked(() => this.deps.processNextEmail());
          if (emailProcessed) {
            emailBatchCount += 1;
            if (this.running) {
              this.deps.onWorkCompleted?.();
            }
          }
        }

        if (this.deps.processNextDeletion) {
          const runDeletion = this.deps.processNextDeletion;
          let deletionProcessed = true;
          let deletionBatchCount = 0;
          const maxDeletionsPerCycle = 10;
          while (deletionProcessed && this.running && deletionBatchCount < maxDeletionsPerCycle) {
            deletionProcessed = await this.runTracked(() => runDeletion());
            if (deletionProcessed) {
              deletionBatchCount += 1;
              if (this.running) {
                this.deps.onWorkCompleted?.();
              }
            }
          }
        }

        if (this.running) {
          this.deps.onPollCycleCompleted?.();
        }
      } catch (err) {
        if (this.running) {
          this.deps.onError?.(err);
        }
      }

      if (this.running) {
        await this.waitForNextPoll();
      }
    }
  }

  public async shutdown(signal: string): Promise<{ drained: boolean }> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shuttingDown = true;
    this.running = false;
    this.wakeSleep();

    this.shutdownPromise = (async () => {
      this.deps.stopHeartbeat?.();
      this.deps.onShuttingDown?.(signal);

      let drained = true;
      const pending = this.loopPromise ?? this.inFlightWork;

      if (pending) {
        let graceTimer: NodeJS.Timeout | null = null;
        const graceResult = await Promise.race([
          pending.then(() => 'drained' as const).catch(() => 'drained' as const),
          new Promise<'timeout'>((resolve) => {
            graceTimer = setTimeout(() => resolve('timeout'), this.shutdownGraceMs);
          }),
        ]);
        if (graceTimer) {
          clearTimeout(graceTimer);
        }
        if (graceResult === 'timeout') {
          drained = false;
          this.deps.onShutdownDrainTimeout?.(signal);
        }
      }

      this.deps.clearReadiness?.();
      await this.deps.disconnectDatabase().catch(() => undefined);
      return { drained };
    })();

    return this.shutdownPromise;
  }

  public isShuttingDown(): boolean {
    return this.shuttingDown;
  }
}

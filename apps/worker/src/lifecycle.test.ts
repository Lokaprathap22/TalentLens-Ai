import { describe, expect, it, vi } from 'vitest';
import { WorkerLifecycleController } from './lifecycle.js';

describe('WorkerLifecycleController — Graceful SIGTERM/SIGINT Shutdown & Draining', () => {
  it('exits immediately on SIGTERM while idle (waking sleep timer and disconnecting DB)', async () => {
    const disconnectDatabase = vi.fn(async () => undefined);
    const clearReadiness = vi.fn();
    const stopHeartbeat = vi.fn();
    let pollCycles = 0;
    let firstCycleDone!: () => void;
    const reachedIdle = new Promise<void>((resolve) => {
      firstCycleDone = resolve;
    });

    const controller = new WorkerLifecycleController({
      processNextJob: vi.fn(async () => false),
      processNextEmail: vi.fn(async () => false),
      processNextDeletion: vi.fn(async () => false),
      pollIntervalMs: 60_000, // Long sleep proves wakeSleep cancels timer promptly
      shutdownGraceMs: 5_000,
      onPollCycleCompleted: () => {
        pollCycles += 1;
        if (pollCycles === 1) firstCycleDone();
      },
      disconnectDatabase,
      clearReadiness,
      stopHeartbeat,
    });

    const loopPromise = controller.start();
    await reachedIdle;

    const result = await controller.shutdown('SIGTERM');
    await loopPromise;

    expect(result.drained).toBe(true);
    expect(stopHeartbeat).toHaveBeenCalledTimes(1);
    expect(clearReadiness).toHaveBeenCalledTimes(1);
    expect(disconnectDatabase).toHaveBeenCalledTimes(1);
    expect(controller.isRunning()).toBe(false);
  });

  it('drains in-flight job on SIGTERM before disconnecting DB and acquires no subsequent jobs', async () => {
    let releaseJob!: () => void;
    let jobStarted!: () => void;
    const jobStartedPromise = new Promise<void>((resolve) => {
      jobStarted = resolve;
    });
    const events: string[] = [];

    const processNextJob = vi.fn(async () => {
      events.push('job-start');
      jobStarted();
      await new Promise<void>((resolve) => {
        releaseJob = resolve;
      });
      events.push('job-done');
      return true;
    });

    const disconnectDatabase = vi.fn(async () => {
      events.push('db-disconnect');
    });

    const controller = new WorkerLifecycleController({
      processNextJob,
      processNextEmail: vi.fn(async () => false),
      pollIntervalMs: 50,
      shutdownGraceMs: 5_000,
      disconnectDatabase,
    });

    const loopPromise = controller.start();
    await jobStartedPromise;

    // Trigger SIGTERM mid-flight
    const shutdownPromise = controller.shutdown('SIGTERM');
    await new Promise((r) => setTimeout(r, 20));
    expect(disconnectDatabase).not.toHaveBeenCalled();

    // Allow in-flight job to complete
    releaseJob();
    const res = await shutdownPromise;
    await loopPromise;

    expect(res.drained).toBe(true);
    expect(processNextJob).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['job-start', 'job-done', 'db-disconnect']);
  });

  it('drains in-flight email on SIGINT cleanly', async () => {
    let releaseEmail!: () => void;
    let emailStarted!: () => void;
    const emailStartedPromise = new Promise<void>((resolve) => {
      emailStarted = resolve;
    });
    const events: string[] = [];

    const controller = new WorkerLifecycleController({
      processNextJob: vi.fn(async () => false),
      processNextEmail: vi.fn(async () => {
        events.push('email-start');
        emailStarted();
        await new Promise<void>((resolve) => {
          releaseEmail = resolve;
        });
        events.push('email-done');
        return true;
      }),
      pollIntervalMs: 50,
      shutdownGraceMs: 5_000,
      disconnectDatabase: vi.fn(async () => {
        events.push('db-disconnect');
      }),
    });

    const loopPromise = controller.start();
    await emailStartedPromise;

    const shutdownPromise = controller.shutdown('SIGINT');
    await new Promise((r) => setTimeout(r, 20));
    releaseEmail();

    const res = await shutdownPromise;
    await loopPromise;

    expect(res.drained).toBe(true);
    expect(events).toEqual(['email-start', 'email-done', 'db-disconnect']);
  });

  it('bounds shutdown wait and exits cleanly if in-flight work exceeds shutdownGraceMs', async () => {
    const onShutdownDrainTimeout = vi.fn();
    const disconnectDatabase = vi.fn(async () => undefined);
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });

    const controller = new WorkerLifecycleController({
      processNextJob: vi.fn(async () => {
        started();
        // Simulates wedged job whose lease will expire after worker exits
        return new Promise<boolean>(() => undefined);
      }),
      processNextEmail: vi.fn(async () => false),
      pollIntervalMs: 50,
      shutdownGraceMs: 40,
      onShutdownDrainTimeout,
      disconnectDatabase,
    });

    void controller.start();
    await startedPromise;

    const res = await controller.shutdown('SIGTERM');
    expect(res.drained).toBe(false);
    expect(onShutdownDrainTimeout).toHaveBeenCalledWith('SIGTERM');
    expect(disconnectDatabase).toHaveBeenCalledTimes(1);
  });

  it('runs deletion reconciliation sweep alongside jobs and emails', async () => {
    let deletionsRemaining = 2;
    const processNextDeletion = vi.fn(async () => {
      if (deletionsRemaining > 0) {
        deletionsRemaining -= 1;
        return true;
      }
      return false;
    });
    let cycleDone!: () => void;
    const firstCycle = new Promise<void>((resolve) => {
      cycleDone = resolve;
    });

    const controller = new WorkerLifecycleController({
      processNextJob: vi.fn(async () => false),
      processNextEmail: vi.fn(async () => false),
      processNextDeletion,
      pollIntervalMs: 10_000,
      onPollCycleCompleted: () => cycleDone(),
      disconnectDatabase: vi.fn(async () => undefined),
    });

    const loop = controller.start();
    await firstCycle;
    await controller.shutdown('SIGTERM');
    await loop;

    expect(processNextDeletion).toHaveBeenCalledTimes(3); // 2 processed + 1 false
  });
});

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { disconnectDatabase, getDatabaseClient } from '@talentlens/database';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');
dotenv.config({ path: path.resolve(repositoryRoot, '.env'), override: false });
dotenv.config({ override: false });
import { WorkerJobProcessor } from './processor.js';
import { WorkerEmailDispatcher } from './email-dispatcher.js';
import { WorkerDeletionReconciler } from './deletion-reconciler.js';
import { WorkerLifecycleController } from './lifecycle.js';
import {
  clearWorkerReadinessState,
  getWorkerReadinessFilePath,
  sanitizeWorkerErrorMessage,
  startWorkerHeartbeatRefresher,
  verifyWorkerStartupDependencies,
  writeWorkerReadinessState,
  type WorkerHeartbeatRefresherHandle,
  type WorkerReadinessState,
} from './readiness.js';

const readinessFilePath = getWorkerReadinessFilePath(process.env);
const startedAt = new Date().toISOString();
let heartbeatRefresher: WorkerHeartbeatRefresherHandle | null = null;
let lifecycleController: WorkerLifecycleController | null = null;
let shutdownRequested = false;
let pollCount = 0;

let currentState: WorkerReadinessState = {
  status: 'starting',
  pid: process.pid,
  startedAt,
  lastHeartbeatAt: startedAt,
  pollCount: 0,
  databaseConnected: false,
  storageConfigured: false,
  emailCryptoInitialized: false,
  fatalError: null,
};

function persistState(partial: Partial<WorkerReadinessState>): void {
  if (shutdownRequested && partial.status !== 'shutting_down') {
    return;
  }
  currentState = {
    ...currentState,
    ...partial,
    lastHeartbeatAt: new Date().toISOString(),
  };
  writeWorkerReadinessState(readinessFilePath, currentState);
}

async function main(): Promise<void> {
  persistState({ status: 'starting' });

  const verified = await verifyWorkerStartupDependencies({
    env: process.env,
    checkDatabase: async () => {
      await getDatabaseClient().$queryRawUnsafe('SELECT 1');
    },
  });

  if (shutdownRequested) {
    return;
  }

  persistState({
    status: 'starting',
    emailCryptoInitialized: verified.emailCryptoInitialized,
    storageConfigured: verified.storageConfigured,
    databaseConnected: verified.databaseConnected,
  });

  console.log('TalentLens document processing worker started.');

  const processor = new WorkerJobProcessor();
  const emailDispatcher = new WorkerEmailDispatcher();
  const deletionReconciler = new WorkerDeletionReconciler();

  const parsedGraceMs = Number(process.env['WORKER_SHUTDOWN_GRACE_MS']);
  const shutdownGraceMs =
    Number.isFinite(parsedGraceMs) && parsedGraceMs > 0 ? parsedGraceMs : 25_000;

  const controller = new WorkerLifecycleController({
    processNextJob: () => processor.processNextJob(),
    processNextEmail: () => emailDispatcher.processNextEmail(),
    processNextDeletion: () => deletionReconciler.processNextDeletion(),
    pollIntervalMs: 2000,
    shutdownGraceMs,
    onWorkCompleted: () => {
      pollCount += 1;
      persistState({
        status: 'ready',
        pollCount,
        databaseConnected: true,
        fatalError: null,
      });
    },
    onPollCycleCompleted: () => {
      pollCount += 1;
      persistState({
        status: 'ready',
        pollCount,
        databaseConnected: true,
        fatalError: null,
      });
    },
    onError: (err) => {
      const safeMessage = sanitizeWorkerErrorMessage(err);
      console.error('Worker loop encountered an error:', safeMessage);
      persistState({
        status: 'unhealthy',
        databaseConnected: false,
        fatalError: safeMessage,
      });
    },
    stopHeartbeat: () => {
      heartbeatRefresher?.stop();
      heartbeatRefresher = null;
    },
    onShuttingDown: (signal) => {
      console.log(`Received ${signal}; draining in-flight worker work before shutdown...`);
      persistState({ status: 'shutting_down' });
    },
    onShutdownDrainTimeout: (signal) => {
      console.warn(
        `Worker graceful drain timed out after ${signal}; exiting so active leases expire safely.`,
      );
    },
    clearReadiness: () => {
      clearWorkerReadinessState(readinessFilePath);
    },
    disconnectDatabase: () => disconnectDatabase(),
  });
  lifecycleController = controller;

  heartbeatRefresher = startWorkerHeartbeatRefresher({
    filePath: readinessFilePath,
    getState: () => currentState,
    isActive: () => controller.isRunning(),
    onStateUpdated: (nextState) => {
      currentState = nextState;
    },
  });

  await controller.start();
}

void main().catch(async (err) => {
  heartbeatRefresher?.stop();
  heartbeatRefresher = null;
  const safeMessage = sanitizeWorkerErrorMessage(err);
  console.error('Worker failed startup initialization:', safeMessage);
  persistState({
    status: 'unhealthy',
    databaseConnected: false,
    fatalError: safeMessage,
  });
  await disconnectDatabase().catch(() => undefined);
  process.exit(1);
});

async function shutdown(signal: string): Promise<void> {
  shutdownRequested = true;
  if (lifecycleController) {
    const { drained } = await lifecycleController.shutdown(signal);
    process.exit(drained ? 0 : 1);
  }
  heartbeatRefresher?.stop();
  heartbeatRefresher = null;
  console.log(`Received ${signal}; shutting down worker gracefully...`);
  persistState({ status: 'shutting_down' });
  clearWorkerReadinessState(readinessFilePath);
  await disconnectDatabase().catch(() => undefined);
  process.exit(0);
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

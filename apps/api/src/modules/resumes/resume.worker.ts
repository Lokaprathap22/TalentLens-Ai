import type { ResumeRepository } from './resume.repository.js';
import { createResumeRepository } from './resume.repository.js';
import type { DocumentStorageService } from './resume.types.js';
import { createDocumentStorageService } from './resume.storage.js';
import {
  createResumeParsingService,
  EncryptedDocumentError,
  InvalidDocumentFormatError,
  SecurityLimitExceededError,
  type ResumeParsingService,
} from './resume.parser.js';

export interface ResumeWorkerDependencies {
  repository?: ResumeRepository;
  storageService?: DocumentStorageService;
  parserService?: ResumeParsingService;
  heartbeatIntervalMs?: number;
}

export class ResumeWorkerProcessor {
  private readonly repository: ResumeRepository;
  private readonly storageService: DocumentStorageService;
  private readonly parserService: ResumeParsingService;
  private readonly heartbeatIntervalMs: number;
  private isRunning = false;
  private timer: NodeJS.Timeout | null = null;
  private inFlightPromise: Promise<boolean> | null = null;

  constructor(dependencies: ResumeWorkerDependencies = {}) {
    this.repository = dependencies.repository ?? createResumeRepository();
    this.storageService = dependencies.storageService ?? createDocumentStorageService();
    this.parserService = dependencies.parserService ?? createResumeParsingService();
    this.heartbeatIntervalMs = dependencies.heartbeatIntervalMs ?? 60_000;
  }

  /**
   * Atomically claims and processes the single oldest queued job.
   * Returns true if a job was processed; false if no jobs were pending.
   */
  public async processNextJob(): Promise<boolean> {
    const job = await this.repository.claimNextProcessingJob();
    if (!job) {
      return false;
    }

    const leaseToken = job.leaseToken;
    let leaseLost = false;
    let heartbeatTimer: NodeJS.Timeout | null = null;

    if (
      this.heartbeatIntervalMs > 0 &&
      leaseToken &&
      typeof this.repository.renewJobLease === 'function'
    ) {
      heartbeatTimer = setInterval(() => {
        if (leaseLost) return;
        void this.repository
          .renewJobLease(job.id, leaseToken)
          .then((renewed) => {
            if (!renewed) {
              leaseLost = true;
              if (heartbeatTimer) {
                clearInterval(heartbeatTimer);
                heartbeatTimer = null;
              }
            }
          })
          .catch(() => {
            // Transient heartbeat error; completion/failure fences on leaseToken
          });
      }, this.heartbeatIntervalMs);
    }

    try {
      // 1. Read document from safe storage
      const fileBuffer = await this.storageService.read(job.resumeDocument.objectKey);

      // 2. Parse text, page/paragraph mapping, and quality status
      const result = await this.parserService.parse(fileBuffer, job.resumeDocument.fileType);

      if (leaseLost) {
        return true;
      }

      // 3. Persist extraction and complete the job with lease-token fencing
      await this.repository.completeProcessingJob(
        job.id,
        job.resumeDocumentId,
        job.organizationId,
        result,
        leaseToken,
      );

      return true;
    } catch (err: unknown) {
      if (leaseLost) {
        return true;
      }

      const errorMessage = err instanceof Error ? err.message : 'Unknown parsing error';
      const isPermanent =
        err instanceof SecurityLimitExceededError ||
        err instanceof InvalidDocumentFormatError ||
        err instanceof EncryptedDocumentError;

      await this.repository.failProcessingJob(
        job.id,
        job.resumeDocumentId,
        errorMessage,
        isPermanent, // permanent for deterministic malformed/limit/encrypted docs; otherwise attempts >= 3
        leaseToken,
      );

      return true;
    } finally {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }
  }

  /**
   * Continuous polling loop for standalone worker execution.
   */
  public start(pollIntervalMs = 2000): void {
    if (this.isRunning) return;
    this.isRunning = true;

    const poll = async () => {
      if (!this.isRunning) return;
      try {
        let hasMore = true;
        while (hasMore && this.isRunning) {
          const task = this.processNextJob();
          this.inFlightPromise = task;
          try {
            hasMore = await task;
          } finally {
            if (this.inFlightPromise === task) {
              this.inFlightPromise = null;
            }
          }
        }
      } catch (err) {
        // Log sanitized error without leaking document text or credentials
        console.error('Resume worker polling encountered an error:', (err as Error).message);
      } finally {
        if (this.isRunning) {
          this.timer = setTimeout(() => void poll(), pollIntervalMs);
        }
      }
    };

    void poll();
  }

  public async stop(): Promise<void> {
    this.isRunning = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightPromise) {
      await this.inFlightPromise.catch(() => undefined);
    }
  }
}

export function createResumeWorkerProcessor(
  dependencies: ResumeWorkerDependencies = {},
): ResumeWorkerProcessor {
  return new ResumeWorkerProcessor(dependencies);
}

import { getDatabaseClient, Prisma, type PrismaClient } from '@talentlens/database';
import { WorkerStorageNotFoundError, WorkerStorageService } from './storage.js';

export interface DeletionStorageAdapter {
  delete(key: string): Promise<void>;
}

export interface WorkerDeletionReconcilerOptions {
  retryCooldownSeconds?: number | undefined;
  staleProcessingSeconds?: number | undefined;
}

interface ClaimedDeletionRow {
  id: string;
  organization_id: string;
  candidate_id: string;
  requested_by: string | null;
  claimed_at?: Date | undefined;
}

function sanitizeStorageError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown storage error');
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[redacted]')
    .replace(
      /(?:Authorization:\s*(?:Bearer\s+|Basic\s+)?[^\s'"]+|Bearer\s+[^\s'"]+|AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{20,})/gi,
      '[redacted]',
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

function isObjectAlreadyGone(err: unknown): boolean {
  if (err instanceof WorkerStorageNotFoundError) return true;
  if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
  if ((err as { status?: number })?.status === 404) return true;
  if (err instanceof Error && err.name === 'StorageNotFoundError') return true;
  return false;
}

/**
 * PostgreSQL-backed background reconciler for candidate deletion requests.
 * Retries REQUESTED, PARTIALLY_BLOCKED (after cooldown), and stale PROCESSING
 * deletion requests idempotently until object storage + database erasure complete.
 */
export class WorkerDeletionReconciler {
  private readonly database: PrismaClient;
  private readonly storage: DeletionStorageAdapter;
  private readonly retryCooldownSeconds: number;
  private readonly staleProcessingSeconds: number;

  constructor(
    database: PrismaClient = getDatabaseClient(),
    storage: DeletionStorageAdapter = new WorkerStorageService(),
    options: WorkerDeletionReconcilerOptions = {},
  ) {
    this.database = database;
    this.storage = storage;
    this.retryCooldownSeconds = options.retryCooldownSeconds ?? 30;
    this.staleProcessingSeconds = options.staleProcessingSeconds ?? 300;
  }

  /**
   * Claims and reconciles a single eligible deletion request.
   * Returns true if a request was attempted (completed or re-marked PARTIALLY_BLOCKED),
   * or false if no eligible deletion requests are ready.
   */
  public async processNextDeletion(): Promise<boolean> {
    const claimed = await this.claimNextDeletionRequest();
    if (!claimed) {
      return false;
    }

    const {
      id: deletionRequestId,
      organization_id: organizationId,
      candidate_id: candidateId,
      requested_by: requestedById,
      claimed_at: claimedAt,
    } = claimed;

    const markPartiallyBlockedFenced = async (summary: string): Promise<void> => {
      const processedAt = new Date();
      if (typeof this.database.deletionRequest?.updateMany === 'function') {
        await this.database.deletionRequest.updateMany({
          where: {
            id: deletionRequestId,
            status: 'PROCESSING',
            ...(claimedAt ? { processedAt: claimedAt } : {}),
          },
          data: {
            status: 'PARTIALLY_BLOCKED',
            processedAt,
            resultSummary: summary,
          },
        });
      } else {
        await this.database.deletionRequest.update({
          where: { id: deletionRequestId },
          data: {
            status: 'PARTIALLY_BLOCKED',
            processedAt,
            resultSummary: summary,
          },
        });
      }
    };

    try {
      const resumes = await this.database.resumeDocument.findMany({
        where: { candidateId, organizationId },
        select: { id: true, objectKey: true },
      });

      const deletedObjectKeys = new Set<string>();

      for (const resume of resumes) {
        try {
          await this.storage.delete(resume.objectKey);
          deletedObjectKeys.add(resume.objectKey);
        } catch (err: unknown) {
          if (isObjectAlreadyGone(err)) {
            deletedObjectKeys.add(resume.objectKey);
            continue;
          }
          const safeErr = sanitizeStorageError(err);
          const processedAt = new Date();
          if (typeof this.database.deletionRequest?.updateMany === 'function') {
            await this.database.deletionRequest.updateMany({
              where: {
                id: deletionRequestId,
                status: 'PROCESSING',
                ...(claimedAt ? { processedAt: claimedAt } : {}),
              },
              data: {
                status: 'PARTIALLY_BLOCKED',
                processedAt,
                resultSummary: `Storage deletion failed for ${resume.objectKey}: ${safeErr}. Retryable.`,
              },
            });
          } else {
            await this.database.deletionRequest.update({
              where: { id: deletionRequestId },
              data: {
                status: 'PARTIALLY_BLOCKED',
                processedAt,
                resultSummary: `Storage deletion failed for ${resume.objectKey}: ${safeErr}. Retryable.`,
              },
            });
          }
          console.warn(
            JSON.stringify({
              msg: 'Deletion reconciliation deferred after transient storage failure',
              deletionRequestId,
              organizationId,
              error: safeErr,
            }),
          );
          return true;
        }
      }

      const now = new Date();
      const resumeIds = resumes.map((r) => r.id);

      await this.database.$transaction(async (tx) => {
        if (typeof (tx as { $queryRaw?: unknown }).$queryRaw === 'function') {
          await tx.$queryRaw(Prisma.sql`
            SELECT id FROM "candidates"
            WHERE id = ${candidateId}::uuid
              AND organization_id = ${organizationId}::uuid
            FOR UPDATE
          `);
        }

        // Fence against stale/reclaimed claims so a slow worker never double-erases or double-audits
        if (typeof tx.deletionRequest?.findFirst === 'function') {
          const activeClaim = await tx.deletionRequest.findFirst({
            where: {
              id: deletionRequestId,
              organizationId,
              status: 'PROCESSING',
              ...(claimedAt ? { processedAt: claimedAt } : {}),
            },
            select: { id: true },
          });
          if (!activeClaim) {
            return;
          }
        }

        // Defense-in-depth: re-verify no new resumes exist inside candidate lock
        const currentResumes = await tx.resumeDocument.findMany({
          where: { candidateId, organizationId },
          select: { id: true, objectKey: true },
        });
        const unpurged = currentResumes.find((r) => !deletedObjectKeys.has(r.objectKey));
        if (unpurged) {
          if (typeof tx.deletionRequest?.updateMany === 'function') {
            await tx.deletionRequest.updateMany({
              where: {
                id: deletionRequestId,
                status: 'PROCESSING',
                ...(claimedAt ? { processedAt: claimedAt } : {}),
              },
              data: {
                status: 'PARTIALLY_BLOCKED',
                processedAt: now,
                resultSummary: `Additional resume document ${unpurged.objectKey} detected during reconciliation; queued for retry.`,
              },
            });
          } else {
            await tx.deletionRequest.update({
              where: { id: deletionRequestId },
              data: {
                status: 'PARTIALLY_BLOCKED',
                processedAt: now,
                resultSummary: `Additional resume document ${unpurged.objectKey} detected during reconciliation; queued for retry.`,
              },
            });
          }
          return;
        }

        // 1. Fail and detach all processing jobs referencing candidate resumes
        const allResumeIds = Array.from(
          new Set([...resumeIds, ...currentResumes.map((r) => r.id)]),
        );
        if (allResumeIds.length > 0) {
          await tx.processingJob.updateMany({
            where: {
              organizationId,
              resumeDocumentId: { in: allResumeIds },
            },
            data: {
              status: 'FAILED',
              lastErrorCode: 'CANDIDATE_DATA_DELETED',
              resumeDocumentId: null,
              leaseExpiresAt: null,
              lockedBy: null,
              leaseToken: null,
              updatedAt: now,
            },
          });
        }

        // 2. Irreversibly erase all candidate email outbox rows (exact parity with consent.repository.ts)
        if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === 'function') {
          const erasedAtIso = now.toISOString();
          await tx.$executeRaw(Prisma.sql`
            UPDATE "email_outbox"
            SET status = CASE
                  WHEN status IN ('PENDING', 'SENDING') THEN 'FAILED'::"EmailDeliveryStatus"
                  ELSE status
                END,
                recipient_email = NULL,
                subject = NULL,
                html = NULL,
                text = NULL,
                encrypted_payload = NULL,
                key_id = NULL,
                idempotency_key = 'erased:' || id::text,
                payload_json = CASE
                  WHEN status = 'SENT' AND payload_json ? 'messageId'
                    THEN jsonb_build_object('erased', true, 'erasedAt', ${erasedAtIso}::text, 'messageId', payload_json->'messageId')
                  ELSE jsonb_build_object('erased', true, 'erasedAt', ${erasedAtIso}::text)
                END,
                last_error = CASE
                  WHEN status IN ('PENDING', 'SENDING') THEN 'Erased due to candidate data deletion request'
                  ELSE NULL
                END,
                last_error_code = CASE
                  WHEN status IN ('PENDING', 'SENDING') THEN 'CANDIDATE_DELETION_PENDING'
                  ELSE last_error_code
                END,
                lease_expires_at = NULL,
                locked_by = NULL,
                lease_token = NULL,
                next_attempt_at = NULL,
                updated_at = NOW()
            WHERE (organization_id = ${organizationId}::uuid OR organization_id IS NULL)
              AND (
                payload_json->>'candidateId' = ${candidateId}
                OR payload_json->'metadata'->>'candidateId' = ${candidateId}
                OR STRPOS(idempotency_key, ${candidateId}::text) > 0
              )
          `);

          // 3. Scrub legacy plaintext confirmationName from historical audit logs
          // (pre-Phase-2 CONSENT_ACCEPTED_AND_RECORDED rows had candidate_id = NULL)
          await tx.$executeRaw(Prisma.sql`
            UPDATE "audit_logs"
            SET metadata_json = metadata_json - 'confirmationName'
            WHERE organization_id = ${organizationId}::uuid
              AND (
                candidate_id = ${candidateId}::uuid
                OR resource_id = ${candidateId}::text
                OR metadata_json->>'candidateId' = ${candidateId}::text
              )
              AND metadata_json ? 'confirmationName'
          `);
        }

        // 4. Cascading hard delete in strict FK dependency order
        const submissions = await tx.candidateSubmission.findMany({
          where: { candidateId, organizationId },
          select: { id: true },
        });
        const submissionIds = submissions.map((s) => s.id);

        if (submissionIds.length > 0) {
          await tx.clientDecision.deleteMany({
            where: { organizationId, submissionId: { in: submissionIds } },
          });
          await tx.interviewProposal.deleteMany({
            where: { organizationId, submissionId: { in: submissionIds } },
          });
        }
        await tx.interviewProposal.deleteMany({
          where: { organizationId, submission: { candidateId } },
        });
        await tx.pipelineEvent.deleteMany({
          where: { organizationId, candidateId },
        });
        if (submissionIds.length > 0) {
          await tx.candidateSubmission.deleteMany({
            where: { organizationId, id: { in: submissionIds } },
          });
        }
        await tx.candidateShortlist.deleteMany({
          where: { organizationId, candidateId },
        });
        await tx.candidateReview.deleteMany({
          where: { organizationId, candidateId },
        });

        const assessments = await tx.candidateAssessment.findMany({
          where: { candidateId, organizationId },
          select: { id: true },
        });
        const assessmentIds = assessments.map((a) => a.id);
        if (assessmentIds.length > 0) {
          await tx.evidenceSnippet.deleteMany({
            where: { organizationId, assessmentId: { in: assessmentIds } },
          });
          await tx.criterionAssessment.deleteMany({
            where: { organizationId, assessmentId: { in: assessmentIds } },
          });
          await tx.candidateAssessment.deleteMany({
            where: { candidateId, organizationId },
          });
        }

        if (allResumeIds.length > 0) {
          await tx.evidenceSnippet.deleteMany({
            where: { organizationId, resumeDocumentId: { in: allResumeIds } },
          });
          await tx.assessmentText.deleteMany({
            where: { organizationId, resumeDocumentId: { in: allResumeIds } },
          });
          await tx.documentExtraction.deleteMany({
            where: { organizationId, resumeDocumentId: { in: allResumeIds } },
          });
          await tx.resumeDocument.deleteMany({
            where: { candidateId, organizationId },
          });
        }

        const profiles = await tx.candidateProfile.findMany({
          where: { candidateId, organizationId },
          select: { id: true },
        });
        const profileIds = profiles.map((p) => p.id);
        if (profileIds.length > 0) {
          await tx.candidateSkill.deleteMany({
            where: { organizationId, candidateProfileId: { in: profileIds } },
          });
        }
        await tx.candidateProfile.deleteMany({
          where: { candidateId, organizationId },
        });

        await tx.candidateDeletionVerification.deleteMany({
          where: { candidateId, organizationId },
        });
        await tx.consentWithdrawalRequest.deleteMany({
          where: { candidateId, organizationId },
        });
        await tx.candidateConsent.deleteMany({
          where: { candidateId, organizationId },
        });
        await tx.consentInvitation.deleteMany({
          where: { candidateId, organizationId },
        });

        await tx.candidateIdentity.updateMany({
          where: { candidateId, organizationId },
          data: {
            fullNameEncrypted: null,
            emailEncrypted: null,
            phoneEncrypted: null,
            contactFingerprint: null,
            identityStatus: 'REDACTED',
            updatedAt: now,
          },
        });

        await tx.candidate.update({
          where: { id: candidateId },
          data: {
            recordStatus: 'DELETED',
            updatedAt: now,
          },
        });

        if (typeof tx.deletionRequest?.updateMany === 'function') {
          await tx.deletionRequest.updateMany({
            where: {
              id: deletionRequestId,
              status: 'PROCESSING',
              ...(claimedAt ? { processedAt: claimedAt } : {}),
            },
            data: {
              status: 'COMPLETED',
              processedAt: now,
              resultSummary: `Reconciled deletion of ${allResumeIds.length} resume documents and purged profile, skills, assessments, submissions, and consents. Identity redacted.`,
            },
          });
        } else {
          await tx.deletionRequest.update({
            where: { id: deletionRequestId },
            data: {
              status: 'COMPLETED',
              processedAt: now,
              resultSummary: `Reconciled deletion of ${allResumeIds.length} resume documents and purged profile, skills, assessments, submissions, and consents. Identity redacted.`,
            },
          });
        }

        await tx.auditLog.create({
          data: {
            organizationId,
            actorId: requestedById ?? null,
            action: 'CANDIDATE_DATA_DELETED',
            resourceType: 'Candidate',
            resourceId: candidateId,
            candidateId,
            metadataJson: {
              deletionRequestId,
              deletedResumeCount: allResumeIds.length,
              processedBy: 'WORKER_RECONCILER',
            },
          },
        });
      });

      return true;
    } catch (err: unknown) {
      const safeErr = sanitizeStorageError(err);
      console.warn(
        JSON.stringify({
          msg: 'Deletion reconciliation encountered unexpected error; queued for retry',
          deletionRequestId,
          organizationId,
          error: safeErr,
        }),
      );
      await markPartiallyBlockedFenced(
        `Deletion reconciliation failed transiently: ${safeErr}. Retryable.`,
      ).catch(() => undefined);
      return true;
    }
  }

  private async claimNextDeletionRequest(): Promise<ClaimedDeletionRow | null> {
    return this.database.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<ClaimedDeletionRow[]>(Prisma.sql`
        SELECT id, organization_id, candidate_id, requested_by
        FROM "deletion_requests"
        WHERE (
          status = 'REQUESTED'
          OR (
            status = 'PARTIALLY_BLOCKED'
            AND (
              processed_at IS NULL
              OR processed_at <= clock_timestamp() - (${this.retryCooldownSeconds} * INTERVAL '1 second')
            )
          )
          OR (
            status = 'PROCESSING'
            AND (
              processed_at IS NULL
              OR processed_at <= clock_timestamp() - (${this.staleProcessingSeconds} * INTERVAL '1 second')
            )
          )
        )
        ORDER BY requested_at ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      `);

      const row = rows[0];
      if (!row) {
        return null;
      }

      const claimedAt = new Date();
      await tx.$executeRaw(Prisma.sql`
        UPDATE "deletion_requests"
        SET status = 'PROCESSING',
            processed_at = ${claimedAt}
        WHERE id = ${row.id}::uuid
      `);

      return { ...row, claimed_at: claimedAt };
    });
  }
}

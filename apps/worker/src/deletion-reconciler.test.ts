import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@talentlens/database';
import { WorkerDeletionReconciler } from './deletion-reconciler.js';
import { WorkerStorageNotFoundError } from './storage.js';

describe('WorkerDeletionReconciler', () => {
  const orgId = '11111111-1111-4111-8111-111111111111';
  const candId = '22222222-2222-4222-8222-222222222222';
  const reqId = '33333333-3333-4333-8333-333333333333';

  function createFullErasureTx(currentResumes: Array<{ id: string; objectKey: string }>) {
    return {
      $queryRaw: vi.fn().mockResolvedValue([{ id: candId }]),
      $executeRaw: vi.fn().mockResolvedValue(1),
      resumeDocument: {
        findMany: vi.fn().mockResolvedValue(currentResumes),
        deleteMany: vi.fn().mockResolvedValue({ count: currentResumes.length }),
      },
      processingJob: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      candidateSubmission: {
        findMany: vi.fn().mockResolvedValue([{ id: 'sub-1' }]),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      clientDecision: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      interviewProposal: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      pipelineEvent: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      candidateShortlist: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      candidateReview: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      candidateAssessment: {
        findMany: vi.fn().mockResolvedValue([{ id: 'asm-1' }]),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      evidenceSnippet: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      criterionAssessment: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      assessmentText: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      documentExtraction: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      candidateProfile: {
        findMany: vi.fn().mockResolvedValue([{ id: 'prof-1' }]),
        deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      candidateSkill: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      candidateDeletionVerification: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      consentWithdrawalRequest: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      candidateConsent: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      consentInvitation: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
      candidateIdentity: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      candidate: { update: vi.fn().mockResolvedValue({ id: candId, recordStatus: 'DELETED' }) },
      deletionRequest: { update: vi.fn().mockResolvedValue({ id: reqId, status: 'COMPLETED' }) },
      auditLog: { create: vi.fn().mockResolvedValue({ id: 'audit-1' }) },
    };
  }

  it('returns false when no eligible deletion requests exist', async () => {
    const mockDb = {
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          $queryRaw: vi.fn().mockResolvedValue([]),
          $executeRaw: vi.fn(),
        }),
      ),
    } as unknown as PrismaClient;

    const storage = { delete: vi.fn() };
    const reconciler = new WorkerDeletionReconciler(mockDb, storage);

    expect(await reconciler.processNextDeletion()).toBe(false);
    expect(storage.delete).not.toHaveBeenCalled();
  });

  it('re-marks PARTIALLY_BLOCKED on transient S3 503 and does not erase DB or mark COMPLETED', async () => {
    const updateReqMock = vi.fn().mockResolvedValue({});
    let txCall = 0;

    const mockDb = {
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
        txCall += 1;
        return cb({
          $queryRaw: vi.fn().mockResolvedValue([
            {
              id: reqId,
              organization_id: orgId,
              candidate_id: candId,
              requested_by: null,
            },
          ]),
          $executeRaw: vi.fn().mockResolvedValue(1),
        });
      }),
      resumeDocument: {
        findMany: vi.fn().mockResolvedValue([{ id: 'res-1', objectKey: 'org/res-1.pdf' }]),
      },
      deletionRequest: {
        update: updateReqMock,
      },
    } as unknown as PrismaClient;

    const storage = {
      delete: vi.fn().mockRejectedValue(new Error('S3 delete failed with HTTP 503')),
    };

    const reconciler = new WorkerDeletionReconciler(mockDb, storage);
    const processed = await reconciler.processNextDeletion();

    expect(processed).toBe(true);
    expect(txCall).toBe(1); // Only claim tx ran; final erasure tx did NOT run
    expect(updateReqMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: reqId },
        data: expect.objectContaining({
          status: 'PARTIALLY_BLOCKED',
        }),
      }),
    );
  });

  it('recovers PARTIALLY_BLOCKED request after S3 recovers (and treats 404 as already deleted)', async () => {
    const resumes = [
      { id: 'res-1', objectKey: 'org/res-1.pdf' },
      { id: 'res-2', objectKey: 'org/res-2.pdf' },
    ];
    const erasureTx = createFullErasureTx(resumes);
    let txCall = 0;

    const mockDb = {
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
        txCall += 1;
        if (txCall === 1) {
          return cb({
            $queryRaw: vi.fn().mockResolvedValue([
              {
                id: reqId,
                organization_id: orgId,
                candidate_id: candId,
                requested_by: null,
              },
            ]),
            $executeRaw: vi.fn().mockResolvedValue(1),
          });
        }
        return cb(erasureTx);
      }),
      resumeDocument: {
        findMany: vi.fn().mockResolvedValue(resumes),
      },
    } as unknown as PrismaClient;

    const storage = {
      delete: vi
        .fn()
        .mockRejectedValueOnce(new WorkerStorageNotFoundError('org/res-1.pdf'))
        .mockResolvedValueOnce(undefined),
    };

    const reconciler = new WorkerDeletionReconciler(mockDb, storage);
    const processed = await reconciler.processNextDeletion();

    expect(processed).toBe(true);
    expect(storage.delete).toHaveBeenCalledTimes(2);
    expect(erasureTx.candidateIdentity.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ identityStatus: 'REDACTED', fullNameEncrypted: null }),
      }),
    );
    expect(erasureTx.candidate.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: candId },
        data: expect.objectContaining({ recordStatus: 'DELETED' }),
      }),
    );
    expect(erasureTx.deletionRequest.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: reqId },
        data: expect.objectContaining({ status: 'COMPLETED' }),
      }),
    );
    expect(erasureTx.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: 'CANDIDATE_DATA_DELETED',
          metadataJson: expect.objectContaining({ processedBy: 'WORKER_RECONCILER' }),
        }),
      }),
    );
  });

  it('re-queues PARTIALLY_BLOCKED if a new resume appeared before candidate lock acquisition', async () => {
    const initialResumes = [{ id: 'res-1', objectKey: 'org/res-1.pdf' }];
    const lockedResumes = [
      { id: 'res-1', objectKey: 'org/res-1.pdf' },
      { id: 'res-new', objectKey: 'org/res-new.pdf' },
    ];
    const erasureTx = createFullErasureTx(lockedResumes);
    let txCall = 0;

    const mockDb = {
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => {
        txCall += 1;
        if (txCall === 1) {
          return cb({
            $queryRaw: vi.fn().mockResolvedValue([
              {
                id: reqId,
                organization_id: orgId,
                candidate_id: candId,
                requested_by: null,
              },
            ]),
            $executeRaw: vi.fn().mockResolvedValue(1),
          });
        }
        return cb(erasureTx);
      }),
      resumeDocument: {
        findMany: vi.fn().mockResolvedValue(initialResumes),
      },
    } as unknown as PrismaClient;

    const storage = { delete: vi.fn().mockResolvedValue(undefined) };
    const reconciler = new WorkerDeletionReconciler(mockDb, storage);
    await reconciler.processNextDeletion();

    expect(erasureTx.candidate.update).not.toHaveBeenCalled();
    expect(erasureTx.deletionRequest.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: reqId },
        data: expect.objectContaining({ status: 'PARTIALLY_BLOCKED' }),
      }),
    );
  });
});

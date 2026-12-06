import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { disconnectDatabase, getDatabaseClient } from '@talentlens/database';
import { WorkerDeletionReconciler } from './deletion-reconciler.js';

const RUN_INTEGRATION = process.env['TALENTLENS_RUN_PG_INTEGRATION'] === '1';

describe.skipIf(!RUN_INTEGRATION)('WorkerDeletionReconciler PostgreSQL Integration Suite', () => {
  const createdOrgIds: string[] = [];

  afterAll(async () => {
    if (createdOrgIds.length === 0) {
      return;
    }
    const db = getDatabaseClient();
    for (const orgId of createdOrgIds) {
      await db.auditLog.deleteMany({ where: { organizationId: orgId } });
      await db.emailOutbox.deleteMany({ where: { organizationId: orgId } });
      await db.deletionRequest.deleteMany({ where: { organizationId: orgId } });
      await db.candidateIdentity.deleteMany({ where: { organizationId: orgId } });
      await db.candidate.deleteMany({ where: { organizationId: orgId } });
      await db.user.deleteMany({ where: { organizationId: orgId } });
      await db.organization.deleteMany({ where: { id: orgId } });
    }
    await disconnectDatabase();
  });

  it('recovers PARTIALLY_BLOCKED deletion against real PostgreSQL 17, erases email_outbox with valid enum literals, and scrubs legacy null-candidateId confirmationName audits', async () => {
    const db = getDatabaseClient();
    const suffix = randomUUID().slice(0, 8);
    const org = await db.organization.create({
      data: {
        name: `Deletion Reconciler Org ${suffix}`,
        normalizedName: `deletion-reconciler-org-${suffix}`,
      },
    });
    createdOrgIds.push(org.id);

    const candidate = await db.candidate.create({
      data: {
        organizationId: org.id,
        candidateCode: `CAN-DEL-${suffix.toUpperCase()}`,
        recordStatus: 'DELETION_PENDING',
      },
    });

    await db.candidateIdentity.create({
      data: {
        organizationId: org.id,
        candidateId: candidate.id,
        fullNameEncrypted: 'encrypted-name',
        emailEncrypted: 'encrypted-email',
        contactFingerprint: `fp-${suffix}`,
        identityStatus: 'ACTIVE',
      },
    });

    const recruiter = await db.user.create({
      data: {
        organizationId: org.id,
        email: `recruiter-${suffix}@example.com`,
        normalizedEmail: `recruiter-${suffix}@example.com`,
        role: 'RECRUITER',
        status: 'ACTIVE',
        passwordHash: 'dummy-hash',
      },
    });

    const resume = await db.resumeDocument.create({
      data: {
        organizationId: org.id,
        candidateId: candidate.id,
        fileType: 'PDF',
        mimeType: 'application/pdf',
        objectKey: `${org.id}/reconcile-${suffix}.pdf`,
        sha256: `${suffix.padEnd(64, 'a')}`,
        sizeBytes: 1024,
        version: 1,
        parseStatus: 'PARSED',
        uploadedById: recruiter.id,
      },
    });

    // Seed both PENDING and SENT email_outbox rows to verify PostgreSQL EmailDeliveryStatus enum handling
    const pendingOutbox = await db.emailOutbox.create({
      data: {
        organizationId: org.id,
        idempotencyKey: `consent_invitation:${candidate.id}:pending:${suffix}`,
        messageType: 'consent_invitation',
        recipientEmail: null,
        recipientRole: 'CANDIDATE',
        payloadJson: { candidateId: candidate.id },
        encryptedPayload: 'v1:fake:cipher:tag',
        keyId: 'v1',
        status: 'PENDING',
        attempts: 0,
        maxAttempts: 3,
      },
    });

    const sentOutbox = await db.emailOutbox.create({
      data: {
        organizationId: org.id,
        idempotencyKey: `consent_invitation:${candidate.id}:sent:${suffix}`,
        messageType: 'consent_invitation',
        recipientEmail: null,
        recipientRole: 'CANDIDATE',
        payloadJson: { candidateId: candidate.id, messageId: 'msg-keep-123' },
        status: 'SENT',
        sentAt: new Date(),
        attempts: 1,
        maxAttempts: 3,
      },
    });

    // Seed a legacy pre-Phase-2 CONSENT_ACCEPTED_AND_RECORDED audit row with candidateId = null
    const legacyAudit = await db.auditLog.create({
      data: {
        organizationId: org.id,
        candidateId: null,
        action: 'CONSENT_ACCEPTED_AND_RECORDED',
        resourceType: 'CandidateConsent',
        resourceId: candidate.id,
        metadataJson: {
          candidateId: candidate.id,
          confirmationName: 'Alice Secret Legal Name',
        },
      },
    });

    // Seed a PARTIALLY_BLOCKED deletion request whose cooldown has elapsed
    const deletionReq = await db.deletionRequest.create({
      data: {
        organizationId: org.id,
        candidateId: candidate.id,
        status: 'PARTIALLY_BLOCKED',
        processedAt: new Date(Date.now() - 120_000),
        resultSummary: 'Transient S3 503',
      },
    });

    const storage = {
      delete: vi.fn().mockResolvedValue(undefined),
    };
    const reconciler = new WorkerDeletionReconciler(db, storage, {
      retryCooldownSeconds: 30,
      staleProcessingSeconds: 300,
    });

    const processed = await reconciler.processNextDeletion();
    expect(processed).toBe(true);
    expect(storage.delete).toHaveBeenCalledWith(resume.objectKey);

    const updatedReq = await db.deletionRequest.findUnique({ where: { id: deletionReq.id } });
    expect(updatedReq?.status).toBe('COMPLETED');

    const updatedCandidate = await db.candidate.findUnique({ where: { id: candidate.id } });
    expect(updatedCandidate?.recordStatus).toBe('DELETED');

    const updatedIdentity = await db.candidateIdentity.findUnique({
      where: { candidateId: candidate.id },
    });
    expect(updatedIdentity?.identityStatus).toBe('REDACTED');
    expect(updatedIdentity?.fullNameEncrypted).toBeNull();
    expect(updatedIdentity?.contactFingerprint).toBeNull();

    expect(await db.resumeDocument.count({ where: { candidateId: candidate.id } })).toBe(0);

    // Verify PENDING email_outbox transitioned to FAILED with CANDIDATE_DELETION_PENDING & erased key
    const updatedPending = await db.emailOutbox.findUnique({ where: { id: pendingOutbox.id } });
    expect(updatedPending?.status).toBe('FAILED');
    expect(updatedPending?.lastErrorCode).toBe('CANDIDATE_DELETION_PENDING');
    expect(updatedPending?.encryptedPayload).toBeNull();
    expect(updatedPending?.idempotencyKey).toBe(`erased:${pendingOutbox.id}`);

    // Verify SENT email_outbox preserved status=SENT and messageId while erasing candidateId
    const updatedSent = await db.emailOutbox.findUnique({ where: { id: sentOutbox.id } });
    expect(updatedSent?.status).toBe('SENT');
    expect(updatedSent?.idempotencyKey).toBe(`erased:${sentOutbox.id}`);
    const sentPayload = updatedSent?.payloadJson as Record<string, unknown>;
    expect(sentPayload?.['erased']).toBe(true);
    expect(sentPayload?.['messageId']).toBe('msg-keep-123');
    expect(sentPayload?.['candidateId']).toBeUndefined();

    // Verify legacy null-candidateId audit log had confirmationName scrubbed
    const updatedLegacyAudit = await db.auditLog.findUnique({ where: { id: legacyAudit.id } });
    const legacyMeta = updatedLegacyAudit?.metadataJson as Record<string, unknown>;
    expect(legacyMeta?.['confirmationName']).toBeUndefined();

    // Verify CANDIDATE_DATA_DELETED audit recorded
    const deleteAudit = await db.auditLog.findFirst({
      where: {
        organizationId: org.id,
        candidateId: candidate.id,
        action: 'CANDIDATE_DATA_DELETED',
      },
    });
    expect(deleteAudit).not.toBeNull();
  });
});

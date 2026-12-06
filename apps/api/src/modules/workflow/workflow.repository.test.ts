import type { PrismaClient } from '@talentlens/database';
import { describe, expect, it, vi } from 'vitest';

import type { AuthenticatedPrincipal } from '../auth/session.service.js';
import { createWorkflowRepository } from './workflow.repository.js';

const clientPrincipal: AuthenticatedPrincipal = {
  userId: 'client-user-1',
  organizationId: 'org-1',
  role: 'CLIENT_HIRING_MANAGER',
};

const recruiterPrincipal: AuthenticatedPrincipal = {
  userId: 'recruiter-1',
  organizationId: 'org-1',
  role: 'RECRUITER',
};

describe('workflow.repository client PII masking & tenant scoping', () => {
  it('listInterviews masks candidateCode for CLIENT_HIRING_MANAGER, enforces ACTIVE/org scoping, and blocks searching raw candidateCode', async () => {
    const findManyMock = vi.fn(async () => [
      {
        id: 'prop-1',
        submissionId: '12345678-aaaa-bbbb-cccc-1234567890ab',
        requisitionId: 'req-1',
        proposerUserId: 'recruiter-1',
        proposerRole: 'RECRUITER',
        startAt: new Date('2026-11-20T10:00:00.000Z'),
        endAt: new Date('2026-11-20T11:00:00.000Z'),
        timezone: 'UTC',
        format: 'VIDEO',
        status: 'PROPOSED',
        reason: null,
        expiresAt: null,
        createdAt: new Date('2026-11-10T00:00:00.000Z'),
        updatedAt: new Date('2026-11-10T00:00:00.000Z'),
        submission: {
          id: '12345678-aaaa-bbbb-cccc-1234567890ab',
          candidateId: 'cand-1',
          clientId: 'client-1',
          status: 'INTERVIEW_PROPOSED',
          candidate: { id: 'cand-1', candidateCode: 'CAN-RAW-SECRET' },
          client: { name: 'Acme Financial' },
        },
        requisition: {
          id: 'req-1',
          title: 'Principal Engineer',
        },
      },
    ]);

    const mockDb = {
      clientMembership: {
        findMany: vi.fn(async () => [{ clientId: 'client-1' }]),
      },
      interviewProposal: {
        findMany: findManyMock,
      },
      candidateConsent: {
        findMany: vi.fn(async () => [{ candidateId: 'cand-1', requisitionId: 'req-1' }]),
      },
    } as unknown as PrismaClient;

    const repo = createWorkflowRepository(mockDb);

    // 1. Searching raw internal candidateCode returns zero hits for client
    const rawSearchResult = await repo.listInterviews!(clientPrincipal, {
      search: 'CAN-RAW-SECRET',
    });
    expect(rawSearchResult.items).toHaveLength(0);

    // Query includes org + ACTIVE + not-WITHDRAWN filters and avoids selecting raw candidateCode
    expect(findManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          submission: expect.objectContaining({
            organizationId: 'org-1',
            status: { not: 'WITHDRAWN' },
            candidate: { recordStatus: 'ACTIVE' },
          }),
        }),
        include: expect.objectContaining({
          submission: expect.objectContaining({
            select: expect.objectContaining({
              candidate: { select: { id: true } },
            }),
          }),
        }),
      }),
    );

    // 2. Searching masked submission reference returns the item with masked candidateCode
    const maskedSearchResult = await repo.listInterviews!(clientPrincipal, {
      search: 'CAND-SUB-12345678',
    });
    expect(maskedSearchResult.items).toHaveLength(1);
    expect(maskedSearchResult.items[0]!.candidateCode).toBe('CAND-SUB-12345678');

    // 3. Recruiter still sees raw candidateCode and can search by it
    const recruiterResult = await repo.listInterviews!(recruiterPrincipal, {
      search: 'CAN-RAW-SECRET',
    });
    expect(recruiterResult.items).toHaveLength(1);
    expect(recruiterResult.items[0]!.candidateCode).toBe('CAN-RAW-SECRET');
  });

  it('getClientDashboardSummary scopes every query by organizationId/ACTIVE and masks candidateCode and activity summaries', async () => {
    const submissionIdA = 'aaaaaaaa-1111-2222-3333-444444444444';
    const submissionIdB = 'bbbbbbbb-1111-2222-3333-444444444444';
    const submissionIdC = 'cccccccc-1111-2222-3333-444444444444';

    const candidateSubmissionFindMany = vi.fn(async () => [
      {
        id: submissionIdA,
        candidateId: 'cand-1',
        requisitionId: 'req-1',
        clientId: 'client-1',
        submittedAt: new Date('2026-11-10T01:00:00.000Z'),
        status: 'SUBMITTED',
        requisition: { id: 'req-1', title: 'Security Architect' },
        client: { id: 'client-1', name: 'Apex Bank' },
        assessment: { score: 88, criterionAssessments: [{ id: 'ca-1' }] },
      },
    ]);
    const interviewProposalFindMany = vi.fn(async () => [
      {
        id: 'prop-1',
        submissionId: submissionIdB,
        requisitionId: 'req-1',
        proposerUserId: 'recruiter-1',
        proposerRole: 'RECRUITER',
        startAt: new Date('2026-11-22T14:00:00.000Z'),
        endAt: new Date('2026-11-22T15:00:00.000Z'),
        timezone: 'UTC',
        format: 'VIDEO',
        status: 'ACCEPTED',
        reason: null,
        expiresAt: null,
        createdAt: new Date('2026-11-10T02:00:00.000Z'),
        updatedAt: new Date('2026-11-10T02:00:00.000Z'),
        submission: {
          candidateId: 'cand-2',
          requisition: {
            title: 'Security Architect',
            client: { id: 'client-1', name: 'Apex Bank' },
          },
        },
      },
    ]);
    const clientDecisionFindMany = vi.fn(async () => [
      {
        id: 'dec-1',
        decision: 'SHORTLIST',
        reason: 'Strong architecture depth',
        submissionId: submissionIdC,
        createdAt: new Date('2026-11-10T03:00:00.000Z'),
        submission: {
          candidateId: 'cand-3',
          requisitionId: 'req-1',
          requisition: { title: 'Security Architect' },
        },
      },
    ]);
    const requisitionFindMany = vi.fn(async () => [
      {
        id: 'req-1',
        title: 'Security Architect',
        clientId: 'client-1',
        client: { name: 'Apex Bank' },
        status: 'OPEN',
        submissions: [{ id: submissionIdA, candidateId: 'cand-1', requisitionId: 'req-1' }],
        interviewProposals: [
          { id: 'prop-1', requisitionId: 'req-1', submission: { candidateId: 'cand-2' } },
        ],
      },
    ]);
    const auditLogFindMany = vi.fn(async () => [
      {
        id: 'log-1',
        action: 'CANDIDATE_SUBMITTED_TO_CLIENT',
        resourceType: 'CandidateSubmission',
        candidateId: 'cand-1',
        requisitionId: 'req-1',
        createdAt: new Date('2026-11-10T01:00:00.000Z'),
        metadataJson: { submissionId: submissionIdA },
        actor: { role: 'RECRUITER' },
        candidate: { recordStatus: 'ACTIVE', candidateCode: 'CAN-LEAK-NEVER' },
        requisition: { title: 'Security Architect' },
        client: { name: 'Apex Bank' },
      },
    ]);

    const mockDb = {
      clientMembership: {
        findMany: vi.fn(async () => [
          { clientId: 'client-1', client: { id: 'client-1', name: 'Apex Bank' } },
        ]),
      },
      candidateSubmission: { findMany: candidateSubmissionFindMany },
      interviewProposal: { findMany: interviewProposalFindMany },
      clientDecision: { findMany: clientDecisionFindMany },
      requisition: { findMany: requisitionFindMany },
      auditLog: { findMany: auditLogFindMany },
      candidateConsent: {
        findMany: vi.fn(async () => [
          { candidateId: 'cand-1', requisitionId: 'req-1' },
          { candidateId: 'cand-2', requisitionId: 'req-1' },
          { candidateId: 'cand-3', requisitionId: 'req-1' },
        ]),
      },
    } as unknown as PrismaClient;

    const repo = createWorkflowRepository(mockDb);
    const summary = await repo.getClientDashboardSummary!(clientPrincipal);

    expect(summary.pendingReviews[0]!.candidateCode).toBe('CAND-SUB-AAAAAAAA');
    expect(summary.upcomingInterviews[0]!.candidateCode).toBe('CAND-SUB-BBBBBBBB');
    expect(summary.recentDecisions[0]!.candidateCode).toBe('CAND-SUB-CCCCCCCC');
    expect(summary.recentActivity[0]!.summary).toContain('CAND-SUB-AAAAAAAA');
    expect(summary.recentActivity[0]!.summary).not.toContain('CAN-LEAK-NEVER');

    // Every query enforces organizationId + ACTIVE/non-WITHDRAWN where appropriate
    expect(candidateSubmissionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          candidate: { recordStatus: 'ACTIVE' },
        }),
      }),
    );
    expect(interviewProposalFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          submission: expect.objectContaining({
            organizationId: 'org-1',
            status: { not: 'WITHDRAWN' },
            candidate: { recordStatus: 'ACTIVE' },
          }),
        }),
      }),
    );
    expect(clientDecisionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
          submission: expect.objectContaining({
            organizationId: 'org-1',
            status: { not: 'WITHDRAWN' },
            candidate: { recordStatus: 'ACTIVE' },
          }),
        }),
      }),
    );
    expect(requisitionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
        }),
      }),
    );
    expect(auditLogFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'org-1',
        }),
      }),
    );
  });

  it('redacts candidate identifiers from AI reasoning in getSubmissionForClient', async () => {
    const mockDb = {
      candidateSubmission: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'sub-1',
          organizationId: 'org-1',
          clientId: 'client-1',
          candidateId: 'cand-1',
          requisitionId: 'req-1',
          status: 'SUBMITTED_TO_CLIENT',
          submittedAt: new Date('2026-11-10T00:00:00Z'),
          requisition: { id: 'req-1', title: 'Backend Engineer' },
          candidate: {
            id: 'cand-1',
            candidateCode: 'CAN-9988',
            recordStatus: 'ACTIVE',
            profiles: [{ location: 'Bengaluru, Karnataka' }],
            consents: [
              {
                id: 'consent-1',
                requisitionId: 'req-1',
                confirmationName: 'Aarav Sharma',
                status: 'ACTIVE',
                withdrawnAt: null,
              },
            ],
          },
          assessment: {
            score: 88,
            coverage: 100,
            status: 'COMPLETE',
            criterionAssessments: [
              {
                status: 'MATCH',
                explanation:
                  'Aarav Sharma (aarav.sharma@example.com, CAN-9988) in Bengaluru, Karnataka demonstrated strong PostgreSQL skills.',
                criterion: {
                  label: 'PostgreSQL',
                  category: 'TECHNICAL_SKILL',
                  requirementType: 'MUST_HAVE',
                },
                evidence: [
                  {
                    quote: 'Contact Aarav Sharma at aarav.sharma@example.com about PostgreSQL',
                  },
                ],
              },
            ],
          },
          decisions: [],
          interviewProposals: [],
        }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: 'audit-1' }),
      },
      candidateConsent: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'consent-1',
          confirmationName: 'Aarav Sharma',
        }),
      },
    } as unknown as PrismaClient;

    const repo = createWorkflowRepository(mockDb);
    const detail = await repo.getSubmissionForClient('org-1', 'client-1', 'sub-1');

    expect(detail).not.toBeNull();
    expect(detail!.assessment).not.toBeNull();
    const criterion = detail!.assessment!.criteria[0]!;
    expect(criterion.reasoning).not.toContain('Aarav Sharma');
    expect(criterion.reasoning).not.toContain('aarav.sharma@example.com');
    expect(criterion.reasoning).not.toContain('CAN-9988');
    expect(criterion.reasoning).toContain('PostgreSQL');
    expect(criterion.verifiedQuotes[0]).not.toContain('Aarav Sharma');
    expect(criterion.verifiedQuotes[0]).not.toContain('aarav.sharma@example.com');
  });

  it('requires active CLIENT_HIRING_MANAGER membership on an ACTIVE client in listInterviews', async () => {
    const clientMembershipFindMany = vi.fn().mockResolvedValue([]);
    const mockDb = {
      clientMembership: { findMany: clientMembershipFindMany },
    } as unknown as PrismaClient;

    const repo = createWorkflowRepository(mockDb);
    const res = await repo.listInterviews!(clientPrincipal, {});

    expect(res.items).toEqual([]);
    expect(clientMembershipFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: clientPrincipal.userId,
          organizationId: clientPrincipal.organizationId,
          role: 'CLIENT_HIRING_MANAGER',
          status: 'ACTIVE',
          client: { status: 'ACTIVE' },
          user: { status: 'ACTIVE' },
        },
      }),
    );
  });

  it('listInterviews filters out candidates without active HIRING_USE consent and omits candidateId/proposerUserId for clients', async () => {
    const futureStart = new Date(Date.now() + 86_400_000);
    const futureEnd = new Date(Date.now() + 90_000_000);
    const mockDb = {
      clientMembership: {
        findMany: vi.fn().mockResolvedValue([{ clientId: 'client-1' }]),
      },
      interviewProposal: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'prop-consented',
            submissionId: 'sub-consented',
            requisitionId: 'req-1',
            proposerUserId: 'recruiter-internal-uuid',
            proposerRole: 'RECRUITER',
            startAt: futureStart,
            endAt: futureEnd,
            timezone: 'UTC',
            format: 'VIDEO',
            status: 'PROPOSED',
            reason: null,
            expiresAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            submission: {
              id: 'sub-consented',
              candidateId: 'cand-consented-uuid',
              clientId: 'client-1',
              status: 'INTERVIEW_PROPOSED',
              candidate: { id: 'cand-consented-uuid' },
              client: { name: 'Acme Corp' },
            },
            requisition: { id: 'req-1', title: 'Backend Engineer' },
          },
          {
            id: 'prop-withdrawn',
            submissionId: 'sub-withdrawn',
            requisitionId: 'req-1',
            proposerUserId: 'recruiter-internal-uuid',
            proposerRole: 'RECRUITER',
            startAt: futureStart,
            endAt: futureEnd,
            timezone: 'UTC',
            format: 'VIDEO',
            status: 'PROPOSED',
            reason: null,
            expiresAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            submission: {
              id: 'sub-withdrawn',
              candidateId: 'cand-withdrawn-uuid',
              clientId: 'client-1',
              status: 'INTERVIEW_PROPOSED',
              candidate: { id: 'cand-withdrawn-uuid' },
              client: { name: 'Acme Corp' },
            },
            requisition: { id: 'req-1', title: 'Backend Engineer' },
          },
        ]),
      },
      candidateConsent: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ candidateId: 'cand-consented-uuid', requisitionId: 'req-1' }]),
      },
    } as unknown as PrismaClient;

    const repo = createWorkflowRepository(mockDb);
    const res = await repo.listInterviews!(clientPrincipal, {});

    expect(res.items).toHaveLength(1);
    expect(res.items[0]!.id).toBe('prop-consented');
    expect('candidateId' in res.items[0]!).toBe(false);
    expect('proposerUserId' in res.items[0]!).toBe(false);
    expect(res.items[0]!.candidateCode).toMatch(/^CAND-SUB-/);
  });

  it('getClientDashboardSummary filters out unconsented candidates and omits candidateId/proposerUserId', async () => {
    const futureStart = new Date(Date.now() + 86_400_000);
    const futureEnd = new Date(Date.now() + 90_000_000);
    const mockDb = {
      clientMembership: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { clientId: 'client-1', client: { id: 'client-1', name: 'Acme Corp' } },
          ]),
      },
      candidateSubmission: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'sub-1',
            candidateId: 'cand-active',
            requisitionId: 'req-1',
            clientId: 'client-1',
            status: 'SUBMITTED',
            submittedAt: new Date(),
            requisition: { id: 'req-1', title: 'Engineer' },
            client: { id: 'client-1', name: 'Acme Corp' },
            assessment: { score: 88, criterionAssessments: [{ id: 'c1' }] },
          },
          {
            id: 'sub-2',
            candidateId: 'cand-no-consent',
            requisitionId: 'req-1',
            clientId: 'client-1',
            status: 'SUBMITTED',
            submittedAt: new Date(),
            requisition: { id: 'req-1', title: 'Engineer' },
            client: { id: 'client-1', name: 'Acme Corp' },
            assessment: { score: 92, criterionAssessments: [{ id: 'c2' }] },
          },
        ]),
      },
      interviewProposal: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'ip-1',
            submissionId: 'sub-1',
            requisitionId: 'req-1',
            proposerUserId: 'rec-secret-id',
            proposerRole: 'RECRUITER',
            startAt: futureStart,
            endAt: futureEnd,
            timezone: 'UTC',
            format: 'VIDEO',
            status: 'ACCEPTED',
            reason: null,
            expiresAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            submission: {
              candidateId: 'cand-active',
              requisition: { title: 'Engineer', client: { id: 'client-1', name: 'Acme Corp' } },
            },
          },
          {
            id: 'ip-2',
            submissionId: 'sub-2',
            requisitionId: 'req-1',
            proposerUserId: 'rec-secret-id',
            proposerRole: 'RECRUITER',
            startAt: futureStart,
            endAt: futureEnd,
            timezone: 'UTC',
            format: 'VIDEO',
            status: 'ACCEPTED',
            reason: null,
            expiresAt: null,
            createdAt: new Date(),
            updatedAt: new Date(),
            submission: {
              candidateId: 'cand-no-consent',
              requisition: { title: 'Engineer', client: { id: 'client-1', name: 'Acme Corp' } },
            },
          },
        ]),
      },
      clientDecision: { findMany: vi.fn().mockResolvedValue([]) },
      requisition: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'req-1',
            title: 'Engineer',
            clientId: 'client-1',
            client: { name: 'Acme Corp' },
            status: 'OPEN',
            submissions: [
              { id: 'sub-1', candidateId: 'cand-active', requisitionId: 'req-1' },
              { id: 'sub-2', candidateId: 'cand-no-consent', requisitionId: 'req-1' },
            ],
            interviewProposals: [
              { id: 'ip-1', requisitionId: 'req-1', submission: { candidateId: 'cand-active' } },
              {
                id: 'ip-2',
                requisitionId: 'req-1',
                submission: { candidateId: 'cand-no-consent' },
              },
            ],
          },
        ]),
      },
      auditLog: { findMany: vi.fn().mockResolvedValue([]) },
      candidateConsent: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ candidateId: 'cand-active', requisitionId: 'req-1' }]),
      },
    } as unknown as PrismaClient;

    const repo = createWorkflowRepository(mockDb);
    const summary = await repo.getClientDashboardSummary!(clientPrincipal);

    expect(summary.pendingReviews).toHaveLength(1);
    expect(summary.pendingReviews[0]!.submissionId).toBe('sub-1');
    expect(summary.upcomingInterviews).toHaveLength(1);
    expect('candidateId' in summary.upcomingInterviews[0]!).toBe(false);
    expect('proposerUserId' in summary.upcomingInterviews[0]!).toBe(false);
    expect(summary.activeRequisitions[0]!.activeSubmissionsCount).toBe(1);
    expect(summary.activeRequisitions[0]!.interviewsCount).toBe(1);
  });

  it('recordClientFeedback rejects inactive client membership inside transaction (TOCTOU protection)', async () => {
    const mockTx = {
      clientMembership: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      candidateSubmission: { findFirst: vi.fn() },
    };
    const mockDb = {
      $transaction: vi.fn().mockImplementation(async (cb) => cb(mockTx)),
    } as unknown as PrismaClient;

    const repo = createWorkflowRepository(mockDb);
    await expect(
      repo.recordClientFeedback(
        'org-1',
        'client-1',
        'sub-1',
        'user-1',
        'mem-revoked',
        'SHORTLIST',
        'Strong technical fit',
      ),
    ).rejects.toThrow('Client membership or account is no longer active.');
    expect(mockTx.candidateSubmission.findFirst).not.toHaveBeenCalled();
  });
});

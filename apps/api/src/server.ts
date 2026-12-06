import { createServer } from 'node:http';

import { disconnectDatabase } from '@talentlens/database';

import { createApp } from './app.js';
import { createAuthService } from './modules/auth/auth.service.js';
import { createAuthRepository } from './modules/auth/auth.repository.js';
import type { AuthRepository } from './modules/auth/auth.repository.js';
import type { SessionRepository } from './modules/auth/session.repository.js';
import { createSessionRepository } from './modules/auth/session.repository.js';
import { createSessionService, type SessionService } from './modules/auth/session.service.js';
import { loadEnvironment } from './config/env.js';
import { createShutdownHandler } from './lifecycle.js';
import { createRequisitionRepository } from './modules/requisitions/requisition.repository.js';
import { createRequisitionService } from './modules/requisitions/requisition.service.js';
import { createMultiProviderJdExtractionProvider } from './modules/scorecards/jd-extraction.provider.js';
import { createScorecardRepository } from './modules/scorecards/scorecard.repository.js';
import { createScorecardService } from './modules/scorecards/scorecard.service.js';
import { createResumeRepository } from './modules/resumes/resume.repository.js';
import { createResumeService } from './modules/resumes/resume.service.js';
import { createConsentRepository } from './modules/consent/consent.repository.js';
import { createConsentService } from './modules/consent/consent.service.js';
import {
  NullEmailProvider,
  SmtpEmailProvider,
  TransactionalEmailService,
} from './modules/email/index.js';
import { initializeIdempotencySecret, initializeKeyRing } from './modules/email/email.crypto.js';
import { createAssessmentRepository } from './modules/assessments/assessment.repository.js';
import { createAssessmentService } from './modules/assessments/assessment.service.js';
import { createWorkflowRepository } from './modules/workflow/workflow.repository.js';
import { createWorkflowService } from './modules/workflow/workflow.service.js';
import { createAuthorizationService } from './modules/authorization/authorization.service.js';

const environment = loadEnvironment();

// Validate fail-closed cryptographic configuration on API startup
initializeIdempotencySecret();
initializeKeyRing();
let sessionService: SessionService | undefined;
let sessionRepository: SessionRepository | undefined;
let authRepository: AuthRepository | undefined;
let requisitionRepository: ReturnType<typeof createRequisitionRepository> | undefined;
let requisitionService: ReturnType<typeof createRequisitionService> | undefined;
let scorecardRepository: ReturnType<typeof createScorecardRepository> | undefined;
let scorecardService: ReturnType<typeof createScorecardService> | undefined;
let resumeRepository: ReturnType<typeof createResumeRepository> | undefined;
let resumeService: ReturnType<typeof createResumeService> | undefined;
let consentRepository: ReturnType<typeof createConsentRepository> | undefined;
let consentService: ReturnType<typeof createConsentService> | undefined;
let assessmentRepository: ReturnType<typeof createAssessmentRepository> | undefined;
let assessmentService: ReturnType<typeof createAssessmentService> | undefined;
let workflowRepository: ReturnType<typeof createWorkflowRepository> | undefined;
let workflowService: ReturnType<typeof createWorkflowService> | undefined;
let authorizationService: ReturnType<typeof createAuthorizationService> | undefined;
const emailDeliveryService = environment.smtpHost
  ? new TransactionalEmailService({
    provider: new SmtpEmailProvider({
      host: environment.smtpHost,
      port: environment.smtpPort ?? 587,
      user: environment.smtpUser,
      pass: environment.smtpPass,
      secure: environment.smtpSecure,
      requireTls: environment.smtpRequireTls,
      fromAddress: environment.emailFrom ?? 'no-reply@talentlens.ai',
    }),
    fromAddress: environment.emailFrom ?? 'no-reply@talentlens.ai',
  })
  : new TransactionalEmailService({
    provider: new NullEmailProvider(),
  });
const extractionProvider = createMultiProviderJdExtractionProvider({
  providerOrder: environment.aiProviderOrder,
  geminiApiKey: environment.geminiApiKey,
  geminiModel: environment.geminiModel,
  geminiFallbackModel: environment.geminiFallbackModel,
  geminiTimeoutMs: environment.geminiTimeoutMs,
  groqApiKey: environment.groqApiKey,
  groqModel: environment.groqModel,
  groqBaseUrl: environment.groqBaseUrl,
  groqTimeoutMs: environment.groqTimeoutMs,
  onGeminiFallback: (event) => {
    console.warn(
      `[api-jd-fallback] from=${event.fromModel} to=${event.toModel} reason=${event.reasonKind} primaryAttempts=${event.primaryAttempts}`,
    );
  },
  onProviderFailover: (event) => {
    console.warn(
      `[api-jd-failover] from=${event.fromProvider} to=${event.toProvider} reason=${event.reasonKind} skippedUnconfigured=${Boolean(event.skippedUnconfigured)}`,
    );
  },
});
const lazySessionService: SessionService = {
  createSession: (...args) => {
    sessionService ??= createSessionService({
      repository: getSessionRepository(),
    });
    return sessionService.createSession(...args);
  },
  validateSession: (...args) => {
    sessionService ??= createSessionService({
      repository: getSessionRepository(),
    });
    return sessionService.validateSession(...args);
  },
  revokeSession: (...args) => {
    sessionService ??= createSessionService({
      repository: getSessionRepository(),
    });
    return sessionService.revokeSession(...args);
  },
  revokeUserSessions: (...args) => {
    sessionService ??= createSessionService({
      repository: getSessionRepository(),
    });
    return sessionService.revokeUserSessions(...args);
  },
  revokeOtherUserSessions: (...args) => {
    sessionService ??= createSessionService({
      repository: getSessionRepository(),
    });
    return sessionService.revokeOtherUserSessions(...args);
  },
};
const lazyAuthRepository: AuthRepository = {
  findUserByOrganizationAndEmail: (...args) => {
    authRepository ??= createAuthRepository();
    return authRepository.findUserByOrganizationAndEmail(...args);
  },
  findUserById: (...args) => {
    authRepository ??= createAuthRepository();
    return authRepository.findUserById(...args);
  },
  updateUserPassword: (...args) => {
    authRepository ??= createAuthRepository();
    return authRepository.updateUserPassword(...args);
  },
  activateUser: (...args) => {
    authRepository ??= createAuthRepository();
    return authRepository.activateUser(...args);
  },
  updateUserName: (...args) => {
    authRepository ??= createAuthRepository();
    return authRepository.updateUserName(...args);
  },
  activateUserWithToken: (...args) => {
    authRepository ??= createAuthRepository();
    return authRepository.activateUserWithToken(...args);
  },
  resetPasswordWithToken: (...args) => {
    authRepository ??= createAuthRepository();
    return authRepository.resetPasswordWithToken(...args);
  },
};

function getSessionRepository(): SessionRepository {
  sessionRepository ??= createSessionRepository();
  return sessionRepository;
}

function getRequisitionService(): ReturnType<typeof createRequisitionService> {
  requisitionRepository ??= createRequisitionRepository();
  requisitionService ??= createRequisitionService({
    repository: requisitionRepository,
  });
  return requisitionService;
}

function getScorecardService(): ReturnType<typeof createScorecardService> {
  scorecardRepository ??= createScorecardRepository();
  scorecardService ??= createScorecardService({
    repository: scorecardRepository,
    extractionProvider,
  });
  return scorecardService;
}

function getResumeService(): ReturnType<typeof createResumeService> {
  resumeRepository ??= createResumeRepository();
  resumeService ??= createResumeService({
    repository: resumeRepository,
  });
  return resumeService;
}

function getConsentService(): ReturnType<typeof createConsentService> {
  consentRepository ??= createConsentRepository();
  consentService ??= createConsentService({
    repository: consentRepository,
    emailDeliveryService,
    applicationOrigin: environment.appOrigin,
    approvedPolicies: environment.approvedPolicies,
    approvedPolicyVersions: environment.approvedPolicyVersions,
  });
  return consentService;
}

function getAssessmentService(): ReturnType<typeof createAssessmentService> {
  assessmentRepository ??= createAssessmentRepository();
  assessmentService ??= createAssessmentService(assessmentRepository);
  return assessmentService;
}

function getWorkflowService(): ReturnType<typeof createWorkflowService> {
  workflowRepository ??= createWorkflowRepository();
  workflowService ??= createWorkflowService(workflowRepository, {
    applicationOrigin: environment.appOrigin ?? 'http://localhost:5173',
  });
  return workflowService;
}

function getAuthorizationService(): ReturnType<typeof createAuthorizationService> {
  authorizationService ??= createAuthorizationService();
  return authorizationService;
}

const useSecureCookies =
  environment.nodeEnv === 'production' ||
  (environment.nodeEnv === 'staging' && environment.appOrigin.startsWith('https://'));

const server = createServer(
  createApp({
    auth: {
      authService: createAuthService({
        repository: lazyAuthRepository,
        sessionService: lazySessionService,
        emailDeliveryService,
        applicationOrigin: environment.appOrigin,
      }),
      sessionService: lazySessionService,
      applicationOrigin: environment.appOrigin,
      isProduction: useSecureCookies,
    },
    requisitions: {
      service: {
        create: (...args) => getRequisitionService().create(...args),
        list: (...args) => getRequisitionService().list(...args),
        get: (...args) => getRequisitionService().get(...args),
        update: (...args) => getRequisitionService().update(...args),
        transitionStatus: (...args) => getRequisitionService().transitionStatus(...args),
      },
      sessionService: lazySessionService,
      applicationOrigin: environment.appOrigin,
      isProduction: useSecureCookies,
    },
    scorecards: {
      service: {
        generate: (...args) => getScorecardService().generate(...args),
        list: (...args) => getScorecardService().list(...args),
        get: (...args) => getScorecardService().get(...args),
        update: (...args) => getScorecardService().update(...args),
        approve: (...args) => getScorecardService().approve(...args),
      },
      sessionService: lazySessionService,
      applicationOrigin: environment.appOrigin,
      isProduction: useSecureCookies,
    },
    resumes: {
      service: {
        uploadResumes: (...args) => getResumeService().uploadResumes(...args),
        listResumes: (...args) => getResumeService().listResumes(...args),
        getResumeDetails: (...args) => getResumeService().getResumeDetails(...args),
        getExtraction: (...args) => getResumeService().getExtraction(...args),
        getResumeFile: (...args) => getResumeService().getResumeFile(...args),
        releaseHeldProcessingJobs: (...args) =>
          getResumeService().releaseHeldProcessingJobs(...args),
        reuseCandidateResumeForRequisition: (...args) =>
          getResumeService().reuseCandidateResumeForRequisition(...args),
        finalizeBatch: (...args) => getResumeService().finalizeBatch(...args),
        getBatchStatus: (...args) => getResumeService().getBatchStatus(...args),
      },
      sessionService: lazySessionService,
      applicationOrigin: environment.appOrigin,
      isProduction: useSecureCookies,
    },
    consent: {
      consentService: {
        createInvitation: (...args) => getConsentService().createInvitation(...args),
        inspectNotice: (...args) => getConsentService().inspectNotice(...args),
        acceptConsent: (...args) => getConsentService().acceptConsent(...args),
        declineConsent: (...args) => getConsentService().declineConsent(...args),
        requestWithdrawal: (...args) => getConsentService().requestWithdrawal(...args),
        confirmWithdrawal: (...args) => getConsentService().confirmWithdrawal(...args),
        requestCandidateDeletion: (...args) =>
          getConsentService().requestCandidateDeletion(...args),
        confirmCandidateDeletion: (...args) =>
          getConsentService().confirmCandidateDeletion(...args),
        createDeletionRequest: (...args) => getConsentService().createDeletionRequest(...args),
        processDeletionRequest: (...args) => getConsentService().processDeletionRequest(...args),
      },
      sessionService: lazySessionService,
      applicationOrigin: environment.appOrigin,
      isProduction: useSecureCookies,
    },
    assessments: {
      service: {
        enqueue: (...args) => getAssessmentService().enqueue(...args),
        getById: (...args) => getAssessmentService().getById(...args),
        list: (...args) => getAssessmentService().list(...args),
      },
      sessionService: lazySessionService,
      applicationOrigin: environment.appOrigin,
      isProduction: useSecureCookies,
    },
    workflow: {
      service: {
        listCandidatesForRequisition: (...args) =>
          getWorkflowService().listCandidatesForRequisition(...args),
        getCandidateDetail: (...args) => getWorkflowService().getCandidateDetail(...args),
        recordCandidateReview: (...args) => getWorkflowService().recordCandidateReview(...args),
        recordShortlist: (...args) => getWorkflowService().recordShortlist(...args),
        submitCandidateToClient: (...args) => getWorkflowService().submitCandidateToClient(...args),
        listSubmissionsForRequisition: (...args) =>
          getWorkflowService().listSubmissionsForRequisition(...args),
        getSubmissionForRequisition: (...args) =>
          getWorkflowService().getSubmissionForRequisition(...args),
        listSubmissionsForClient: (...args) =>
          getWorkflowService().listSubmissionsForClient(...args),
        getSubmissionForClient: (...args) => getWorkflowService().getSubmissionForClient(...args),
        recordClientFeedback: (...args) => getWorkflowService().recordClientFeedback(...args),
        recordClientInterviewProposal: (...args) =>
          getWorkflowService().recordClientInterviewProposal(...args),
        respondToInterview: (...args) => getWorkflowService().respondToInterview(...args),
        respondToInterviewAsClient: (...args) =>
          getWorkflowService().respondToInterviewAsClient(...args),
        listAuthorizedClients: (...args) => getWorkflowService().listAuthorizedClients(...args),
        createClient: (...args) => getWorkflowService().createClient(...args),
        updateClient: (...args) => getWorkflowService().updateClient(...args),
        getClient: (...args) => getWorkflowService().getClient(...args),
        listClientMembers: (...args) => getWorkflowService().listClientMembers(...args),
        inviteClientMember: (...args) => getWorkflowService().inviteClientMember(...args),
        getCandidateTimeline: (...args) => getWorkflowService().getCandidateTimeline(...args),
        listGlobalCandidates: (...args) => getWorkflowService().listGlobalCandidates(...args),
        listInterviews: (...args) => getWorkflowService().listInterviews(...args),
        getDashboardSummary: (...args) => getWorkflowService().getDashboardSummary(...args),
      },
      sessionService: lazySessionService,
      authorizationService: {
        authorizeClientMembership: (...args) =>
          getAuthorizationService().authorizeClientMembership(...args),
      },
      applicationOrigin: environment.appOrigin,
      isProduction: useSecureCookies,
    },
    trustedProxyIps: environment.trustedProxyIps,
  }),
);

server.listen(environment.apiPort, () => {
  console.log(`TalentLens API listening on http://localhost:${environment.apiPort}`);
});

const shutdown = createShutdownHandler(server, disconnectDatabase);

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

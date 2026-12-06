import type {
  ConsentPurpose,
  ConsentStatus,
  ConsentCaptureMethod,
  ConsentInvitationStatus,
  InvitationDeliveryStatus,
  WithdrawalRequestStatus,
} from '@talentlens/database';

export type {
  ConsentPurpose,
  ConsentStatus,
  ConsentCaptureMethod,
  ConsentInvitationStatus,
  InvitationDeliveryStatus,
  WithdrawalRequestStatus,
};

export interface ConsentInvitationDto {
  id: string;
  candidateId: string;
  requisitionId: string;
  email: string;
  purpose: ConsentPurpose;
  status: ConsentInvitationStatus;
  policyVersion: string;
  noticeTextHash: string;
  noticeText?: string | null;
  deliveryStatus: InvitationDeliveryStatus;
  deliveryError?: string | null;
  expiresAt: string;
  createdAt: string;
  outboxId?: string | undefined;
}

export interface ConsentNoticeData {
  organizationId: string;
  organizationName: string;
  requisitionTitle: string;
  clientName?: string;
  candidateCode?: string;
  purpose: ConsentPurpose;
  policyVersion: string;
  noticeTextHash: string;
  noticeText?: string | null;
  expiresAt: string;
}

export interface ConsentNoticeDto extends ConsentNoticeData {
  isPolicyApproved: boolean;
  noticeText: string;
}

export interface ConsentAcceptResult {
  status: 'ACCEPTED';
  consentId?: string;
  candidateId: string;
  requisitionId: string;
  purpose: ConsentPurpose;
  policyVersion: string;
  capturedAt: string;
  releasedJobCount: number;
}

export interface ConsentDeclineResult {
  status: 'DECLINED';
  candidateId: string;
  requisitionId: string;
}

export interface ConsentWithdrawalRequestResult {
  message: string;
}

export interface ConsentWithdrawalConfirmResult {
  status: 'WITHDRAWN';
  candidateId: string;
  withdrawnAt: string;
  heldJobCount: number;
}

export interface DeletionRequestDto {
  id: string;
  candidateId: string;
  organizationId: string;
  status: 'REQUESTED' | 'PROCESSING' | 'COMPLETED' | 'PARTIALLY_BLOCKED' | 'REJECTED';
  requestedAt: string;
  processedAt?: string | null;
  resultSummary?: string | null;
}

export interface ProcessDeletionResult {
  deletionRequestId: string;
  candidateId: string;
  status: 'COMPLETED';
  deletedResumeCount: number;
  anonymizedRecords: string[];
  processedAt: string;
}

export interface CandidateDeletionConfirmResult {
  status: 'COMPLETED' | 'PENDING_RETRY';
  candidateId: string;
  deletionRequestId: string;
  message?: string | undefined;
}

export class ConsentError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code: string, statusCode = 400) {
    super(message);
    this.name = 'ConsentError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class ConsentContextNotFoundError extends ConsentError {
  constructor(message = 'Requisition or candidate not found or recruiter not authorized') {
    super(message, 'RESOURCE_NOT_FOUND', 404);
    this.name = 'ConsentContextNotFoundError';
  }
}

export class DeletionStorageFailureError extends ConsentError {
  public readonly deletionRequestId: string;

  constructor(deletionRequestId: string, detail: string) {
    super(`STORAGE_DELETION_FAILED: ${detail}`, 'DELETION_PARTIALLY_BLOCKED', 503);
    this.name = 'DeletionStorageFailureError';
    this.deletionRequestId = deletionRequestId;
  }
}

export class DeletionInProgressError extends ConsentError {
  constructor(message = 'Deletion request is already being processed') {
    super(message, 'DELETION_IN_PROGRESS', 409);
    this.name = 'DeletionInProgressError';
  }
}

export class CandidateAlreadyDeletedError extends ConsentError {
  constructor(message = 'Candidate has already been permanently deleted') {
    super(message, 'CANDIDATE_ALREADY_DELETED', 409);
    this.name = 'CandidateAlreadyDeletedError';
  }
}

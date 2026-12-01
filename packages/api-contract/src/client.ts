import type {
  AccessRequest,
  ClinicianLabelAssertion,
  DraftRecord,
  EnteredInErrorAssertion,
  OrganizationId,
  RecordId,
  RetractedWrongPatientAssertion,
  SubjectId,
  VersionId,
} from '@glanis/domain';
import type {
  AccessRequestsResponse,
  AddClinicianLabelRequest,
  ApplyGrantRequest,
  ApplyGrantResponse,
  ApplyRevocationRequest,
  ApplyRevocationResponse,
  AuditLogResponse,
  AuthoredRecordsResponse,
  ChangeFeedResponse,
  ClinicianActionRequest,
  CreateAccessRequestBody,
  CreateDraftRequest,
  DeclineAccessRequestBody,
  DeliverRecordsRequest,
  DeliverRecordsResponse,
  GrantsResponse,
  LinkPatientRequest,
  LinkPatientResponse,
  ManifestResponse,
  NodeInfoResponse,
  PatientRegistration,
  PublishManifestRequest,
  PushUpdatesRequest,
  PushUpdatesResponse,
  ReadReceivedRecordResponse,
  ReceivedRecordsResponse,
  RegisterPatientRequest,
  RetentionStateResponse,
  SignOffDraftRequest,
  SignOffDraftResponse,
  UpdateDraftRequest,
} from './types.js';

export class GlanisApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'GlanisApiError';
  }
}

export class GlanisApiClient {
  private readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as unknown) : undefined;
    if (!res.ok) {
      const errObj = json as { error?: string; details?: unknown } | undefined;
      throw new GlanisApiError(
        res.status,
        errObj?.error ?? `HTTP ${res.status} on ${method} ${path}`,
        errObj?.details,
      );
    }
    return json as T;
  }

  getNodeInfo(): Promise<NodeInfoResponse> {
    return this.request('GET', '/api/node/info');
  }

  registerPatient(
    orgId: OrganizationId,
    body: RegisterPatientRequest,
  ): Promise<PatientRegistration> {
    return this.request('POST', `/api/orgs/${encodeURIComponent(orgId)}/patients`, body);
  }

  linkPatient(orgId: OrganizationId, body: LinkPatientRequest): Promise<LinkPatientResponse> {
    return this.request('POST', `/api/orgs/${encodeURIComponent(orgId)}/link`, body);
  }

  getAuthoredRecords(orgId: OrganizationId, subject: SubjectId): Promise<AuthoredRecordsResponse> {
    return this.request(
      'GET',
      `/api/orgs/${encodeURIComponent(orgId)}/patients/${encodeURIComponent(subject)}/authored`,
    );
  }

  createDraft(
    orgId: OrganizationId,
    subject: SubjectId,
    body: CreateDraftRequest,
  ): Promise<DraftRecord> {
    return this.request(
      'POST',
      `/api/orgs/${encodeURIComponent(orgId)}/patients/${encodeURIComponent(subject)}/drafts`,
      body,
    );
  }

  updateDraft(
    orgId: OrganizationId,
    draftId: string,
    body: UpdateDraftRequest,
  ): Promise<DraftRecord> {
    return this.request(
      'PATCH',
      `/api/orgs/${encodeURIComponent(orgId)}/drafts/${encodeURIComponent(draftId)}`,
      body,
    );
  }

  signOffDraft(
    orgId: OrganizationId,
    draftId: string,
    body: SignOffDraftRequest,
  ): Promise<SignOffDraftResponse> {
    return this.request(
      'POST',
      `/api/orgs/${encodeURIComponent(orgId)}/drafts/${encodeURIComponent(draftId)}/sign-off`,
      body,
    );
  }

  addClinicianLabel(
    orgId: OrganizationId,
    versionId: VersionId,
    body: AddClinicianLabelRequest,
  ): Promise<ClinicianLabelAssertion> {
    return this.request(
      'POST',
      `/api/orgs/${encodeURIComponent(orgId)}/records/${encodeURIComponent(versionId)}/labels`,
      body,
    );
  }

  markEnteredInError(
    orgId: OrganizationId,
    versionId: VersionId,
    body: ClinicianActionRequest,
  ): Promise<EnteredInErrorAssertion> {
    return this.request(
      'POST',
      `/api/orgs/${encodeURIComponent(orgId)}/records/${encodeURIComponent(versionId)}/entered-in-error`,
      body,
    );
  }

  retractWrongPatient(
    orgId: OrganizationId,
    recordId: RecordId,
    body: ClinicianActionRequest,
  ): Promise<RetractedWrongPatientAssertion> {
    return this.request(
      'POST',
      `/api/orgs/${encodeURIComponent(orgId)}/records/by-record/${encodeURIComponent(recordId)}/retract-wrong-patient`,
      body,
    );
  }

  publishManifest(
    orgId: OrganizationId,
    subject: SubjectId,
    body: PublishManifestRequest,
  ): Promise<ManifestResponse> {
    return this.request(
      'PUT',
      `/api/orgs/${encodeURIComponent(orgId)}/patients/${encodeURIComponent(subject)}/manifest`,
      body,
    );
  }

  getManifest(
    orgId: OrganizationId,
    subject: SubjectId,
    clinicianId?: string,
  ): Promise<ManifestResponse> {
    const q = clinicianId ? `?clinicianId=${encodeURIComponent(clinicianId)}` : '';
    return this.request(
      'GET',
      `/api/orgs/${encodeURIComponent(orgId)}/patients/${encodeURIComponent(subject)}/manifest${q}`,
    );
  }

  createAccessRequest(
    orgId: OrganizationId,
    subject: SubjectId,
    body: CreateAccessRequestBody,
  ): Promise<AccessRequest> {
    return this.request(
      'POST',
      `/api/orgs/${encodeURIComponent(orgId)}/patients/${encodeURIComponent(subject)}/requests`,
      body,
    );
  }

  getAccessRequests(orgId: OrganizationId, subject: SubjectId): Promise<AccessRequestsResponse> {
    return this.request(
      'GET',
      `/api/orgs/${encodeURIComponent(orgId)}/patients/${encodeURIComponent(subject)}/requests`,
    );
  }

  declineAccessRequest(
    orgId: OrganizationId,
    subject: SubjectId,
    requestId: string,
    body: DeclineAccessRequestBody,
  ): Promise<{ request: AccessRequest }> {
    return this.request(
      'POST',
      `/api/orgs/${encodeURIComponent(orgId)}/patients/${encodeURIComponent(subject)}/requests/${encodeURIComponent(requestId)}/decline`,
      body,
    );
  }

  applyGrant(orgId: OrganizationId, body: ApplyGrantRequest): Promise<ApplyGrantResponse> {
    return this.request('POST', `/api/orgs/${encodeURIComponent(orgId)}/grants`, body);
  }

  applyRevocation(
    orgId: OrganizationId,
    body: ApplyRevocationRequest,
  ): Promise<ApplyRevocationResponse> {
    return this.request('POST', `/api/orgs/${encodeURIComponent(orgId)}/revocations`, body);
  }

  getGrants(orgId: OrganizationId, subject: SubjectId): Promise<GrantsResponse> {
    return this.request(
      'GET',
      `/api/orgs/${encodeURIComponent(orgId)}/patients/${encodeURIComponent(subject)}/grants`,
    );
  }

  deliverRecords(
    orgId: OrganizationId,
    body: DeliverRecordsRequest,
  ): Promise<DeliverRecordsResponse> {
    return this.request('POST', `/api/orgs/${encodeURIComponent(orgId)}/deliveries`, body);
  }

  pushUpdates(orgId: OrganizationId, body: PushUpdatesRequest): Promise<PushUpdatesResponse> {
    return this.request('POST', `/api/orgs/${encodeURIComponent(orgId)}/updates`, body);
  }

  getReceivedRecords(
    orgId: OrganizationId,
    subject: SubjectId,
    clinicianId: string,
  ): Promise<ReceivedRecordsResponse> {
    return this.request(
      'GET',
      `/api/orgs/${encodeURIComponent(orgId)}/patients/${encodeURIComponent(subject)}/received?clinicianId=${encodeURIComponent(clinicianId)}`,
    );
  }

  readReceivedRecord(
    orgId: OrganizationId,
    subject: SubjectId,
    versionId: VersionId,
    clinicianId: string,
  ): Promise<ReadReceivedRecordResponse> {
    return this.request(
      'POST',
      `/api/orgs/${encodeURIComponent(orgId)}/patients/${encodeURIComponent(subject)}/received/${encodeURIComponent(versionId)}/access`,
      { clinicianId },
    );
  }

  pullFeed(
    orgId: OrganizationId,
    subject: SubjectId,
    afterCursor = 0,
  ): Promise<ChangeFeedResponse> {
    return this.request(
      'GET',
      `/api/orgs/${encodeURIComponent(orgId)}/patients/${encodeURIComponent(subject)}/feed?afterCursor=${afterCursor}`,
    );
  }

  getRetentionState(orgId: OrganizationId, subject: SubjectId): Promise<RetentionStateResponse> {
    return this.request(
      'GET',
      `/api/orgs/${encodeURIComponent(orgId)}/patients/${encodeURIComponent(subject)}/retention-state`,
    );
  }

  getAuditLog(): Promise<AuditLogResponse> {
    return this.request('GET', '/api/audit');
  }
}

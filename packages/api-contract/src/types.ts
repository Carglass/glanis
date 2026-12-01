import type {
  AccessPurpose,
  AccessRequest,
  AuditCheckpoint,
  AuditEvent,
  CategoryId,
  ClinicianId,
  ClinicianLabelAssertion,
  DeliveryBinding,
  DerivedVersionStatus,
  DiscoveryManifest,
  DraftId,
  DraftRecord,
  EnteredInErrorAssertion,
  Grant,
  GrantDenialReason,
  GrantId,
  IsoTimestamp,
  LinkStatement,
  NodeId,
  Organization,
  OrganizationId,
  PatientRestriction,
  RecordContent,
  RecordId,
  RecordVersion,
  RequestDecline,
  RequestId,
  RetractedWrongPatientAssertion,
  Revocation,
  SensitivityLabel,
  SubjectId,
  SupersessionAssertion,
  VersionId,
} from '@glanis/domain';

export interface PatientRegistration {
  organizationId: OrganizationId;
  subject: SubjectId;
  displayName: string;
  linked: boolean;
  linkedAt?: IsoTimestamp;
}

export interface NodeInfoResponse {
  nodeId: NodeId;
  organizations: Organization[];
  patients: PatientRegistration[];
}

export interface RegisterPatientRequest {
  displayName: string;
  subject?: SubjectId;
}

export interface LinkPatientRequest {
  subject: SubjectId;
  patientPublicKeyHex: string;
}

export interface LinkPatientResponse {
  linkStatement: LinkStatement;
}

export interface CreateDraftRequest {
  clinicianId: ClinicianId;
  category: CategoryId;
  sensitivityLabels: SensitivityLabel[];
  content: RecordContent;
  recordId?: RecordId;
  previousVersionId?: VersionId | null;
}

export interface UpdateDraftRequest {
  clinicianId: ClinicianId;
  category?: CategoryId;
  sensitivityLabels?: SensitivityLabel[];
  content?: RecordContent;
}

export interface SignOffDraftRequest {
  clinicianId: ClinicianId;
}

export interface SignOffDraftResponse {
  version: RecordVersion;
  supersessionAssertion?: SupersessionAssertion;
}

export interface AddClinicianLabelRequest {
  clinicianId: ClinicianId;
  addedLabels: SensitivityLabel[];
}

export interface ClinicianActionRequest {
  clinicianId: ClinicianId;
}

export interface AuthoredRecordsResponse {
  drafts: DraftRecord[];
  versions: RecordVersion[];
  labels: ClinicianLabelAssertion[];
  supersessions: SupersessionAssertion[];
  enteredInError: EnteredInErrorAssertion[];
  retracted: RetractedWrongPatientAssertion[];
}

export interface PublishManifestRequest {
  manifest: DiscoveryManifest;
}

export interface ManifestResponse {
  linked: boolean;
  manifest: DiscoveryManifest | null;
}

export interface CreateAccessRequestBody {
  clinicianId: ClinicianId;
  kind: 'targeted' | 'open';
  categories: CategoryId[];
  requestedSensitive: SensitivityLabel[];
  purpose: AccessPurpose;
  requestedDurationDays: number;
}

export interface AccessRequestsResponse {
  requests: AccessRequest[];
}

export interface DeclineAccessRequestBody {
  decline: RequestDecline;
}

export interface ApplyGrantRequest {
  grant: Grant;
}

export interface ApplyGrantResponse {
  grant: Grant;
  appliedAt: IsoTimestamp;
  carriedOverVersionIds: VersionId[];
  sealedVersionIds: VersionId[];
  deletedVersionIds: VersionId[];
  unsealedVersionIds: VersionId[];
}

export interface ApplyRevocationRequest {
  revocation: Revocation;
}

export interface ApplyRevocationResponse {
  revocation: Revocation;
  appliedAt: IsoTimestamp;
  sealedVersionIds: VersionId[];
  deletedVersionIds: VersionId[];
}

export interface GrantsResponse {
  grants: Grant[];
  revocations: Revocation[];
}

export interface DeliveryItem {
  record: RecordVersion;
  sourceLinkStatement: LinkStatement;
  deliveryBinding: DeliveryBinding;
  labels: ClinicianLabelAssertion[];
  restrictions: PatientRestriction[];
}

export interface DeliverRecordsRequest {
  grantId: GrantId;
  items: DeliveryItem[];
}

export interface DeliveryRejection {
  versionId: VersionId;
  reasons: GrantDenialReason[];
}

export interface DeliverRecordsResponse {
  acceptedVersionIds: VersionId[];
  rejected: DeliveryRejection[];
  syncedAt: IsoTimestamp;
}

export interface PushUpdatesRequest {
  patientRef: SubjectId;
  supersessions?: SupersessionAssertion[];
  enteredInError?: EnteredInErrorAssertion[];
  retractedWrongPatient?: RetractedWrongPatientAssertion[];
  labels?: ClinicianLabelAssertion[];
  restrictions?: PatientRestriction[];
}

export interface PushUpdatesResponse {
  applied: number;
  sealedVersionIds: VersionId[];
  deletedVersionIds: VersionId[];
  purgedRecordIds: RecordId[];
}

export interface ReceivedRecordSummary {
  recordId: RecordId;
  versionId: VersionId;
  previousVersionId: VersionId | null;
  category: CategoryId;
  originatingOrganizationId: OrganizationId;
  originatingOrganizationName: string;
  authorName: string;
  authorRole: string;
  signedOffAt: IsoTimestamp;
  deliveredAt: IsoTimestamp;
  derivedStatus: DerivedVersionStatus;
  coveringGrantIds: GrantId[];
  accessed: boolean;
  /**
   * Only populated once explicitly read by a clinician or via read endpoint.
   */
  content?: RecordContent;
  effectiveLabels?: SensitivityLabel[];
}

export interface WithdrawnMarkerView {
  recordId: RecordId;
  versionId: VersionId;
  originatingOrganizationId: OrganizationId;
  withdrawnAt: IsoTimestamp;
  reason: 'entered-in-error';
}

export interface ReceivedRecordsResponse {
  activeGrants: Grant[];
  /**
   * ADR-0003 §6: Explicitly distinguishes 'grant active' vs 'records delivered'.
   */
  deliveryState: 'no-active-grant' | 'grant-active-awaiting-delivery' | 'records-delivered';
  lastSyncedAt: IsoTimestamp | null;
  /**
   * ADR-0003 §5: Always reminds the clinician that shared data may be incomplete
   * without revealing whether anything was held back.
   */
  completenessDisclaimer: string;
  records: ReceivedRecordSummary[];
  withdrawnMarkers: WithdrawnMarkerView[];
}

export interface ReadReceivedRecordResponse {
  record: RecordVersion;
  derivedStatus: DerivedVersionStatus;
  effectiveLabels: SensitivityLabel[];
  coveringGrantId: GrantId;
  accessedAt: IsoTimestamp;
}

export interface ConsentAcknowledgement {
  id: string;
  kind: 'grant-applied' | 'revocation-applied' | 'request-declined';
  targetId: GrantId | RequestId;
  organizationId: OrganizationId;
  patientRef: SubjectId;
  appliedAt: IsoTimestamp;
}

export type FeedItem =
  | { cursor: number; timestamp: IsoTimestamp; kind: 'record-version'; version: RecordVersion }
  | {
      cursor: number;
      timestamp: IsoTimestamp;
      kind: 'clinician-label';
      assertion: ClinicianLabelAssertion;
    }
  | {
      cursor: number;
      timestamp: IsoTimestamp;
      kind: 'supersession';
      assertion: SupersessionAssertion;
    }
  | {
      cursor: number;
      timestamp: IsoTimestamp;
      kind: 'entered-in-error';
      assertion: EnteredInErrorAssertion;
    }
  | {
      cursor: number;
      timestamp: IsoTimestamp;
      kind: 'retracted-wrong-patient';
      assertion: RetractedWrongPatientAssertion;
    }
  | { cursor: number; timestamp: IsoTimestamp; kind: 'access-request'; request: AccessRequest }
  | { cursor: number; timestamp: IsoTimestamp; kind: 'consent-ack'; ack: ConsentAcknowledgement }
  | { cursor: number; timestamp: IsoTimestamp; kind: 'audit-event'; event: AuditEvent };

export interface ChangeFeedResponse {
  organizationId: OrganizationId;
  patientRef: SubjectId;
  items: FeedItem[];
  nextCursor: number;
  checkpoint: AuditCheckpoint;
}

export interface DisclosureRecord {
  grantId: GrantId;
  versionId: VersionId;
  recordId: RecordId;
  disclosedAt: IsoTimestamp;
}

export interface RetentionRecordEntry {
  recordId: RecordId;
  versionId: VersionId;
  category: CategoryId;
  state: 'active' | 'sealed';
  accessed: boolean;
  derivedStatus: DerivedVersionStatus;
  sealedAt?: IsoTimestamp;
}

export interface RetentionStateResponse {
  organizationId: OrganizationId;
  patientRef: SubjectId;
  held: RetentionRecordEntry[];
  deletedVersionIds: VersionId[];
  purgedRecordIds: RecordId[];
  disclosures: DisclosureRecord[];
}

export interface AuditLogResponse {
  events: AuditEvent[];
  chainValid: boolean;
  brokenAtSeq?: number;
}

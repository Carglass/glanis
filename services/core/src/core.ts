import crypto from 'node:crypto';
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
  ConsentAcknowledgement,
  CreateAccessRequestBody,
  CreateDraftRequest,
  DeclineAccessRequestBody,
  DeliverRecordsRequest,
  DeliverRecordsResponse,
  DeliveryItem,
  DeliveryRejection,
  DisclosureRecord,
  FeedItem,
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
  ReceivedRecordSummary,
  ReceivedRecordsResponse,
  RegisterPatientRequest,
  RetentionRecordEntry,
  RetentionStateResponse,
  SignOffDraftRequest,
  SignOffDraftResponse,
  UpdateDraftRequest,
  WithdrawnMarkerView,
} from '@glanis/api-contract';
import {
  GENESIS_AUDIT_HASH,
  canRead,
  collectEffectiveSensitivity,
  createAuditEvent,
  deriveVersionStatus,
  evaluateGrantCovers,
  keyPairFromSeed,
  normalizeClinicianLabels,
  signAuditCheckpoint,
  signClinicianLabelAssertion,
  signEnteredInErrorAssertion,
  signLinkStatement,
  signRecordVersion,
  signRetractedWrongPatientAssertion,
  signSupersessionAssertion,
  verifyAuditChain,
  verifyClinicianLabelAssertion,
  verifyDeliveryBinding,
  verifyDiscoveryManifest,
  verifyEnteredInErrorAssertion,
  verifyGrant,
  verifyLinkStatement,
  verifyPatientRestriction,
  verifyRequestDecline,
  verifyRetractedWrongPatientAssertion,
  verifyRevocation,
  verifySupersessionAssertion,
  type AccessRequest,
  type AuditActor,
  type AuditEvent,
  type AuditEventType,
  type Clinician,
  type ClinicianId,
  type ClinicianLabelAssertion,
  type DeliveryBinding,
  type DiscoveryManifest,
  type DraftRecord,
  type EnteredInErrorAssertion,
  type EvaluatorStatusState,
  type Grant,
  type GrantEvaluationContext,
  type IsoTimestamp,
  type KeyPair,
  type LinkStatement,
  type NodeId,
  type Organization,
  type OrganizationId,
  type OrganizationPublicKey,
  type PatientRestriction,
  type RecordId,
  type RecordVersion,
  type RetractedWrongPatientAssertion,
  type Revocation,
  type SubjectId,
  type SupersessionAssertion,
  type VersionId,
} from '@glanis/domain';

export class CoreError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'CoreError';
  }
}

interface StoredOrganization {
  org: Organization;
  keyPair: KeyPair;
  patients: Map<SubjectId, PatientRegistration>;
  linkStatements: Map<SubjectId, LinkStatement>;
  // Authored data
  drafts: Map<string, DraftRecord>;
  authoredVersions: Map<VersionId, RecordVersion>;
  authoredLabels: ClinicianLabelAssertion[];
  authoredSupersessions: SupersessionAssertion[];
  authoredEnteredInError: EnteredInErrorAssertion[];
  authoredRetracted: RetractedWrongPatientAssertion[];
  // Discovery, requests, grants
  manifests: Map<SubjectId, DiscoveryManifest>;
  accessRequests: Map<string, AccessRequest>;
  grants: Map<string, Grant>;
  revocations: Revocation[];
  // Received data (separate from authored per ADR-0003 §6)
  receivedByPatient: Map<SubjectId, PatientReceivedStore>;
  // Per-patient append-only change feed (ADR-0002 §3)
  feeds: Map<SubjectId, FeedItem[]>;
}

interface HeldReceivedVersion {
  record: RecordVersion;
  sourceLinkStatement: LinkStatement;
  deliveryBinding: DeliveryBinding;
  labels: ClinicianLabelAssertion[];
  restrictions: PatientRestriction[];
  deliveredAt: IsoTimestamp;
  state: 'active' | 'sealed';
  sealedAt?: IsoTimestamp;
  accessed: boolean;
  accessedByClinicianIds: Set<ClinicianId>;
}

interface PatientReceivedStore {
  held: Map<VersionId, HeldReceivedVersion>;
  supersessions: SupersessionAssertion[];
  enteredInError: EnteredInErrorAssertion[];
  withdrawnMarkers: Map<VersionId, WithdrawnMarkerView & { accessedByClinicianIds: Set<ClinicianId> }>;
  retractedRecordIds: Set<RecordId>;
  deletedVersionIds: Set<VersionId>;
  disclosures: DisclosureRecord[];
  lastSyncedAt: IsoTimestamp | null;
}

export interface CoreNodeOptions {
  nodeId?: NodeId;
  now?: () => IsoTimestamp;
  seedDefaultDemoData?: boolean;
}

const COMPLETENESS_DISCLAIMER =
  'Shared records reflect only what the patient consented to share and may be incomplete.';

type FeedPayload = FeedItem extends infer U
  ? U extends FeedItem
    ? Omit<U, 'cursor' | 'timestamp'>
    : never
  : never;

function createEmptyReceivedStore(): PatientReceivedStore {
  return {
    held: new Map(),
    supersessions: [],
    enteredInError: [],
    withdrawnMarkers: new Map(),
    retractedRecordIds: new Set(),
    deletedVersionIds: new Set(),
    disclosures: [],
    lastSyncedAt: null,
  };
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
}

/**
 * Medical Data Core hosting multiple isolated organizations on a single node
 * (ADR-0002, ADR-0003, ADR-0004).
 */
export class GlanisCoreNode {
  public readonly nodeId: NodeId;
  private readonly nowFn: () => IsoTimestamp;
  private readonly orgs = new Map<OrganizationId, StoredOrganization>();
  private readonly auditLog: AuditEvent[] = [];

  constructor(options?: CoreNodeOptions) {
    this.nodeId = options?.nodeId ?? 'glanis-node-1';
    this.nowFn = options?.now ?? (() => new Date().toISOString());

    if (options?.seedDefaultDemoData !== false) {
      this.seedDefaultOrganizations();
    }
  }

  private now(): IsoTimestamp {
    return this.nowFn();
  }

  private seedDefaultOrganizations(): void {
    const orgAKey = keyPairFromSeed('glanis-proto-org-a-signing-key', 'key-org-a-1');
    const orgBKey = keyPairFromSeed('glanis-proto-org-b-signing-key', 'key-org-b-1');

    const orgA: Organization = {
      id: 'org-a',
      nodeId: this.nodeId,
      name: 'Harbor Clinic (Org A)',
      signingKeyId: orgAKey.keyId,
      publicKeyHex: orgAKey.publicKeyHex,
      careTeam: [
        {
          id: 'clin-a-alice',
          organizationId: 'org-a',
          name: 'Dr. Alice Chen',
          role: 'Primary Care Physician',
        },
        {
          id: 'clin-a-david',
          organizationId: 'org-a',
          name: 'Nurse David Kim',
          role: 'Registered Nurse',
        },
      ],
    };

    const orgB: Organization = {
      id: 'org-b',
      nodeId: this.nodeId,
      name: 'City Hospital (Org B)',
      signingKeyId: orgBKey.keyId,
      publicKeyHex: orgBKey.publicKeyHex,
      careTeam: [
        {
          id: 'clin-b-bob',
          organizationId: 'org-b',
          name: 'Dr. Bob Patel',
          role: 'Internal Medicine Specialist',
        },
        {
          id: 'clin-b-clara',
          organizationId: 'org-b',
          name: 'Nurse Clara Rossi',
          role: 'Clinical Nurse',
        },
      ],
    };

    this.addOrganization(orgA, orgAKey);
    this.addOrganization(orgB, orgBKey);

    // Seed pseudonymous per-org registrations for the demo patient ("Maya Lin").
    // Note: different pseudonymous subject IDs per org — no global patient ID (ADR-0002 §6).
    this.registerPatient('org-a', {
      displayName: 'Maya Lin',
      subject: 'subj_orgA_maya',
    });
    this.registerPatient('org-b', {
      displayName: 'Maya Lin',
      subject: 'subj_orgB_maya',
    });
  }

  public addOrganization(org: Organization, keyPair: KeyPair): void {
    this.orgs.set(org.id, {
      org,
      keyPair,
      patients: new Map(),
      linkStatements: new Map(),
      drafts: new Map(),
      authoredVersions: new Map(),
      authoredLabels: [],
      authoredSupersessions: [],
      authoredEnteredInError: [],
      authoredRetracted: [],
      manifests: new Map(),
      accessRequests: new Map(),
      grants: new Map(),
      revocations: [],
      receivedByPatient: new Map(),
      feeds: new Map(),
    });
  }

  private getOrgOrThrow(orgId: OrganizationId): StoredOrganization {
    const stored = this.orgs.get(orgId);
    if (!stored) {
      throw new CoreError(404, `Unknown organization: ${orgId}`);
    }
    return stored;
  }

  private getClinicianOrThrow(stored: StoredOrganization, clinicianId: ClinicianId): Clinician {
    const member = stored.org.careTeam.find((c) => c.id === clinicianId);
    if (!member) {
      this.appendAudit(stored, undefined, { kind: 'clinician', id: clinicianId }, 'access-denied', {
        reason: 'not-in-care-team',
      });
      throw new CoreError(
        403,
        `Clinician ${clinicianId} is not a member of ${stored.org.id}'s care team`,
      );
    }
    return member;
  }

  private getPatientOrThrow(stored: StoredOrganization, subject: SubjectId): PatientRegistration {
    const pat = stored.patients.get(subject);
    if (!pat) {
      throw new CoreError(404, `Unknown patient subject ${subject} at ${stored.org.id}`);
    }
    return pat;
  }

  private getLinkOrThrow(stored: StoredOrganization, subject: SubjectId): LinkStatement {
    const link = stored.linkStatements.get(subject);
    if (!link) {
      throw new CoreError(403, `Patient ${subject} is not linked to ${stored.org.id}`);
    }
    return link;
  }

  private getReceivedStore(stored: StoredOrganization, subject: SubjectId): PatientReceivedStore {
    let recStore = stored.receivedByPatient.get(subject);
    if (!recStore) {
      recStore = createEmptyReceivedStore();
      stored.receivedByPatient.set(subject, recStore);
    }
    return recStore;
  }

  private getOrganizationPublicKeys(): Record<OrganizationId, OrganizationPublicKey> {
    const map: Record<OrganizationId, OrganizationPublicKey> = {};
    for (const [id, stored] of this.orgs.entries()) {
      map[id] = {
        signingKeyId: stored.org.signingKeyId,
        publicKeyHex: stored.org.publicKeyHex,
      };
    }
    return map;
  }

  private appendFeed(
    stored: StoredOrganization,
    subject: SubjectId,
    payload: FeedPayload,
    timestamp?: IsoTimestamp,
  ): FeedItem {
    let list = stored.feeds.get(subject);
    if (!list) {
      list = [];
      stored.feeds.set(subject, list);
    }
    const item = {
      ...payload,
      cursor: list.length + 1,
      timestamp: timestamp ?? this.now(),
    } as FeedItem;
    list.push(item);
    return item;
  }

  private appendAudit(
    stored: StoredOrganization,
    patientRef: SubjectId | undefined,
    actor: AuditActor,
    type: AuditEventType,
    details: Record<string, unknown>,
    pushToPatientFeed = false,
  ): AuditEvent {
    const seq = this.auditLog.length + 1;
    const previousHash =
      this.auditLog.length > 0 ? this.auditLog[this.auditLog.length - 1]!.hash : GENESIS_AUDIT_HASH;
    const timestamp = this.now();
    const event = createAuditEvent({
      seq,
      id: newId('aud'),
      timestamp,
      nodeId: this.nodeId,
      organizationId: stored.org.id,
      patientRef,
      actor,
      type,
      details,
      previousHash,
    });
    this.auditLog.push(event);

    // ADR-0002 §5 & ADR-0003 §8: Patient-relevant audit events appear in the patient's feed.
    // Sync pulls stay on the node for security forensics.
    if (pushToPatientFeed && patientRef && type !== 'sync-pulled') {
      this.appendFeed(stored, patientRef, { kind: 'audit-event', event }, timestamp);
    }
    return event;
  }

  // --- Node & Patient Registration ---

  public getNodeInfo(): NodeInfoResponse {
    const organizations: Organization[] = [];
    const patients: PatientRegistration[] = [];
    for (const stored of this.orgs.values()) {
      organizations.push(stored.org);
      for (const pat of stored.patients.values()) {
        patients.push(pat);
      }
    }
    return {
      nodeId: this.nodeId,
      organizations,
      patients,
    };
  }

  public registerPatient(
    orgId: OrganizationId,
    req: RegisterPatientRequest,
  ): PatientRegistration {
    const stored = this.getOrgOrThrow(orgId);
    const subject = req.subject ?? `subj_${orgId}_${crypto.randomUUID().slice(0, 8)}`;
    if (stored.patients.has(subject)) {
      throw new CoreError(409, `Patient subject ${subject} already exists at ${orgId}`);
    }
    const reg: PatientRegistration = {
      organizationId: orgId,
      subject,
      displayName: req.displayName,
      linked: false,
    };
    stored.patients.set(subject, reg);
    return reg;
  }

  // --- Linking (ADR-0002 §6, ADR-0003 §2) ---

  public linkPatient(orgId: OrganizationId, req: LinkPatientRequest): LinkPatientResponse {
    const stored = this.getOrgOrThrow(orgId);
    const pat = this.getPatientOrThrow(stored, req.subject);
    if (!req.patientPublicKeyHex || req.patientPublicKeyHex.length < 32) {
      throw new CoreError(400, 'Invalid patientPublicKeyHex');
    }
    const issuedAt = this.now();
    const linkStatement = signLinkStatement(
      {
        organizationId: orgId,
        subject: req.subject,
        patientPublicKeyHex: req.patientPublicKeyHex,
        issuedAt,
        signingKeyId: stored.org.signingKeyId,
      },
      stored.keyPair.privateKeyHex,
    );
    stored.linkStatements.set(req.subject, linkStatement);
    pat.linked = true;
    pat.linkedAt = issuedAt;

    this.appendAudit(
      stored,
      req.subject,
      { kind: 'patient', id: req.subject },
      'patient-linked',
      { patientPublicKeyPrefix: req.patientPublicKeyHex.slice(0, 12) },
      true,
    );

    return { linkStatement };
  }

  // --- Clinician Record Authoring (ADR-0002 §2, Use Case 1) ---

  public getAuthoredRecords(orgId: OrganizationId, subject: SubjectId): AuthoredRecordsResponse {
    const stored = this.getOrgOrThrow(orgId);
    this.getPatientOrThrow(stored, subject);

    const drafts = Array.from(stored.drafts.values()).filter((d) => d.subject === subject);
    const versions = Array.from(stored.authoredVersions.values()).filter(
      (v) => v.subject === subject,
    );
    return {
      drafts,
      versions,
      labels: stored.authoredLabels.filter((l) => l.subject === subject),
      supersessions: stored.authoredSupersessions.filter((s) => s.subject === subject),
      enteredInError: stored.authoredEnteredInError.filter((e) => e.subject === subject),
      retracted: stored.authoredRetracted.filter((r) => r.subject === subject),
    };
  }

  public createDraft(
    orgId: OrganizationId,
    subject: SubjectId,
    req: CreateDraftRequest,
  ): DraftRecord {
    const stored = this.getOrgOrThrow(orgId);
    const clinician = this.getClinicianOrThrow(stored, req.clinicianId);
    this.getPatientOrThrow(stored, subject);

    if (req.previousVersionId) {
      const prev = stored.authoredVersions.get(req.previousVersionId);
      if (!prev || prev.subject !== subject) {
        throw new CoreError(404, `Previous version ${req.previousVersionId} not found`);
      }
      if (req.recordId && req.recordId !== prev.recordId) {
        throw new CoreError(400, 'recordId must match previousVersionId.recordId');
      }
    }

    const now = this.now();
    const prevVersion = req.previousVersionId
      ? stored.authoredVersions.get(req.previousVersionId)
      : undefined;
    const draft: DraftRecord = {
      draftId: newId('draft'),
      recordId: prevVersion ? prevVersion.recordId : (req.recordId ?? newId('rec')),
      previousVersionId: req.previousVersionId ?? null,
      originatingNodeId: this.nodeId,
      originatingOrganizationId: orgId,
      subject,
      author: {
        clinicianId: clinician.id,
        name: clinician.name,
        role: clinician.role,
      },
      category: req.category,
      sensitivityLabels: normalizeClinicianLabels(req.category, req.sensitivityLabels),
      content: req.content,
      authoredAt: now,
      updatedAt: now,
    };
    stored.drafts.set(draft.draftId, draft);
    return draft;
  }

  public updateDraft(
    orgId: OrganizationId,
    draftId: string,
    req: UpdateDraftRequest,
  ): DraftRecord {
    const stored = this.getOrgOrThrow(orgId);
    this.getClinicianOrThrow(stored, req.clinicianId);
    const draft = stored.drafts.get(draftId);
    if (!draft) {
      throw new CoreError(404, `Draft ${draftId} not found`);
    }
    const category = req.category ?? draft.category;
    const labels = normalizeClinicianLabels(
      category,
      req.sensitivityLabels ?? draft.sensitivityLabels,
    );
    const updated: DraftRecord = {
      ...draft,
      category,
      sensitivityLabels: labels,
      content: req.content ?? draft.content,
      updatedAt: this.now(),
    };
    stored.drafts.set(draftId, updated);
    return updated;
  }

  public signOffDraft(
    orgId: OrganizationId,
    draftId: string,
    req: SignOffDraftRequest,
  ): SignOffDraftResponse {
    const stored = this.getOrgOrThrow(orgId);
    const clinician = this.getClinicianOrThrow(stored, req.clinicianId);
    const draft = stored.drafts.get(draftId);
    if (!draft) {
      throw new CoreError(404, `Draft ${draftId} not found`);
    }

    const signedOffAt = this.now();
    const version = signRecordVersion(
      {
        recordId: draft.recordId,
        versionId: newId('ver'),
        previousVersionId: draft.previousVersionId,
        originatingNodeId: draft.originatingNodeId,
        originatingOrganizationId: draft.originatingOrganizationId,
        subject: draft.subject,
        author: {
          clinicianId: clinician.id,
          name: clinician.name,
          role: clinician.role,
        },
        authoredAt: draft.authoredAt,
        signedOffAt,
        category: draft.category,
        sensitivityLabels: draft.sensitivityLabels,
        content: draft.content,
        signingKeyId: stored.org.signingKeyId,
      },
      stored.keyPair.privateKeyHex,
    );

    stored.drafts.delete(draftId);
    stored.authoredVersions.set(version.versionId, version);

    this.appendFeed(stored, version.subject, { kind: 'record-version', version }, signedOffAt);

    let supersessionAssertion: SupersessionAssertion | undefined;
    if (version.previousVersionId) {
      supersessionAssertion = signSupersessionAssertion(
        {
          id: newId('sup'),
          type: 'supersession',
          organizationId: orgId,
          subject: version.subject,
          supersededVersionId: version.previousVersionId,
          issuedAt: signedOffAt,
          signingKeyId: stored.org.signingKeyId,
        },
        stored.keyPair.privateKeyHex,
      );
      stored.authoredSupersessions.push(supersessionAssertion);
      this.appendFeed(
        stored,
        version.subject,
        { kind: 'supersession', assertion: supersessionAssertion },
        signedOffAt,
      );
    }

    this.appendAudit(
      stored,
      version.subject,
      { kind: 'clinician', id: clinician.id, name: clinician.name },
      'record-signed-off',
      {
        recordId: version.recordId,
        versionId: version.versionId,
        category: version.category,
        previousVersionId: version.previousVersionId,
      },
      false,
    );

    return { version, supersessionAssertion };
  }

  public addClinicianLabel(
    orgId: OrganizationId,
    versionId: VersionId,
    req: AddClinicianLabelRequest,
  ): ClinicianLabelAssertion {
    const stored = this.getOrgOrThrow(orgId);
    this.getClinicianOrThrow(stored, req.clinicianId);
    const version = stored.authoredVersions.get(versionId);
    if (!version) {
      throw new CoreError(404, `Authored version ${versionId} not found at ${orgId}`);
    }
    const issuedAt = this.now();
    const assertion = signClinicianLabelAssertion(
      {
        id: newId('lbl'),
        type: 'clinician-label',
        organizationId: orgId,
        subject: version.subject,
        recordId: version.recordId,
        versionId: version.versionId,
        addedLabels: Array.from(new Set(req.addedLabels)).sort(),
        issuedAt,
        signingKeyId: stored.org.signingKeyId,
      },
      stored.keyPair.privateKeyHex,
    );
    stored.authoredLabels.push(assertion);
    this.appendFeed(stored, version.subject, { kind: 'clinician-label', assertion }, issuedAt);
    return assertion;
  }

  public markEnteredInError(
    orgId: OrganizationId,
    versionId: VersionId,
    req: ClinicianActionRequest,
  ): EnteredInErrorAssertion {
    const stored = this.getOrgOrThrow(orgId);
    this.getClinicianOrThrow(stored, req.clinicianId);
    const version = stored.authoredVersions.get(versionId);
    if (!version) {
      throw new CoreError(404, `Authored version ${versionId} not found at ${orgId}`);
    }
    const issuedAt = this.now();
    const assertion = signEnteredInErrorAssertion(
      {
        id: newId('eie'),
        type: 'entered-in-error',
        organizationId: orgId,
        subject: version.subject,
        versionId: version.versionId,
        issuedAt,
        signingKeyId: stored.org.signingKeyId,
      },
      stored.keyPair.privateKeyHex,
    );
    stored.authoredEnteredInError.push(assertion);
    this.appendFeed(stored, version.subject, { kind: 'entered-in-error', assertion }, issuedAt);
    return assertion;
  }

  public retractWrongPatient(
    orgId: OrganizationId,
    recordId: RecordId,
    req: ClinicianActionRequest,
  ): RetractedWrongPatientAssertion {
    const stored = this.getOrgOrThrow(orgId);
    this.getClinicianOrThrow(stored, req.clinicianId);
    const version = Array.from(stored.authoredVersions.values()).find(
      (v) => v.recordId === recordId,
    );
    if (!version) {
      throw new CoreError(404, `Authored record ${recordId} not found at ${orgId}`);
    }
    const issuedAt = this.now();
    const assertion = signRetractedWrongPatientAssertion(
      {
        id: newId('ret'),
        type: 'retracted-wrong-patient',
        organizationId: orgId,
        subject: version.subject,
        recordId,
        issuedAt,
        signingKeyId: stored.org.signingKeyId,
      },
      stored.keyPair.privateKeyHex,
    );
    stored.authoredRetracted.push(assertion);
    this.appendFeed(
      stored,
      version.subject,
      { kind: 'retracted-wrong-patient', assertion },
      issuedAt,
    );
    return assertion;
  }

  // --- Discovery Manifest (ADR-0003 §3) ---

  public publishManifest(
    orgId: OrganizationId,
    subject: SubjectId,
    req: PublishManifestRequest,
  ): ManifestResponse {
    const stored = this.getOrgOrThrow(orgId);
    const link = this.getLinkOrThrow(stored, subject);
    const { manifest } = req;

    if (manifest.organizationId !== orgId || manifest.patientRef !== subject) {
      throw new CoreError(400, 'Manifest organizationId/patientRef mismatch');
    }
    if (!verifyDiscoveryManifest(manifest, link.patientPublicKeyHex)) {
      throw new CoreError(400, 'Invalid discovery manifest signature');
    }

    stored.manifests.set(subject, manifest);
    this.appendAudit(
      stored,
      subject,
      { kind: 'patient', id: subject },
      'manifest-updated',
      { categoryCount: manifest.categories.length },
      false,
    );
    return { linked: true, manifest };
  }

  public getManifest(
    orgId: OrganizationId,
    subject: SubjectId,
    clinicianId?: ClinicianId,
  ): ManifestResponse {
    const stored = this.getOrgOrThrow(orgId);
    if (clinicianId) {
      this.getClinicianOrThrow(stored, clinicianId);
    }
    const linked = stored.linkStatements.has(subject);
    if (!linked) {
      return { linked: false, manifest: null };
    }
    return {
      linked: true,
      manifest: stored.manifests.get(subject) ?? null,
    };
  }

  // --- Access Requests (ADR-0003 §4) ---

  public createAccessRequest(
    orgId: OrganizationId,
    subject: SubjectId,
    req: CreateAccessRequestBody,
  ): AccessRequest {
    const stored = this.getOrgOrThrow(orgId);
    const clinician = this.getClinicianOrThrow(stored, req.clinicianId);
    this.getLinkOrThrow(stored, subject);

    if (req.requestedDurationDays <= 0) {
      throw new CoreError(400, 'requestedDurationDays must be positive');
    }

    const createdAt = this.now();
    const accessRequest: AccessRequest = {
      id: newId('req'),
      organizationId: orgId,
      patientRef: subject,
      clinicianId: clinician.id,
      clinicianName: clinician.name,
      clinicianRole: clinician.role,
      kind: req.kind,
      categories: Array.from(new Set(req.categories)),
      requestedSensitive: Array.from(new Set(req.requestedSensitive ?? [])),
      purpose: req.purpose,
      requestedDurationDays: req.requestedDurationDays,
      createdAt,
      status: 'pending',
    };
    stored.accessRequests.set(accessRequest.id, accessRequest);

    this.appendFeed(stored, subject, { kind: 'access-request', request: accessRequest }, createdAt);
    this.appendAudit(
      stored,
      subject,
      { kind: 'clinician', id: clinician.id, name: clinician.name },
      'access-requested',
      {
        requestId: accessRequest.id,
        kind: accessRequest.kind,
        categories: accessRequest.categories,
        requestedSensitive: accessRequest.requestedSensitive,
        purpose: accessRequest.purpose,
        requestedDurationDays: accessRequest.requestedDurationDays,
      },
      true,
    );

    return accessRequest;
  }

  public getAccessRequests(orgId: OrganizationId, subject: SubjectId): AccessRequestsResponse {
    const stored = this.getOrgOrThrow(orgId);
    const requests = Array.from(stored.accessRequests.values()).filter(
      (r) => r.patientRef === subject,
    );
    return { requests };
  }

  public declineAccessRequest(
    orgId: OrganizationId,
    subject: SubjectId,
    requestId: string,
    req: DeclineAccessRequestBody,
  ): { request: AccessRequest } {
    const stored = this.getOrgOrThrow(orgId);
    const link = this.getLinkOrThrow(stored, subject);
    const accessReq = stored.accessRequests.get(requestId);
    if (!accessReq || accessReq.patientRef !== subject) {
      throw new CoreError(404, `Access request ${requestId} not found`);
    }

    const { decline } = req;
    if (
      decline.requestId !== requestId ||
      decline.organizationId !== orgId ||
      decline.patientRef !== subject ||
      !verifyRequestDecline(decline, link.patientPublicKeyHex)
    ) {
      throw new CoreError(400, 'Invalid request decline signature');
    }

    const appliedAt = this.now();
    accessReq.status = 'declined';
    accessReq.decidedAt = appliedAt;

    const ack: ConsentAcknowledgement = {
      id: newId('ack'),
      kind: 'request-declined',
      targetId: requestId,
      organizationId: orgId,
      patientRef: subject,
      appliedAt,
    };
    this.appendFeed(stored, subject, { kind: 'consent-ack', ack }, appliedAt);
    this.appendAudit(
      stored,
      subject,
      { kind: 'patient', id: subject },
      'access-request-declined',
      { requestId },
      true,
    );

    return { request: accessReq };
  }

  // --- Helper: Retention Reconciliation (ADR-0003 §7) ---

  private getPatientGrants(stored: StoredOrganization, subject: SubjectId): Grant[] {
    return Array.from(stored.grants.values()).filter((g) => g.patientRef === subject);
  }

  private getPatientRevocations(stored: StoredOrganization, subject: SubjectId): Revocation[] {
    return stored.revocations.filter((r) => r.patientRef === subject);
  }

  private buildStatusState(recStore: PatientReceivedStore): EvaluatorStatusState {
    return {
      supersessionAssertions: recStore.supersessions,
      enteredInErrorAssertions: recStore.enteredInError,
      retractedRecordIds: recStore.retractedRecordIds,
      knownVersions: Array.from(recStore.held.values()).map((h) => h.record),
    };
  }

  private buildHeldContext(
    stored: StoredOrganization,
    granteeLink: LinkStatement,
    held: HeldReceivedVersion,
    recStore: PatientReceivedStore,
  ): GrantEvaluationContext {
    return {
      organizationPublicKeys: this.getOrganizationPublicKeys(),
      granteeLinkStatement: granteeLink,
      sourceLinkStatement: held.sourceLinkStatement,
      deliveryBinding: held.deliveryBinding,
      statusState: this.buildStatusState(recStore),
      mode: 'held',
    };
  }

  /**
   * Re-evaluate every held received version for (org, subject) against all grants,
   * revocations, replacements, expiry, labels, and restrictions (ADR-0003 §7).
   * - If covered by >=1 active grant and currently sealed -> unseal.
   * - If covered by 0 active grants:
   *   - If accessed -> seal (hide from clinical views).
   *   - If never accessed -> delete.
   */
  private reconcileRetention(
    stored: StoredOrganization,
    subject: SubjectId,
    trigger: string,
    carriedOverUnderGrant?: Grant,
  ): {
    carriedOverVersionIds: VersionId[];
    sealedVersionIds: VersionId[];
    deletedVersionIds: VersionId[];
    unsealedVersionIds: VersionId[];
  } {
    const granteeLink = stored.linkStatements.get(subject);
    if (!granteeLink) {
      return {
        carriedOverVersionIds: [],
        sealedVersionIds: [],
        deletedVersionIds: [],
        unsealedVersionIds: [],
      };
    }

    const recStore = this.getReceivedStore(stored, subject);
    const grants = this.getPatientGrants(stored, subject);
    const revocations = this.getPatientRevocations(stored, subject);
    const now = this.now();

    const carriedOverVersionIds: VersionId[] = [];
    const sealedVersionIds: VersionId[] = [];
    const deletedVersionIds: VersionId[] = [];
    const unsealedVersionIds: VersionId[] = [];

    for (const [versionId, held] of Array.from(recStore.held.entries())) {
      const ctx = this.buildHeldContext(stored, granteeLink, held, recStore);
      const coveringGrants = grants.filter(
        (g) =>
          evaluateGrantCovers(
            g,
            revocations,
            grants,
            held.record,
            held.labels,
            held.restrictions,
            now,
            ctx,
          ).allowed,
      );

      if (coveringGrants.length > 0) {
        if (held.state === 'sealed') {
          held.state = 'active';
          held.sealedAt = undefined;
          unsealedVersionIds.push(versionId);
          this.appendAudit(
            stored,
            subject,
            { kind: 'system', id: this.nodeId },
            'record-unsealed',
            {
              versionId,
              recordId: held.record.recordId,
              coveringGrantIds: coveringGrants.map((g) => g.id),
              trigger,
            },
            true,
          );
        }
        if (
          carriedOverUnderGrant &&
          coveringGrants.some((g) => g.id === carriedOverUnderGrant.id)
        ) {
          carriedOverVersionIds.push(versionId);
          recStore.disclosures.push({
            grantId: carriedOverUnderGrant.id,
            versionId,
            recordId: held.record.recordId,
            disclosedAt: now,
          });
        }
      } else {
        // No active grant covers this version -> seal if accessed, delete if never accessed
        if (held.accessed) {
          if (held.state !== 'sealed') {
            held.state = 'sealed';
            held.sealedAt = now;
            sealedVersionIds.push(versionId);
            this.appendAudit(
              stored,
              subject,
              { kind: 'system', id: this.nodeId },
              'record-sealed',
              {
                versionId,
                recordId: held.record.recordId,
                category: held.record.category,
                trigger,
              },
              true,
            );
          }
        } else {
          recStore.held.delete(versionId);
          recStore.deletedVersionIds.add(versionId);
          deletedVersionIds.push(versionId);
          this.appendAudit(
            stored,
            subject,
            { kind: 'system', id: this.nodeId },
            'record-deleted',
            {
              versionId,
              recordId: held.record.recordId,
              category: held.record.category,
              reason: 'never-accessed-no-active-grant',
              trigger,
            },
            true,
          );
        }
      }
    }

    return {
      carriedOverVersionIds,
      sealedVersionIds,
      deletedVersionIds,
      unsealedVersionIds,
    };
  }

  // --- Grants & Revocations (ADR-0003 §5, §7) ---

  public applyGrant(orgId: OrganizationId, req: ApplyGrantRequest): ApplyGrantResponse {
    const stored = this.getOrgOrThrow(orgId);
    const { grant } = req;

    if (grant.grantee.organizationId !== orgId) {
      throw new CoreError(400, `Grant grantee organization ${grant.grantee.organizationId} != ${orgId}`);
    }
    const link = this.getLinkOrThrow(stored, grant.patientRef);
    if (!verifyGrant(grant, link.patientPublicKeyHex)) {
      throw new CoreError(400, 'Invalid grant signature');
    }
    const issuedMs = Date.parse(grant.issuedAt);
    const expiresMs = Date.parse(grant.expiresAt);
    if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
      throw new CoreError(400, 'Grant must have a valid expiresAt strictly after issuedAt');
    }

    if (grant.replaces) {
      const prev = stored.grants.get(grant.replaces);
      if (!prev || prev.patientRef !== grant.patientRef || prev.grantee.organizationId !== orgId) {
        throw new CoreError(400, `Replacement target grant ${grant.replaces} is invalid`);
      }
    }

    const appliedAt = this.now();
    stored.grants.set(grant.id, grant);

    if (grant.sourceRequestId) {
      const sourceReq = stored.accessRequests.get(grant.sourceRequestId);
      if (sourceReq && sourceReq.patientRef === grant.patientRef) {
        const allCategoriesGranted =
          sourceReq.kind === 'open' ||
          sourceReq.categories.every((c) => grant.categories.includes(c));
        const allSensitiveGranted = sourceReq.requestedSensitive.every((s) =>
          grant.includeSensitive.includes(s),
        );
        const grantedDays = (expiresMs - issuedMs) / (1000 * 60 * 60 * 24);
        const fullDuration = grantedDays >= sourceReq.requestedDurationDays - 0.01;
        sourceReq.status =
          allCategoriesGranted && allSensitiveGranted && fullDuration
            ? 'approved'
            : 'partially-approved';
        sourceReq.decisionGrantId = grant.id;
        sourceReq.decidedAt = appliedAt;
      }
    }

    const retention = this.reconcileRetention(
      stored,
      grant.patientRef,
      grant.replaces ? `grant-replaced:${grant.id}` : `grant-applied:${grant.id}`,
      grant.replaces ? grant : undefined,
    );

    const ack: ConsentAcknowledgement = {
      id: newId('ack'),
      kind: 'grant-applied',
      targetId: grant.id,
      organizationId: orgId,
      patientRef: grant.patientRef,
      appliedAt,
    };
    this.appendFeed(stored, grant.patientRef, { kind: 'consent-ack', ack }, appliedAt);

    this.appendAudit(
      stored,
      grant.patientRef,
      { kind: 'patient', id: grant.patientRef },
      grant.replaces ? 'grant-replaced' : 'grant-applied',
      {
        grantId: grant.id,
        replaces: grant.replaces,
        categories: grant.categories,
        includeSensitive: grant.includeSensitive,
        clinicianId: grant.grantee.clinicianId,
        expiresAt: grant.expiresAt,
      },
      true,
    );

    return {
      grant,
      appliedAt,
      carriedOverVersionIds: retention.carriedOverVersionIds,
      sealedVersionIds: retention.sealedVersionIds,
      deletedVersionIds: retention.deletedVersionIds,
      unsealedVersionIds: retention.unsealedVersionIds,
    };
  }

  public applyRevocation(
    orgId: OrganizationId,
    req: ApplyRevocationRequest,
  ): ApplyRevocationResponse {
    const stored = this.getOrgOrThrow(orgId);
    const { revocation } = req;
    const link = this.getLinkOrThrow(stored, revocation.patientRef);

    const targetGrant = stored.grants.get(revocation.grantId);
    if (!targetGrant || targetGrant.patientRef !== revocation.patientRef) {
      throw new CoreError(404, `Grant ${revocation.grantId} not found for ${revocation.patientRef}`);
    }
    if (!verifyRevocation(revocation, link.patientPublicKeyHex)) {
      throw new CoreError(400, 'Invalid revocation signature');
    }

    const appliedAt = this.now();
    if (!stored.revocations.some((r) => r.grantId === revocation.grantId)) {
      stored.revocations.push(revocation);
    }

    this.appendAudit(
      stored,
      revocation.patientRef,
      { kind: 'patient', id: revocation.patientRef },
      'grant-revoked',
      { grantId: revocation.grantId },
      true,
    );

    const retention = this.reconcileRetention(
      stored,
      revocation.patientRef,
      `revocation:${revocation.grantId}`,
    );

    const ack: ConsentAcknowledgement = {
      id: newId('ack'),
      kind: 'revocation-applied',
      targetId: revocation.grantId,
      organizationId: orgId,
      patientRef: revocation.patientRef,
      appliedAt,
    };
    this.appendFeed(stored, revocation.patientRef, { kind: 'consent-ack', ack }, appliedAt);

    return {
      revocation,
      appliedAt,
      sealedVersionIds: retention.sealedVersionIds,
      deletedVersionIds: retention.deletedVersionIds,
    };
  }

  public getGrants(orgId: OrganizationId, subject: SubjectId): GrantsResponse {
    const stored = this.getOrgOrThrow(orgId);
    return {
      grants: this.getPatientGrants(stored, subject),
      revocations: this.getPatientRevocations(stored, subject),
    };
  }

  // --- Record Delivery & Content-less Updates (ADR-0003 §6) ---

  private verifyAttachedAssertions(
    item: DeliveryItem,
    orgKeys: Record<OrganizationId, OrganizationPublicKey>,
    granteeKeyHex: string,
  ): boolean {
    const srcOrgKey = orgKeys[item.record.originatingOrganizationId];
    if (!srcOrgKey) return false;

    for (const label of item.labels) {
      if (
        label.versionId !== item.record.versionId ||
        label.recordId !== item.record.recordId ||
        label.organizationId !== item.record.originatingOrganizationId ||
        !verifyClinicianLabelAssertion(label, srcOrgKey.publicKeyHex)
      ) {
        return false;
      }
    }

    const allowedPatientKeys = [item.sourceLinkStatement.patientPublicKeyHex, granteeKeyHex];
    for (const rest of item.restrictions) {
      if (
        rest.versionId !== item.record.versionId ||
        rest.recordId !== item.record.recordId ||
        !allowedPatientKeys.includes(rest.signerPublicKeyHex) ||
        !verifyPatientRestriction(rest)
      ) {
        return false;
      }
    }

    return true;
  }

  public deliverRecords(orgId: OrganizationId, req: DeliverRecordsRequest): DeliverRecordsResponse {
    const stored = this.getOrgOrThrow(orgId);
    const grant = stored.grants.get(req.grantId);
    if (!grant) {
      throw new CoreError(404, `Grant ${req.grantId} not found at ${orgId}`);
    }
    const granteeLink = this.getLinkOrThrow(stored, grant.patientRef);
    const recStore = this.getReceivedStore(stored, grant.patientRef);
    const allGrants = this.getPatientGrants(stored, grant.patientRef);
    const revocations = this.getPatientRevocations(stored, grant.patientRef);
    const orgKeys = this.getOrganizationPublicKeys();
    const now = this.now();

    const acceptedVersionIds: VersionId[] = [];
    const rejected: DeliveryRejection[] = [];

    for (const item of req.items) {
      if (!this.verifyAttachedAssertions(item, orgKeys, granteeLink.patientPublicKeyHex)) {
        rejected.push({
          versionId: item.record.versionId,
          reasons: ['invalid-record-signature'],
        });
        this.appendAudit(
          stored,
          grant.patientRef,
          { kind: 'patient', id: grant.patientRef },
          'record-delivery-rejected',
          {
            grantId: grant.id,
            versionId: item.record.versionId,
            reasons: ['invalid-attached-assertions'],
          },
          false,
        );
        continue;
      }

      const existing = recStore.held.get(item.record.versionId);
      const mergedLabels = this.mergeById(existing?.labels ?? [], item.labels);
      const mergedRestrictions = this.mergeById(existing?.restrictions ?? [], item.restrictions);

      const evalRes = evaluateGrantCovers(
        grant,
        revocations,
        allGrants,
        item.record,
        mergedLabels,
        mergedRestrictions,
        now,
        {
          organizationPublicKeys: orgKeys,
          granteeLinkStatement: granteeLink,
          sourceLinkStatement: item.sourceLinkStatement,
          deliveryBinding: item.deliveryBinding,
          statusState: this.buildStatusState(recStore),
          mode: 'delivery',
        },
      );

      if (!evalRes.allowed) {
        rejected.push({
          versionId: item.record.versionId,
          reasons: evalRes.reasons,
        });
        this.appendAudit(
          stored,
          grant.patientRef,
          { kind: 'patient', id: grant.patientRef },
          'record-delivery-rejected',
          {
            grantId: grant.id,
            versionId: item.record.versionId,
            reasons: evalRes.reasons,
          },
          false,
        );
        continue;
      }

      // Atomically store record with its verified labels & restrictions
      if (existing) {
        const wasSealed = existing.state === 'sealed';
        existing.labels = mergedLabels;
        existing.restrictions = mergedRestrictions;
        existing.state = 'active';
        existing.sealedAt = undefined;
        if (wasSealed) {
          this.appendAudit(
            stored,
            grant.patientRef,
            { kind: 'system', id: this.nodeId },
            'record-unsealed',
            { versionId: item.record.versionId, grantId: grant.id },
            true,
          );
        }
      } else {
        recStore.held.set(item.record.versionId, {
          record: item.record,
          sourceLinkStatement: item.sourceLinkStatement,
          deliveryBinding: item.deliveryBinding,
          labels: mergedLabels,
          restrictions: mergedRestrictions,
          deliveredAt: now,
          state: 'active',
          accessed: false,
          accessedByClinicianIds: new Set(),
        });
      }

      recStore.disclosures.push({
        grantId: grant.id,
        versionId: item.record.versionId,
        recordId: item.record.recordId,
        disclosedAt: now,
      });
      acceptedVersionIds.push(item.record.versionId);

      this.appendAudit(
        stored,
        grant.patientRef,
        { kind: 'patient', id: grant.patientRef },
        'record-delivered',
        {
          grantId: grant.id,
          recordId: item.record.recordId,
          versionId: item.record.versionId,
          category: item.record.category,
          originatingOrganizationId: item.record.originatingOrganizationId,
        },
        true,
      );
    }

    recStore.lastSyncedAt = now;
    return {
      acceptedVersionIds,
      rejected,
      syncedAt: now,
    };
  }

  private mergeById<T extends { id: string }>(existing: readonly T[], incoming: readonly T[]): T[] {
    const map = new Map<string, T>();
    for (const item of existing) map.set(item.id, item);
    for (const item of incoming) map.set(item.id, item);
    return Array.from(map.values());
  }

  /**
   * ADR-0003 §6: Content-less updates accepted whenever the organization holds the version
   * (or any version of the record for wrong-patient retractions), even when no grant is active
   * and including sealed copies.
   */
  public pushUpdates(orgId: OrganizationId, req: PushUpdatesRequest): PushUpdatesResponse {
    const stored = this.getOrgOrThrow(orgId);
    const granteeLink = this.getLinkOrThrow(stored, req.patientRef);
    const recStore = this.getReceivedStore(stored, req.patientRef);
    const orgKeys = this.getOrganizationPublicKeys();
    const now = this.now();

    let applied = 0;
    const purgedRecordIds: RecordId[] = [];

    // 1. Retracted wrong patient (purges ALL versions of recordId, even if sealed)
    for (const ret of req.retractedWrongPatient ?? []) {
      const srcKey = orgKeys[ret.organizationId];
      if (!srcKey || !verifyRetractedWrongPatientAssertion(ret, srcKey.publicKeyHex)) {
        throw new CoreError(400, `Invalid retracted-wrong-patient assertion ${ret.id}`);
      }
      recStore.retractedRecordIds.add(ret.recordId);
      let removedAny = false;
      for (const [verId, held] of Array.from(recStore.held.entries())) {
        if (held.record.recordId === ret.recordId) {
          recStore.held.delete(verId);
          removedAny = true;
        }
      }
      for (const [verId, marker] of Array.from(recStore.withdrawnMarkers.entries())) {
        if (marker.recordId === ret.recordId) {
          recStore.withdrawnMarkers.delete(verId);
          removedAny = true;
        }
      }
      applied += 1;
      purgedRecordIds.push(ret.recordId);
      this.appendAudit(
        stored,
        req.patientRef,
        { kind: 'system', id: ret.organizationId },
        'record-purged',
        { recordId: ret.recordId, assertionId: ret.id, hadHeldVersions: removedAny },
        true,
      );
    }

    // 2. Entered-in-error (replaces held version with withdrawn marker carrying no clinical content)
    for (const eie of req.enteredInError ?? []) {
      const srcKey = orgKeys[eie.organizationId];
      if (!srcKey || !verifyEnteredInErrorAssertion(eie, srcKey.publicKeyHex)) {
        throw new CoreError(400, `Invalid entered-in-error assertion ${eie.id}`);
      }
      if (!recStore.enteredInError.some((x) => x.id === eie.id)) {
        recStore.enteredInError.push(eie);
      }
      const held = recStore.held.get(eie.versionId);
      if (held && held.record.originatingOrganizationId === eie.organizationId) {
        if (held.accessed) {
          recStore.withdrawnMarkers.set(eie.versionId, {
            recordId: held.record.recordId,
            versionId: eie.versionId,
            originatingOrganizationId: eie.organizationId,
            withdrawnAt: now,
            reason: 'entered-in-error',
            accessedByClinicianIds: new Set(held.accessedByClinicianIds),
          });
        }
        recStore.held.delete(eie.versionId);
        this.appendAudit(
          stored,
          req.patientRef,
          { kind: 'system', id: eie.organizationId },
          'record-updated',
          { versionId: eie.versionId, updateKind: 'entered-in-error' },
          true,
        );
      }
      applied += 1;
    }

    // 3. Supersession assertions
    for (const sup of req.supersessions ?? []) {
      const srcKey = orgKeys[sup.organizationId];
      if (!srcKey || !verifySupersessionAssertion(sup, srcKey.publicKeyHex)) {
        throw new CoreError(400, `Invalid supersession assertion ${sup.id}`);
      }
      if (!recStore.supersessions.some((x) => x.id === sup.id)) {
        recStore.supersessions.push(sup);
      }
      applied += 1;
      this.appendAudit(
        stored,
        req.patientRef,
        { kind: 'system', id: sup.organizationId },
        'record-updated',
        { supersededVersionId: sup.supersededVersionId, updateKind: 'supersession' },
        true,
      );
    }

    // 4. Late clinician label assertions
    for (const lbl of req.labels ?? []) {
      const srcKey = orgKeys[lbl.organizationId];
      if (!srcKey || !verifyClinicianLabelAssertion(lbl, srcKey.publicKeyHex)) {
        throw new CoreError(400, `Invalid clinician label assertion ${lbl.id}`);
      }
      const held = recStore.held.get(lbl.versionId);
      if (held && held.record.originatingOrganizationId === lbl.organizationId) {
        held.labels = this.mergeById(held.labels, [lbl]);
        applied += 1;
        this.appendAudit(
          stored,
          req.patientRef,
          { kind: 'system', id: lbl.organizationId },
          'record-updated',
          { versionId: lbl.versionId, updateKind: 'clinician-label', addedLabels: lbl.addedLabels },
          true,
        );
      }
    }

    // 5. Patient restrictions (mirrored only for versions the org holds)
    for (const rest of req.restrictions ?? []) {
      const held = recStore.held.get(rest.versionId);
      if (!held) continue;
      const allowedKeys = [
        held.sourceLinkStatement.patientPublicKeyHex,
        granteeLink.patientPublicKeyHex,
      ];
      if (!allowedKeys.includes(rest.signerPublicKeyHex) || !verifyPatientRestriction(rest)) {
        throw new CoreError(400, `Invalid patient restriction signature ${rest.id}`);
      }
      held.restrictions = this.mergeById(held.restrictions, [rest]);
      applied += 1;
      this.appendAudit(
        stored,
        req.patientRef,
        { kind: 'patient', id: req.patientRef },
        'record-updated',
        {
          versionId: rest.versionId,
          updateKind: 'patient-restriction',
          patientRestricted: rest.patientRestricted,
          addedLabels: rest.addedLabels,
        },
        true,
      );
    }

    const retention = this.reconcileRetention(stored, req.patientRef, 'post-delivery-update');
    return {
      applied,
      sealedVersionIds: retention.sealedVersionIds,
      deletedVersionIds: retention.deletedVersionIds,
      purgedRecordIds,
    };
  }

  // --- Clinician Reading Received Records (ADR-0003 §5–7) ---

  private isGrantActive(
    grant: Grant,
    allGrants: readonly Grant[],
    revocations: readonly Revocation[],
    patientKeyHex: string,
    now: IsoTimestamp,
  ): boolean {
    if (!verifyGrant(grant, patientKeyHex)) return false;
    const nowMs = Date.parse(now);
    const expMs = Date.parse(grant.expiresAt);
    if (!Number.isFinite(nowMs) || !Number.isFinite(expMs) || nowMs >= expMs) return false;
    if (
      revocations.some(
        (r) =>
          r.grantId === grant.id &&
          r.patientRef === grant.patientRef &&
          verifyRevocation(r, patientKeyHex),
      )
    ) {
      return false;
    }
    if (
      allGrants.some(
        (rep) =>
          rep.id !== grant.id &&
          rep.replaces === grant.id &&
          rep.patientRef === grant.patientRef &&
          rep.grantee.organizationId === grant.grantee.organizationId &&
          verifyGrant(rep, patientKeyHex),
      )
    ) {
      return false;
    }
    return true;
  }

  public getReceivedRecords(
    orgId: OrganizationId,
    subject: SubjectId,
    clinicianId: ClinicianId,
  ): ReceivedRecordsResponse {
    const stored = this.getOrgOrThrow(orgId);
    const clinician = this.getClinicianOrThrow(stored, clinicianId);
    this.getPatientOrThrow(stored, subject);

    // Handle any time-based expiry before returning clinical view
    this.reconcileRetention(stored, subject, 'expiry-check');

    const granteeLink = stored.linkStatements.get(subject);
    if (!granteeLink) {
      return {
        activeGrants: [],
        deliveryState: 'no-active-grant',
        lastSyncedAt: null,
        completenessDisclaimer: COMPLETENESS_DISCLAIMER,
        records: [],
        withdrawnMarkers: [],
      };
    }

    const recStore = this.getReceivedStore(stored, subject);
    const allGrants = this.getPatientGrants(stored, subject);
    const revocations = this.getPatientRevocations(stored, subject);
    const now = this.now();
    const orgKeys = this.getOrganizationPublicKeys();

    const activeGrants = allGrants.filter(
      (g) =>
        this.isGrantActive(g, allGrants, revocations, granteeLink.patientPublicKeyHex, now) &&
        (g.grantee.clinicianId === undefined || g.grantee.clinicianId === clinician.id),
    );

    const records: ReceivedRecordSummary[] = [];
    for (const held of recStore.held.values()) {
      // Sealed records are hidden from all clinical views (ADR-0003 §7)
      if (held.state === 'sealed') continue;

      const ctx = this.buildHeldContext(stored, granteeLink, held, recStore);
      const covering = activeGrants.filter((g) =>
        canRead(
          clinician,
          stored.org,
          g,
          revocations,
          allGrants,
          held.record,
          held.labels,
          held.restrictions,
          now,
          ctx,
        ),
      );
      if (covering.length === 0) continue;

      const srcOrg = this.orgs.get(held.record.originatingOrganizationId);
      const derivedStatus = deriveVersionStatus(
        held.record,
        orgKeys[held.record.originatingOrganizationId],
        this.buildStatusState(recStore),
      );
      const { effectiveLabels } = collectEffectiveSensitivity(
        held.record,
        held.labels,
        held.restrictions,
        orgKeys[held.record.originatingOrganizationId]?.publicKeyHex,
        [granteeLink.patientPublicKeyHex, held.sourceLinkStatement.patientPublicKeyHex],
      );

      records.push({
        recordId: held.record.recordId,
        versionId: held.record.versionId,
        previousVersionId: held.record.previousVersionId,
        category: held.record.category,
        originatingOrganizationId: held.record.originatingOrganizationId,
        originatingOrganizationName: srcOrg?.org.name ?? held.record.originatingOrganizationId,
        authorName: held.record.author.name,
        authorRole: held.record.author.role,
        signedOffAt: held.record.signedOffAt,
        deliveredAt: held.deliveredAt,
        derivedStatus,
        coveringGrantIds: covering.map((g) => g.id),
        accessed: held.accessed,
        // Clinical content is only included if this clinician already opened/read it,
        // or via readReceivedRecord() — ensuring unread versions remain unaccessed for delete-on-revoke.
        content: held.accessedByClinicianIds.has(clinician.id) ? held.record.content : undefined,
        effectiveLabels: held.accessedByClinicianIds.has(clinician.id)
          ? effectiveLabels
          : undefined,
      });
    }

    // ADR-0002 §2: Withdrawn marker shown to care-team members who had accessed that version.
    const withdrawnMarkers: WithdrawnMarkerView[] = [];
    for (const marker of recStore.withdrawnMarkers.values()) {
      if (marker.accessedByClinicianIds.has(clinician.id)) {
        withdrawnMarkers.push({
          recordId: marker.recordId,
          versionId: marker.versionId,
          originatingOrganizationId: marker.originatingOrganizationId,
          withdrawnAt: marker.withdrawnAt,
          reason: marker.reason,
        });
      }
    }

    const deliveryState =
      activeGrants.length === 0
        ? 'no-active-grant'
        : records.length > 0
          ? 'records-delivered'
          : 'grant-active-awaiting-delivery';

    return {
      activeGrants,
      deliveryState,
      lastSyncedAt: recStore.lastSyncedAt,
      completenessDisclaimer: COMPLETENESS_DISCLAIMER,
      records,
      withdrawnMarkers,
    };
  }

  public readReceivedRecord(
    orgId: OrganizationId,
    subject: SubjectId,
    versionId: VersionId,
    clinicianId: ClinicianId,
  ): ReadReceivedRecordResponse {
    const stored = this.getOrgOrThrow(orgId);
    const clinician = this.getClinicianOrThrow(stored, clinicianId);
    const granteeLink = this.getLinkOrThrow(stored, subject);

    this.reconcileRetention(stored, subject, 'expiry-check');

    const recStore = this.getReceivedStore(stored, subject);
    const held = recStore.held.get(versionId);
    if (!held || held.state === 'sealed') {
      this.appendAudit(
        stored,
        subject,
        { kind: 'clinician', id: clinician.id, name: clinician.name },
        'access-denied',
        { versionId, reason: held?.state === 'sealed' ? 'record-sealed' : 'not-found' },
        true,
      );
      throw new CoreError(403, `Access denied for version ${versionId}`);
    }

    const allGrants = this.getPatientGrants(stored, subject);
    const revocations = this.getPatientRevocations(stored, subject);
    const now = this.now();
    const ctx = this.buildHeldContext(stored, granteeLink, held, recStore);

    const coveringGrant = allGrants.find((g) =>
      canRead(
        clinician,
        stored.org,
        g,
        revocations,
        allGrants,
        held.record,
        held.labels,
        held.restrictions,
        now,
        ctx,
      ),
    );

    if (!coveringGrant) {
      this.appendAudit(
        stored,
        subject,
        { kind: 'clinician', id: clinician.id, name: clinician.name },
        'access-denied',
        { versionId, recordId: held.record.recordId, reason: 'no-covering-grant' },
        true,
      );
      throw new CoreError(403, `No active grant authorizes ${clinician.id} to read ${versionId}`);
    }

    const accessedAt = this.now();
    held.accessed = true;
    held.accessedByClinicianIds.add(clinician.id);

    this.appendAudit(
      stored,
      subject,
      { kind: 'clinician', id: clinician.id, name: clinician.name },
      'record-accessed',
      {
        versionId: held.record.versionId,
        recordId: held.record.recordId,
        category: held.record.category,
        grantId: coveringGrant.id,
        originatingOrganizationId: held.record.originatingOrganizationId,
      },
      true,
    );

    const orgKeys = this.getOrganizationPublicKeys();
    const derivedStatus = deriveVersionStatus(
      held.record,
      orgKeys[held.record.originatingOrganizationId],
      this.buildStatusState(recStore),
    );
    const { effectiveLabels } = collectEffectiveSensitivity(
      held.record,
      held.labels,
      held.restrictions,
      orgKeys[held.record.originatingOrganizationId]?.publicKeyHex,
      [granteeLink.patientPublicKeyHex, held.sourceLinkStatement.patientPublicKeyHex],
    );

    return {
      record: held.record,
      derivedStatus,
      effectiveLabels,
      coveringGrantId: coveringGrant.id,
      accessedAt,
    };
  }

  // --- Per-patient Change Feed & Audit Checkpoints (ADR-0002 §3, §5) ---

  public pullFeed(
    orgId: OrganizationId,
    subject: SubjectId,
    afterCursor = 0,
  ): ChangeFeedResponse {
    const stored = this.getOrgOrThrow(orgId);
    this.getLinkOrThrow(stored, subject);

    // Sync pulls are logged on the node for security forensics, NOT pushed into the patient's feed.
    this.appendAudit(
      stored,
      subject,
      { kind: 'patient', id: subject },
      'sync-pulled',
      { afterCursor },
      false,
    );

    const allItems = stored.feeds.get(subject) ?? [];
    const items = allItems.filter((item) => item.cursor > afterCursor);
    const nextCursor = allItems.length > 0 ? allItems[allItems.length - 1]!.cursor : afterCursor;

    const lastAudit =
      this.auditLog.length > 0 ? this.auditLog[this.auditLog.length - 1]! : undefined;
    const checkpoint = signAuditCheckpoint(
      {
        nodeId: this.nodeId,
        organizationId: orgId,
        seq: lastAudit?.seq ?? 0,
        chainHeadHash: lastAudit?.hash ?? GENESIS_AUDIT_HASH,
        timestamp: this.now(),
        signingKeyId: stored.org.signingKeyId,
      },
      stored.keyPair.privateKeyHex,
    );

    return {
      organizationId: orgId,
      patientRef: subject,
      items,
      nextCursor,
      checkpoint,
    };
  }

  // --- Audit & Retention Inspection (for auditors / tests) ---

  public getRetentionState(orgId: OrganizationId, subject: SubjectId): RetentionStateResponse {
    const stored = this.getOrgOrThrow(orgId);
    this.reconcileRetention(stored, subject, 'retention-inspection');
    const recStore = this.getReceivedStore(stored, subject);
    const orgKeys = this.getOrganizationPublicKeys();
    const statusState = this.buildStatusState(recStore);

    const held: RetentionRecordEntry[] = Array.from(recStore.held.values()).map((h) => ({
      recordId: h.record.recordId,
      versionId: h.record.versionId,
      category: h.record.category,
      state: h.state,
      accessed: h.accessed,
      derivedStatus: deriveVersionStatus(
        h.record,
        orgKeys[h.record.originatingOrganizationId],
        statusState,
      ),
      sealedAt: h.sealedAt,
    }));

    return {
      organizationId: orgId,
      patientRef: subject,
      held,
      deletedVersionIds: Array.from(recStore.deletedVersionIds),
      purgedRecordIds: Array.from(recStore.retractedRecordIds),
      disclosures: [...recStore.disclosures],
    };
  }

  public getAuditLog(): AuditLogResponse {
    const check = verifyAuditChain(this.auditLog);
    return {
      events: [...this.auditLog],
      chainValid: check.valid,
      brokenAtSeq: check.brokenAtSeq,
    };
  }
}

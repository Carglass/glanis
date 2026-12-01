import { canonicalJson, sha256Hex, signCanonical, verifyCanonical } from './crypto.js';
import type { ClinicianId, IsoTimestamp, NodeId, OrganizationId, SubjectId } from './identity.js';
import {
  normalizeClinicianLabels,
  type CategoryId,
  type SensitivityLabel,
} from './taxonomy.js';

export type RecordId = string;
export type VersionId = string;
export type DraftId = string;

export type ClinicalStatus = 'active' | 'resolved' | 'inactive';

export interface ClinicalCode {
  system: string;
  code: string;
  display: string;
}

export interface RecordContent {
  title: string;
  summary: string;
  clinicalStatus?: ClinicalStatus;
  code?: ClinicalCode;
  data?: Record<string, unknown>;
}

export interface AuthorProvenance {
  clinicianId: ClinicianId;
  name: string;
  role: string;
}

/**
 * ADR-0002 §2: A record is mutable while it is a draft.
 * It becomes immutable and enters the patient's feed only on clinician sign-off.
 */
export interface DraftRecord {
  draftId: DraftId;
  recordId: RecordId;
  previousVersionId: VersionId | null;
  originatingNodeId: NodeId;
  originatingOrganizationId: OrganizationId;
  subject: SubjectId;
  author: AuthorProvenance;
  category: CategoryId;
  sensitivityLabels: SensitivityLabel[];
  content: RecordContent;
  authoredAt: IsoTimestamp;
  updatedAt: IsoTimestamp;
}

/**
 * ADR-0002 §2: Immutable, versioned, signed clinical record version with provenance.
 */
export interface RecordVersion {
  recordId: RecordId;
  versionId: VersionId;
  previousVersionId: VersionId | null;
  originatingNodeId: NodeId;
  originatingOrganizationId: OrganizationId;
  subject: SubjectId;
  author: AuthorProvenance;
  authoredAt: IsoTimestamp;
  signedOffAt: IsoTimestamp;
  category: CategoryId;
  sensitivityLabels: SensitivityLabel[];
  content: RecordContent;
  contentHash: string;
  signingKeyId: string;
  signature: string;
}

export type UnsignedRecordVersionInput = Omit<RecordVersion, 'contentHash' | 'signature'>;

/**
 * Separate signed assertions (ADR-0002 §2, ADR-0004 §4).
 */
export interface SupersessionAssertion {
  id: string;
  type: 'supersession';
  organizationId: OrganizationId;
  subject: SubjectId;
  supersededVersionId: VersionId;
  issuedAt: IsoTimestamp;
  signingKeyId: string;
  signature: string;
}

export interface EnteredInErrorAssertion {
  id: string;
  type: 'entered-in-error';
  organizationId: OrganizationId;
  subject: SubjectId;
  versionId: VersionId;
  issuedAt: IsoTimestamp;
  signingKeyId: string;
  signature: string;
}

export interface RetractedWrongPatientAssertion {
  id: string;
  type: 'retracted-wrong-patient';
  organizationId: OrganizationId;
  subject: SubjectId;
  recordId: RecordId;
  issuedAt: IsoTimestamp;
  signingKeyId: string;
  signature: string;
}

export interface ClinicianLabelAssertion {
  id: string;
  type: 'clinician-label';
  organizationId: OrganizationId;
  subject: SubjectId;
  recordId: RecordId;
  versionId: VersionId;
  addedLabels: SensitivityLabel[];
  issuedAt: IsoTimestamp;
  signingKeyId: string;
  signature: string;
}

export interface PatientRestriction {
  id: string;
  type: 'patient-restriction';
  recordId: RecordId;
  versionId: VersionId;
  addedLabels: SensitivityLabel[];
  patientRestricted: boolean;
  issuedAt: IsoTimestamp;
  signerPublicKeyHex: string;
  patientSignature: string;
}

export type RecordStatusAssertion =
  | SupersessionAssertion
  | EnteredInErrorAssertion
  | RetractedWrongPatientAssertion;

export type DerivedVersionStatus =
  | 'current'
  | 'amended'
  | 'entered-in-error'
  | 'retracted-wrong-patient';

const RECORD_VERSION_TAG = 'glanis:record-version:v1';
const SUPERSESSION_TAG = 'glanis:supersession:v1';
const ENTERED_IN_ERROR_TAG = 'glanis:entered-in-error:v1';
const RETRACTED_WRONG_PATIENT_TAG = 'glanis:retracted-wrong-patient:v1';
const CLINICIAN_LABEL_TAG = 'glanis:clinician-label:v1';
const PATIENT_RESTRICTION_TAG = 'glanis:patient-restriction:v1';

export function computeRecordContentHash(content: RecordContent): string {
  return sha256Hex(canonicalJson(content));
}

function recordSigningPayload(version: Omit<RecordVersion, 'signature'>) {
  return {
    recordId: version.recordId,
    versionId: version.versionId,
    previousVersionId: version.previousVersionId,
    originatingNodeId: version.originatingNodeId,
    originatingOrganizationId: version.originatingOrganizationId,
    subject: version.subject,
    author: version.author,
    authoredAt: version.authoredAt,
    signedOffAt: version.signedOffAt,
    category: version.category,
    sensitivityLabels: version.sensitivityLabels,
    contentHash: version.contentHash,
    signingKeyId: version.signingKeyId,
  };
}

export function signRecordVersion(
  input: UnsignedRecordVersionInput,
  organizationPrivateKeyHex: string,
): RecordVersion {
  const normalizedLabels = normalizeClinicianLabels(input.category, input.sensitivityLabels);
  const contentHash = computeRecordContentHash(input.content);
  const withHash: Omit<RecordVersion, 'signature'> = {
    ...input,
    sensitivityLabels: normalizedLabels,
    contentHash,
  };
  const signature = signCanonical(
    RECORD_VERSION_TAG,
    recordSigningPayload(withHash),
    organizationPrivateKeyHex,
  );
  return {
    ...withHash,
    signature,
  };
}

export function verifyRecordVersion(
  version: RecordVersion,
  organizationPublicKeyHex: string,
  expectedSigningKeyId?: string,
): boolean {
  if (expectedSigningKeyId && version.signingKeyId !== expectedSigningKeyId) {
    return false;
  }
  const expectedHash = computeRecordContentHash(version.content);
  if (version.contentHash !== expectedHash) {
    return false;
  }
  return verifyCanonical(
    RECORD_VERSION_TAG,
    recordSigningPayload(version),
    version.signature,
    organizationPublicKeyHex,
  );
}

export function signSupersessionAssertion(
  unsigned: Omit<SupersessionAssertion, 'signature'>,
  organizationPrivateKeyHex: string,
): SupersessionAssertion {
  return {
    ...unsigned,
    signature: signCanonical(SUPERSESSION_TAG, unsigned, organizationPrivateKeyHex),
  };
}

export function verifySupersessionAssertion(
  assertion: SupersessionAssertion,
  organizationPublicKeyHex: string,
): boolean {
  const { signature, ...unsigned } = assertion;
  return verifyCanonical(SUPERSESSION_TAG, unsigned, signature, organizationPublicKeyHex);
}

export function signEnteredInErrorAssertion(
  unsigned: Omit<EnteredInErrorAssertion, 'signature'>,
  organizationPrivateKeyHex: string,
): EnteredInErrorAssertion {
  return {
    ...unsigned,
    signature: signCanonical(ENTERED_IN_ERROR_TAG, unsigned, organizationPrivateKeyHex),
  };
}

export function verifyEnteredInErrorAssertion(
  assertion: EnteredInErrorAssertion,
  organizationPublicKeyHex: string,
): boolean {
  const { signature, ...unsigned } = assertion;
  return verifyCanonical(ENTERED_IN_ERROR_TAG, unsigned, signature, organizationPublicKeyHex);
}

export function signRetractedWrongPatientAssertion(
  unsigned: Omit<RetractedWrongPatientAssertion, 'signature'>,
  organizationPrivateKeyHex: string,
): RetractedWrongPatientAssertion {
  return {
    ...unsigned,
    signature: signCanonical(RETRACTED_WRONG_PATIENT_TAG, unsigned, organizationPrivateKeyHex),
  };
}

export function verifyRetractedWrongPatientAssertion(
  assertion: RetractedWrongPatientAssertion,
  organizationPublicKeyHex: string,
): boolean {
  const { signature, ...unsigned } = assertion;
  return verifyCanonical(RETRACTED_WRONG_PATIENT_TAG, unsigned, signature, organizationPublicKeyHex);
}

export function signClinicianLabelAssertion(
  unsigned: Omit<ClinicianLabelAssertion, 'signature'>,
  organizationPrivateKeyHex: string,
): ClinicianLabelAssertion {
  return {
    ...unsigned,
    signature: signCanonical(CLINICIAN_LABEL_TAG, unsigned, organizationPrivateKeyHex),
  };
}

export function verifyClinicianLabelAssertion(
  assertion: ClinicianLabelAssertion,
  organizationPublicKeyHex: string,
): boolean {
  const { signature, ...unsigned } = assertion;
  return verifyCanonical(CLINICIAN_LABEL_TAG, unsigned, signature, organizationPublicKeyHex);
}

export function signPatientRestriction(
  unsigned: Omit<PatientRestriction, 'patientSignature'>,
  patientPrivateKeyHex: string,
): PatientRestriction {
  return {
    ...unsigned,
    patientSignature: signCanonical(PATIENT_RESTRICTION_TAG, unsigned, patientPrivateKeyHex),
  };
}

export function verifyPatientRestriction(
  restriction: PatientRestriction,
  expectedPublicKeyHex?: string,
): boolean {
  if (expectedPublicKeyHex && restriction.signerPublicKeyHex !== expectedPublicKeyHex) {
    return false;
  }
  const { patientSignature, ...unsigned } = restriction;
  return verifyCanonical(
    PATIENT_RESTRICTION_TAG,
    unsigned,
    patientSignature,
    restriction.signerPublicKeyHex,
  );
}

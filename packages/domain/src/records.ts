import { hashCanonical, isSignedBy, type PublicKey, type Signed } from "./crypto";
import type { CategoryId, ClinicianLabel } from "./taxonomy";

export type OrganizationId = string;
export type ClinicianId = string;
export type NodeId = string;
/** An organization's pseudonymous identifier for a patient (ADR-0002 §6). */
export type Subject = string;
export type RecordId = string;
export type VersionId = string;

export interface Coding {
  system: string;
  code: string;
  display?: string;
}

/** Clinical content of one record version. Hashed, never edited once signed off. */
export interface RecordContent {
  title: string;
  /** Free-text body. */
  text?: string;
  code?: Coding;
  /** For `conditions` (ADR-0004 §3). */
  clinicalStatus?: "active" | "resolved" | "inactive";
  /** Effective date of the clinical fact (ISO date or date-time). */
  effectiveAt?: string;
}

export interface ClinicianRef {
  clinicianId: ClinicianId;
  role: string;
}

/** Provenance of one signed-off record version (ADR-0002 §2). */
export interface RecordVersionHeader {
  type: "record-version";
  recordId: RecordId;
  versionId: VersionId;
  previousVersionId: VersionId | null;
  organizationId: OrganizationId;
  nodeId: NodeId;
  subject: Subject;
  author: ClinicianRef;
  authoredAt: string;
  signedOffAt: string;
  category: CategoryId;
  labels: ClinicianLabel[];
  taxonomyVersion: string;
  contentHash: string;
}

export interface RecordVersion {
  header: Signed<RecordVersionHeader>;
  content: RecordContent;
}

export function contentHash(content: RecordContent): string {
  return hashCanonical(content);
}

/** The version is signed by its originating organization and its content matches the signed hash. */
export function verifyRecordVersion(version: RecordVersion, organizationKey: PublicKey | undefined): boolean {
  return (
    isSignedBy(version.header, organizationKey) && contentHash(version.content) === version.header.body.contentHash
  );
}

/** Signed by the authoring organization: an older version is out of date. Reveals nothing of the new content. */
export interface SupersessionAssertion {
  type: "supersession";
  organizationId: OrganizationId;
  recordId: RecordId;
  versionId: VersionId;
  issuedAt: string;
}

export type StatusAssertion =
  | {
      type: "status";
      status: "entered-in-error";
      organizationId: OrganizationId;
      recordId: RecordId;
      versionId: VersionId;
      issuedAt: string;
    }
  | {
      type: "status";
      status: "retracted-wrong-patient";
      organizationId: OrganizationId;
      recordId: RecordId;
      issuedAt: string;
    };

/** A clinician label added after sign-off, without amending the content (ADR-0002 §2). */
export interface LabelAssertion {
  type: "label-assertion";
  organizationId: OrganizationId;
  recordId: RecordId;
  versionId: VersionId;
  labels: ClinicianLabel[];
  issuedAt: string;
}

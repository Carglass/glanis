import type { PublicKey, Signed } from "./crypto";
import type { DeliveryBinding, LinkStatement } from "./identity";
import type {
  ClinicianId,
  LabelAssertion,
  OrganizationId,
  RecordId,
  RecordVersion,
  StatusAssertion,
  Subject,
  SupersessionAssertion,
  VersionId,
} from "./records";
import type { CategoryId, ClinicianLabel, SensitivityLabel } from "./taxonomy";

export type GrantId = string;
export type RequestId = string;

export interface Purpose {
  /** Coded reason, e.g. `continuity-of-care`. */
  code: PurposeCode;
  text: string;
}

export const PURPOSE_CODES = [
  "continuity-of-care",
  "referral",
  "second-opinion",
  "medication-review",
  "other",
] as const;
export type PurposeCode = (typeof PURPOSE_CODES)[number];

/** Created by the requesting organization, signed by it, delivered through the patient's feed (ADR-0003 §4). */
export interface AccessRequest {
  type: "access-request";
  id: RequestId;
  organizationId: OrganizationId;
  /** The patient's pseudonymous identifier at the requesting organization. */
  patientRef: Subject;
  requester: { clinicianId: ClinicianId; displayName: string; role: string };
  /** Empty for an open request: the patient chooses the categories. */
  categories: CategoryId[];
  sensitivityScopes: ClinicianLabel[];
  purpose: Purpose;
  requestedDurationDays: number;
  createdAt: string;
}

/** A patient-signed grant (ADR-0003 §5). Immutable once signed; signed with K_B. */
export interface Grant {
  type: "grant";
  id: GrantId;
  patientRef: Subject;
  grantee: { organizationId: OrganizationId; clinicianId?: ClinicianId };
  categories: CategoryId[];
  taxonomyVersion: string;
  includeSensitive: ClinicianLabel[];
  purpose: Purpose;
  issuedAt: string;
  /** Mandatory: no open-ended grants in Foundation. */
  expiresAt: string;
  replaces?: GrantId;
  sourceRequestId?: RequestId;
}

export interface Revocation {
  type: "revocation";
  grantId: GrantId;
  patientRef: Subject;
  issuedAt: string;
}

/** A decline carries no reason (ADR-0003 §5). */
export interface RequestDecline {
  type: "request-decline";
  requestId: RequestId;
  organizationId: OrganizationId;
  patientRef: Subject;
  issuedAt: string;
}

/** Categories held elsewhere, no content, counts or dates (ADR-0003 §3). An empty list withdraws discovery. */
export interface DiscoveryManifest {
  type: "discovery-manifest";
  organizationId: OrganizationId;
  patientRef: Subject;
  taxonomyVersion: string;
  categories: CategoryId[];
  issuedAt: string;
}

/**
 * A patient restriction on a record, signed with the patient key for the
 * organization that receives it (ADR-0002 §1). Applies to every version of the record.
 */
export interface PatientRestriction {
  type: "patient-restriction";
  id: string;
  organizationId: OrganizationId;
  patientRef: Subject;
  recordId: RecordId;
  labels: SensitivityLabel[];
  issuedAt: string;
}

export interface RestrictionLift {
  type: "restriction-lift";
  restrictionId: string;
  organizationId: OrganizationId;
  patientRef: Subject;
  issuedAt: string;
}

/** A record as delivered from the patient app to a grantee organization (ADR-0003 §6). */
export interface DeliveryBundle {
  version: RecordVersion;
  /** The authoring organization's link statement binding the record's subject to K_source. */
  sourceLink: Signed<LinkStatement>;
  binding: Signed<DeliveryBinding>;
  labelAssertions: Signed<LabelAssertion>[];
  restrictions: Signed<PatientRestriction>[];
}

/** Everything grant evaluation needs, gathered by the evaluator (ADR-0003 §5). */
export interface EvaluationContext {
  now: string;
  /** Public keys of organizations, from the key directory. */
  organizationKeys: Readonly<Record<OrganizationId, PublicKey>>;
  /** The grantee organization's link statement for this patient: binds G.patientRef to K_B. */
  granteeLink: Signed<LinkStatement>;
  revocations: readonly Signed<Revocation>[];
  /** Grants that may replace the evaluated one. */
  replacements: readonly Signed<Grant>[];
  labelAssertions: readonly Signed<LabelAssertion>[];
  restrictions: readonly Signed<PatientRestriction>[];
  restrictionLifts: readonly Signed<RestrictionLift>[];
  supersessions: readonly Signed<SupersessionAssertion>[];
  statusAssertions: readonly Signed<StatusAssertion>[];
  /** Record IDs with a retraction marker (ADR-0002 §2). */
  retractedRecordIds: ReadonlySet<RecordId>;
  /** Headers of other versions the evaluator holds; a newer version pointing back supersedes. */
  knownVersions: readonly RecordVersion[];
}

export type EvaluationMode = "delivery" | "held";

export type DenialReason =
  | "grant-signature-invalid"
  | "grantee-link-invalid"
  | "record-signature-invalid"
  | "subject-chain-invalid"
  | "own-record"
  | "grant-expired"
  | "grant-revoked"
  | "grant-replaced"
  | "category-not-granted"
  | "sensitivity-not-granted"
  | "patient-restricted"
  | "version-superseded"
  | "version-entered-in-error"
  | "record-retracted";

export type { VersionId };

export const PURPOSE_DISPLAY_NAMES: Readonly<Record<PurposeCode, string>> = {
  "continuity-of-care": "Continuity of care",
  referral: "Referral",
  "second-opinion": "Second opinion",
  "medication-review": "Medication review",
  other: "Other",
};

import * as Schema from "effect/Schema";
import { type CryptoShape, type Signed, Signed as SignedSchema } from "./crypto";
import { DeliveryBinding, LinkStatement } from "./identity";
import {
  ClinicianId,
  GrantId,
  IsoDateTime,
  OrganizationId,
  type PublicKey,
  RecordId,
  RequestId,
  RestrictionId,
  Subject,
} from "./primitives";
import {
  LabelAssertion,
  RecordVersion,
  type StatusAssertion,
  type SupersessionAssertion,
} from "./records";
import { CategoryId, ClinicianLabel, SensitivityLabel, TaxonomyVersion } from "./taxonomy";

export const PURPOSE_CODES = [
  "continuity-of-care",
  "referral",
  "second-opinion",
  "medication-review",
  "other",
] as const;
export const PurposeCode = Schema.Literals(PURPOSE_CODES);
export type PurposeCode = typeof PurposeCode.Type;

export const Purpose = Schema.Struct({
  /** Coded reason, e.g. `continuity-of-care`. */
  code: PurposeCode,
  text: Schema.String.check(Schema.isMaxLength(2000)),
});
export type Purpose = typeof Purpose.Type;

/** Created by the requesting organization, signed by it, delivered through the patient's feed (ADR-0003 §4). */
export const AccessRequest = Schema.Struct({
  type: Schema.Literal("access-request"),
  id: RequestId,
  organizationId: OrganizationId,
  /** The patient's pseudonymous identifier at the requesting organization. */
  patientRef: Subject,
  requester: Schema.Struct({
    clinicianId: ClinicianId,
    displayName: Schema.String.check(Schema.isMaxLength(200)),
    role: Schema.String.check(Schema.isMaxLength(100)),
  }),
  /** Empty for an open request: the patient chooses the categories. */
  categories: Schema.Array(CategoryId),
  sensitivityScopes: Schema.Array(ClinicianLabel),
  purpose: Purpose,
  requestedDurationDays: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 3650 })),
  createdAt: IsoDateTime,
});
export type AccessRequest = typeof AccessRequest.Type;

/** A patient-signed grant (ADR-0003 §5). Immutable once signed; signed with K_B. */
export const Grant = Schema.Struct({
  type: Schema.Literal("grant"),
  id: GrantId,
  patientRef: Subject,
  grantee: Schema.Struct({ organizationId: OrganizationId, clinicianId: Schema.optionalKey(ClinicianId) }),
  categories: Schema.Array(CategoryId).check(Schema.isMinLength(1)),
  taxonomyVersion: TaxonomyVersion,
  includeSensitive: Schema.Array(ClinicianLabel),
  purpose: Purpose,
  issuedAt: IsoDateTime,
  /** Mandatory: no open-ended grants in Foundation. */
  expiresAt: IsoDateTime,
  replaces: Schema.optionalKey(GrantId),
  sourceRequestId: Schema.optionalKey(RequestId),
});
export type Grant = typeof Grant.Type;

export const Revocation = Schema.Struct({
  type: Schema.Literal("revocation"),
  grantId: GrantId,
  patientRef: Subject,
  issuedAt: IsoDateTime,
});
export type Revocation = typeof Revocation.Type;

/** A decline carries no reason (ADR-0003 §5). */
export const RequestDecline = Schema.Struct({
  type: Schema.Literal("request-decline"),
  requestId: RequestId,
  organizationId: OrganizationId,
  patientRef: Subject,
  issuedAt: IsoDateTime,
});
export type RequestDecline = typeof RequestDecline.Type;

/** Categories held elsewhere, no content, counts or dates (ADR-0003 §3). An empty list withdraws discovery. */
export const DiscoveryManifest = Schema.Struct({
  type: Schema.Literal("discovery-manifest"),
  organizationId: OrganizationId,
  patientRef: Subject,
  taxonomyVersion: TaxonomyVersion,
  categories: Schema.Array(CategoryId),
  issuedAt: IsoDateTime,
});
export type DiscoveryManifest = typeof DiscoveryManifest.Type;

/**
 * A patient restriction on a record, signed with the patient key for the
 * organization that receives it (ADR-0002 §1). Applies to every version of the record.
 */
export const PatientRestriction = Schema.Struct({
  type: Schema.Literal("patient-restriction"),
  id: RestrictionId,
  organizationId: OrganizationId,
  patientRef: Subject,
  recordId: RecordId,
  labels: Schema.Array(SensitivityLabel),
  issuedAt: IsoDateTime,
});
export type PatientRestriction = typeof PatientRestriction.Type;

export const RestrictionLift = Schema.Struct({
  type: Schema.Literal("restriction-lift"),
  restrictionId: RestrictionId,
  organizationId: OrganizationId,
  patientRef: Subject,
  issuedAt: IsoDateTime,
});
export type RestrictionLift = typeof RestrictionLift.Type;

/** A record as delivered from the patient app to a grantee organization (ADR-0003 §6). */
export const DeliveryBundle = Schema.Struct({
  version: RecordVersion,
  /** The authoring organization's link statement binding the record's subject to K_source. */
  sourceLink: SignedSchema(LinkStatement),
  binding: SignedSchema(DeliveryBinding),
  labelAssertions: Schema.Array(SignedSchema(LabelAssertion)).check(Schema.isMaxLength(16)),
  restrictions: Schema.Array(SignedSchema(PatientRestriction)).check(Schema.isMaxLength(16)),
});
export type DeliveryBundle = typeof DeliveryBundle.Type;

/** Everything grant evaluation needs, gathered by the evaluator (ADR-0003 §5). */
export interface EvaluationContext {
  /** The cryptography backend that verifies every signature (ADR-0009 §6). */
  crypto: CryptoShape;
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

export const DENIAL_REASONS = [
  "grant-signature-invalid",
  "grantee-link-invalid",
  "record-signature-invalid",
  "subject-chain-invalid",
  "own-record",
  "grant-expired",
  "grant-revoked",
  "grant-replaced",
  "category-not-granted",
  "sensitivity-not-granted",
  "patient-restricted",
  "version-superseded",
  "version-entered-in-error",
  "record-retracted",
] as const;
export const DenialReason = Schema.Literals(DENIAL_REASONS);
export type DenialReason = typeof DenialReason.Type;

export const PURPOSE_DISPLAY_NAMES: Readonly<Record<PurposeCode, string>> = {
  "continuity-of-care": "Continuity of care",
  referral: "Referral",
  "second-opinion": "Second opinion",
  "medication-review": "Medication review",
  other: "Other",
};

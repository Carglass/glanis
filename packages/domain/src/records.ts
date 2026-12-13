import * as Schema from "effect/Schema";
import { type CryptoShape, hashCanonical, isSignedBy, Signed } from "./crypto";
import {
  ClinicianId,
  Digest,
  IsoDateTime,
  NodeId,
  OrganizationId,
  type PublicKey,
  RecordId,
  Subject,
  VersionId,
} from "./primitives";
import { CategoryId, ClinicianLabel, TaxonomyVersion } from "./taxonomy";

export const Coding = Schema.Struct({
  system: Schema.String.check(Schema.isMaxLength(200)),
  code: Schema.String.check(Schema.isMaxLength(100)),
  display: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
});
export type Coding = typeof Coding.Type;

/** One coded, quantified measurement, such as a blood pressure component. */
export const ObservationComponent = Schema.Struct({
  code: Coding,
  value: Schema.Finite,
  unit: Schema.String.check(Schema.isMaxLength(50)),
});
export type ObservationComponent = typeof ObservationComponent.Type;

/** Local order signed with a visit. Delivery and results belong to the orders workflow. */
export const VisitOrder = Schema.Struct({
  kind: Schema.Literals(["lab", "imaging", "referral", "prescription"]),
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  instructions: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
});
export type VisitOrder = typeof VisitOrder.Type;

/** Clinical content of one record version. Hashed, never edited once signed off. */
export const RecordContent = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  order: Schema.optionalKey(VisitOrder),
  stopReason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(5000))),
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(50_000))),
  code: Schema.optionalKey(Coding),
  /** For `conditions`. */
  clinicalStatus: Schema.optionalKey(Schema.Literals(["active", "resolved", "inactive"])),
  /** Effective date of the clinical fact (ISO date or date-time). */
  effectiveAt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
  /** Structured measurements, e.g. the vital signs of one rooming (`vitals`). */
  components: Schema.optionalKey(Schema.Array(ObservationComponent).check(Schema.isMaxLength(50))),
  /** The encounter this record was signed in, for records published at encounter sign-off. */
  encounterId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
});
export type RecordContent = typeof RecordContent.Type;

export const ClinicianRef = Schema.Struct({
  clinicianId: ClinicianId,
  role: Schema.String.check(Schema.isMaxLength(100)),
});
export type ClinicianRef = typeof ClinicianRef.Type;

/** Provenance of one signed-off record version. */
export const RecordVersionHeader = Schema.Struct({
  type: Schema.Literal("record-version"),
  recordId: RecordId,
  versionId: VersionId,
  previousVersionId: Schema.NullOr(VersionId),
  organizationId: OrganizationId,
  nodeId: NodeId,
  subject: Subject,
  author: ClinicianRef,
  authoredAt: IsoDateTime,
  signedOffAt: IsoDateTime,
  category: CategoryId,
  labels: Schema.Array(ClinicianLabel),
  taxonomyVersion: TaxonomyVersion,
  /** SHA-384 of the canonical content. */
  contentHash: Digest,
});
export type RecordVersionHeader = typeof RecordVersionHeader.Type;

export const RecordVersion = Schema.Struct({
  header: Signed(RecordVersionHeader),
  content: RecordContent,
});
export type RecordVersion = typeof RecordVersion.Type;

export function contentHash(crypto: CryptoShape, content: RecordContent): Digest {
  return hashCanonical(crypto, content);
}

/** The version is signed by its originating organization and its content matches the signed hash. */
export function verifyRecordVersion(
  crypto: CryptoShape,
  version: RecordVersion,
  organizationKey: PublicKey | undefined,
): boolean {
  if (!isSignedBy(crypto, version.header, organizationKey)) return false;
  try {
    return contentHash(crypto, version.content) === version.header.body.contentHash;
  } catch {
    return false;
  }
}

/** Signed by the authoring organization: an older version is out of date. Reveals nothing of the new content. */
export const SupersessionAssertion = Schema.Struct({
  type: Schema.Literal("supersession"),
  organizationId: OrganizationId,
  recordId: RecordId,
  versionId: VersionId,
  issuedAt: IsoDateTime,
});
export type SupersessionAssertion = typeof SupersessionAssertion.Type;

export const StatusAssertion = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("status"),
    status: Schema.Literal("entered-in-error"),
    organizationId: OrganizationId,
    recordId: RecordId,
    versionId: VersionId,
    issuedAt: IsoDateTime,
  }),
  Schema.Struct({
    type: Schema.Literal("status"),
    status: Schema.Literal("retracted-wrong-patient"),
    organizationId: OrganizationId,
    recordId: RecordId,
    issuedAt: IsoDateTime,
  }),
]);
export type StatusAssertion = typeof StatusAssertion.Type;

/** A wrong-patient notice covers a chain, an error notice only one version. */
export const statusKey = (s: StatusAssertion) =>
  JSON.stringify([s.organizationId, s.recordId, s.status === "entered-in-error" ? s.versionId : null]);

/** IDs alone cannot prove receipt. The signed header travels only with its version. */
export const deliveryReceipt = (crypto: CryptoShape, grantId: string, header: RecordVersion["header"]) =>
  hashCanonical(crypto, { grantId, header });

export const disclosureKeys = (h: RecordVersionHeader) => [
  JSON.stringify([h.organizationId, h.recordId, null]),
  JSON.stringify([h.organizationId, h.recordId, h.versionId]),
];

/** A clinician label added after sign-off, without amending the content. */
export const LabelAssertion = Schema.Struct({
  type: Schema.Literal("label-assertion"),
  organizationId: OrganizationId,
  recordId: RecordId,
  versionId: VersionId,
  labels: Schema.Array(ClinicianLabel),
  issuedAt: IsoDateTime,
});
export type LabelAssertion = typeof LabelAssertion.Type;

import * as Schema from "effect/Schema";
import { type CryptoShape, hashCanonical, isSignedBy, Signed } from "./crypto";
import {
  ClinicalDate,
  ClinicianId,
  Digest,
  Identifier,
  IsoDateTime,
  NodeId,
  OrganizationId,
  type PublicKey,
  RecordId,
  Subject,
  VersionId,
} from "./primitives";
import { CategoryId, ClinicianLabel, TaxonomyVersion } from "./taxonomy";
import { Coding } from "./terminology";

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));

/** One coded, quantified measurement, such as a blood pressure component. */
export const ObservationComponent = Schema.Struct({
  code: Coding,
  value: Schema.Finite,
  unit: Schema.String.check(Schema.isMaxLength(50)),
});
export type ObservationComponent = typeof ObservationComponent.Type;

/** A measured amount with a UCUM unit, such as a dose. */
export const Quantity = Schema.Struct({ value: Schema.Finite, unit: Text(50) });
export type Quantity = typeof Quantity.Type;

export const ReferenceRange = Schema.Struct({
  low: Schema.optionalKey(Schema.Finite),
  high: Schema.optionalKey(Schema.Finite),
  /** For ranges that are not a pair of numbers, e.g. "Negative". */
  text: Schema.optionalKey(Text(200)),
});
export type ReferenceRange = typeof ReferenceRange.Type;

export const INTERPRETATIONS = ["normal", "abnormal", "low", "high", "critical-low", "critical-high"] as const;
export const Interpretation = Schema.Literals(INTERPRETATIONS);
export type Interpretation = typeof Interpretation.Type;

/**
 * One laboratory observation in a result. Numeric (`value` with a UCUM `unit`) or coded
 * (`valueCode`), or a short text answer. An observation without `code` is uncoded.
 */
export const LabObservation = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  code: Schema.optionalKey(Coding),
  value: Schema.optionalKey(Schema.Finite),
  unit: Schema.optionalKey(Text(50)),
  valueCode: Schema.optionalKey(Coding),
  valueText: Schema.optionalKey(Text(500)),
  referenceRange: Schema.optionalKey(ReferenceRange),
  interpretation: Schema.optionalKey(Interpretation),
}).check(
  Schema.makeFilter(
    (o) =>
      [o.value, o.valueCode, o.valueText].filter((v) => v !== undefined).length === 1 ||
      "an observation carries exactly one of value, valueCode or valueText",
  ),
);
export type LabObservation = typeof LabObservation.Type;

/** Allergies & intolerances (FHIR AllergyIntolerance). The substance is the record's `code`. */
export const AllergyDetails = Schema.Struct({
  type: Schema.Literals(["allergy", "intolerance"]),
  category: Schema.Literals(["medication", "food", "environment", "biologic"]),
  criticality: Schema.optionalKey(Schema.Literals(["low", "high", "unable-to-assess"])),
  reaction: Schema.optionalKey(Text(1000)),
  severity: Schema.optionalKey(Schema.Literals(["mild", "moderate", "severe"])),
});
export type AllergyDetails = typeof AllergyDetails.Type;

export const Dosage = Schema.Struct({
  dose: Schema.optionalKey(Quantity),
  route: Schema.optionalKey(Coding),
  frequency: Schema.optionalKey(Coding),
  asNeeded: Schema.optionalKey(Schema.Boolean),
  /** Instructions as written for the patient; a prescription's order instructions (up to 2,000). */
  text: Schema.optionalKey(Text(2000)),
});
export type Dosage = typeof Dosage.Type;

/**
 * Medication reconciliation status. `not-taking` stays on the active list, flagged; `stopped`
 * leaves it (and goes with `clinicalStatus: "inactive"`).
 */
export const MEDICATION_STATUSES = ["active", "stopped", "not-taking"] as const;
export const MedicationStatus = Schema.Literals(MEDICATION_STATUSES);
export type MedicationStatus = typeof MedicationStatus.Type;

/** Medications (FHIR MedicationStatement). The medication is the record's `code`. */
export const MedicationDetails = Schema.Struct({
  status: MedicationStatus,
  /** Prescribed by this clinic, reported by the patient, or from an outside prescriber. */
  source: Schema.Literals(["prescribed", "patient-reported", "external"]),
  prescriber: Schema.optionalKey(Text(200)),
  dosage: Schema.optionalKey(Dosage),
  startedAt: Schema.optionalKey(ClinicalDate),
  stoppedAt: Schema.optionalKey(ClinicalDate),
  /** Why the patient is not taking it as prescribed. */
  statusReason: Schema.optionalKey(Text(2000)),
});
export type MedicationDetails = typeof MedicationDetails.Type;

/** Imaging study metadata. The diagnostic report is the record's `text`. */
export const ImagingStudy = Schema.Struct({
  modality: Coding,
  bodySite: Schema.optionalKey(Text(200)),
  /** DICOM Study Instance UID. */
  studyUid: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
  reportStatus: Schema.optionalKey(Schema.Literals(["preliminary", "final", "amended"])),
});
export type ImagingStudy = typeof ImagingStudy.Type;

/** Local order signed with a visit. Delivery and results belong to the orders workflow. */
export const VisitOrder = Schema.Struct({
  /** The tracked laboratory order this refers to; absent for an order written only in the visit note. */
  id: Schema.optionalKey(Identifier),
  kind: Schema.Literals(["lab", "imaging", "referral", "prescription"]),
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  /** The ordered test (LOINC), imaging study or referral (SNOMED CT) or medication; absent for an uncoded order. */
  code: Schema.optionalKey(Coding),
  instructions: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
});
export type VisitOrder = typeof VisitOrder.Type;

/**
 * Clinical content of one record version. Hashed, never edited once signed off. Structured facts sit in
 * their own fields, never folded into `text`. A record in a coded category without `code` is uncoded.
 */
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
  /** For `conditions`: when the problem began and when it resolved. */
  onsetAt: Schema.optionalKey(ClinicalDate),
  resolvedAt: Schema.optionalKey(ClinicalDate),
  /** For `allergies`. */
  allergy: Schema.optionalKey(AllergyDetails),
  /** For `medications`. */
  medication: Schema.optionalKey(MedicationDetails),
  /** For `procedures`: who performed it. The date is `effectiveAt`. */
  performer: Schema.optionalKey(Text(200)),
  /** Structured measurements, e.g. the vital signs of one rooming (`vitals`). */
  components: Schema.optionalKey(Schema.Array(ObservationComponent).check(Schema.isMaxLength(50))),
  /** For `results`: the observations of one report or panel. */
  observations: Schema.optionalKey(Schema.Array(LabObservation).check(Schema.isMaxLength(100))),
  /**
   * For `results`: the external report version this entry interprets. The report keeps its own author; the
   * interpretation is a separate record, signed by the clinician who wrote it.
   */
  interprets: Schema.optionalKey(Schema.Struct({ recordId: RecordId, versionId: VersionId })),
  /** For `imaging`. */
  imaging: Schema.optionalKey(ImagingStudy),
  /** The encounter this record was signed in, for records published at encounter sign-off. */
  encounterId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
});
export type RecordContent = typeof RecordContent.Type;

export const ClinicianRef = Schema.Struct({
  clinicianId: ClinicianId,
  role: Schema.String.check(Schema.isMaxLength(100)),
});
export type ClinicianRef = typeof ClinicianRef.Type;

/**
 * The author of a report the organization received and filed as it came. The organization's signature on such
 * a version vouches for where the report came from. Nobody at the organization wrote, reviewed or signed it.
 */
export const ExternalAuthor = Schema.Struct({
  kind: Schema.Literal("external"),
  /** The laboratory that issued the report. */
  organization: Text(200),
  /** The person the laboratory names as responsible for it. */
  responsible: Schema.optionalKey(Text(200)),
  /** The registered, authenticated connection that delivered it. */
  source: Schema.Struct({ id: Identifier, name: Text(200) }),
  /** The laboratory's own id for the report. */
  reportId: Text(200),
  /**
   * `partial`: the laboratory has more to report. `corrected`: it replaces what it reported before. `cancelled`: it
   * withdrew what it reported before, which this version repeats so that readers still see what was withdrawn.
   */
  status: Schema.Literals(["partial", "final", "corrected", "cancelled"]),
  /** SHA-384 of the canonical report as received, which the organization keeps. */
  reportHash: Digest,
});
export type ExternalAuthor = typeof ExternalAuthor.Type;

export const RecordAuthor = Schema.Union([ClinicianRef, ExternalAuthor]);
export type RecordAuthor = typeof RecordAuthor.Type;

export const isExternalAuthor = (author: RecordAuthor): author is ExternalAuthor => "kind" in author;

/** Provenance of one signed-off record version. */
export const RecordVersionHeader = Schema.Struct({
  type: Schema.Literal("record-version"),
  recordId: RecordId,
  versionId: VersionId,
  previousVersionId: Schema.NullOr(VersionId),
  organizationId: OrganizationId,
  nodeId: NodeId,
  subject: Subject,
  author: RecordAuthor,
  authoredAt: IsoDateTime,
  /** When a clinician signed the version off or, for an external author, when the organization filed it. */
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

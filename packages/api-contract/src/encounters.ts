import {
  AllergyDetails,
  CategoryId,
  ClinicalDate,
  ClinicianId,
  ClinicianLabel,
  Coding,
  Dosage,
  describeDosage,
  formatMeasurement,
  Identifier,
  IsoDate,
  IsoDateTime,
  RecordContent,
  RecordId,
  RecordVersion,
  StatusAssertion,
  Subject,
  type UnitSystem,
  VersionId,
  ExternalAuthor,
  VisitOrder,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import { DomainErrors } from "./errors";
import { CheckInSource, EncounterStatus } from "./scheduling";
import { ChartRecord, Draft, GrantSummary, Patient, ReceivedSummary, RequestSummary } from "./schemas";

/**
 * Clinic day & encounters (docs/intent/clinic-day-and-encounters.md §3–5): rooming, visit
 * documentation, atomic sign-off into longitudinal records, addenda, record corrections and
 * retractions, and the unsigned-encounter tracker.
 *
 * The group carries no middleware here (no import cycle with `api.ts`): `GlanisApi` adds it with
 * `ClinicianAuth`.
 */

export const STAFF_ROLES = ["receptionist", "nurse", "physician", "admin"] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

const content = RecordContent.fields;
const RetractionStatus = Schema.Literals(["entered-in-error", "retracted-wrong-patient"]);

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const NonEmpty = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const defaultEmpty = <S extends Schema.Top>(item: S, max: number) =>
  Schema.Array(item)
    .check(Schema.isMaxLength(max))
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([])));

/** Encounters still waiting for sign-off. */
export const OPEN_ENCOUNTER_STATUSES: readonly EncounterStatus[] = ["arrived", "roomed", "in_progress"];

/** A staff member as shown on an encounter. */
export const StaffRef = Schema.Struct({
  clinicianId: ClinicianId,
  displayName: Schema.String,
  role: Schema.String,
});
export type StaffRef = typeof StaffRef.Type;

/** The most sections a note or template holds. */
export const MAX_NOTE_SECTIONS = 30;

/** Values outside these are refused as typos or unit mix-ups. */
export const VITAL_BOUNDS = {
  systolicMmHg: [40, 300],
  diastolicMmHg: [20, 200],
  heartRateBpm: [20, 300],
  temperatureC: [25, 45],
  respiratoryRate: [2, 80],
  spo2Pct: [50, 100],
  heightCm: [20, 260],
  weightKg: [0.5, 500],
} as const;

const measure = (key: keyof typeof VITAL_BOUNDS) => {
  const [minimum, maximum] = VITAL_BOUNDS[key];
  return Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum, maximum })));
};

/** Vital signs. Every value is optional. */
export const Vitals = Schema.Struct({
  systolicMmHg: measure("systolicMmHg"),
  diastolicMmHg: measure("diastolicMmHg"),
  heartRateBpm: measure("heartRateBpm"),
  temperatureC: measure("temperatureC"),
  respiratoryRate: measure("respiratoryRate"),
  spo2Pct: measure("spo2Pct"),
  heightCm: measure("heightCm"),
  weightKg: measure("weightKg"),
});
export type Vitals = typeof Vitals.Type;

/** Vitals as served: BMI is always computed by the node from height and weight. */
export const VitalsView = Schema.Struct({ ...Vitals.fields, bmi: Schema.NullOr(Schema.Finite) });
export type VitalsView = typeof VitalsView.Type;

/** Body-mass index (kg/m²), rounded to one decimal, or null without both height and weight. */
export function computeBmi(heightCm: number | undefined, weightKg: number | undefined): number | null {
  if (heightCm === undefined || weightKg === undefined || heightCm <= 0) return null;
  const m = heightCm / 100;
  return Math.round((weightKg / (m * m)) * 10) / 10;
}

export const vitalsView = (v: Vitals): VitalsView => ({ ...v, bmi: computeBmi(v.heightCm, v.weightKg) });

export const MedicationReconciliationStatus = Schema.Literals(["taking", "stopped", "not-taking-as-prescribed"]);
export type MedicationReconciliationStatus = typeof MedicationReconciliationStatus.Type;

/** One active medication confirmed during rooming. `recordId` is the medication's longitudinal record. */
export const MedicationReconciliationItem = Schema.Struct({
  recordId: RecordId,
  versionId: VersionId,
  title: NonEmpty(500),
  status: MedicationReconciliationStatus,
  note: Schema.optionalKey(Text(2000)),
});
export type MedicationReconciliationItem = typeof MedicationReconciliationItem.Type;

/** Item sensitivity labels: each published record carries its own, plus the visit-wide ones. */
const ItemLabels = Schema.optionalKey(Schema.Array(ClinicianLabel).check(Schema.isMaxLength(10)));

/** A newly recorded allergy or intolerance. Without `code`, it is recorded as uncoded. */
export const NewAllergy = Schema.Struct({
  title: NonEmpty(500),
  code: Schema.optionalKey(Coding),
  /** Defaults to `allergy`. */
  type: Schema.optionalKey(AllergyDetails.fields.type),
  /** Defaults to `medication`. */
  category: Schema.optionalKey(AllergyDetails.fields.category),
  criticality: AllergyDetails.fields.criticality,
  reaction: Schema.optionalKey(Text(1000)),
  severity: AllergyDetails.fields.severity,
  labels: ItemLabels,
});
export type NewAllergy = typeof NewAllergy.Type;

export const AllergyReview = Schema.Struct({
  /**
   * `no-known-allergies` is an explicit, recorded statement, not the absence of data. `reviewed` means
   * the review was started: it is done once `items` answers every allergy on the chart.
   */
  state: Schema.Literals(["not-reviewed", "reviewed", "no-known-allergies"]),
  items: defaultEmpty(
    Schema.Struct({
      recordId: RecordId,
      versionId: VersionId,
      title: NonEmpty(500),
      status: Schema.Literals(["confirmed", "resolved"]),
    }),
    200,
  ),
  added: defaultEmpty(NewAllergy, 50),
});
export type AllergyReview = typeof AllergyReview.Type;

export const RoomingInput = Schema.Struct({
  chiefComplaint: Text(2000),
  vitals: Vitals,
  medicationReconciliation: defaultEmpty(MedicationReconciliationItem, 200),
  allergyReview: AllergyReview,
});
export type RoomingInput = typeof RoomingInput.Type;

export const RoomingView = Schema.Struct({
  ...RoomingInput.fields,
  medicationReconciliation: Schema.Array(MedicationReconciliationItem),
  vitals: VitalsView,
});
export type RoomingView = typeof RoomingView.Type;

export const EMPTY_ROOMING: RoomingInput = {
  chiefComplaint: "",
  vitals: {},
  medicationReconciliation: [],
  allergyReview: { state: "not-reviewed", items: [], added: [] },
};

// Only `/u` patterns are written into the OpenAPI document.
const SectionKey = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u));

export const NoteSection = Schema.Struct({ key: SectionKey, title: NonEmpty(200), text: Text(20_000) });
export type NoteSection = typeof NoteSection.Type;

export const Diagnosis = Schema.Struct({
  code: Coding,
  title: NonEmpty(500),
  primary: Schema.Boolean,
  /** Publish as a new active problem (`conditions`) at sign-off. */
  addToProblemList: Schema.Boolean,
  /** When the problem began, for the problem list. */
  onsetAt: Schema.optionalKey(ClinicalDate),
  labels: ItemLabels,
});
export type Diagnosis = typeof Diagnosis.Type;

/** A status change to an existing problem: published as its next version at sign-off. */
export const ProblemUpdate = Schema.Struct({
  recordId: RecordId,
  versionId: VersionId,
  clinicalStatus: content.clinicalStatus.schema,
  note: Schema.optionalKey(Text(2000)),
  /** When it resolved; defaults to the visit date when the status becomes `resolved`. */
  resolvedAt: Schema.optionalKey(ClinicalDate),
});
export type ProblemUpdate = typeof ProblemUpdate.Type;

export const MedicationChange = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("start"),
    title: NonEmpty(500),
    /** Without `code`, the medication is recorded as uncoded. */
    code: Schema.optionalKey(Coding),
    /** Instructions for the patient; published as the dosage text, so they share its limit. */
    instructions: Dosage.fields.text,
    dose: Dosage.fields.dose,
    route: Dosage.fields.route,
    frequency: Dosage.fields.frequency,
    asNeeded: Dosage.fields.asNeeded,
    labels: ItemLabels,
  }),
  Schema.Struct({
    action: Schema.Literal("stop"),
    recordId: RecordId,
    versionId: VersionId,
    reason: Schema.optionalKey(Text(2000)),
  }),
]);
export type MedicationChange = typeof MedicationChange.Type;

export const Procedure = Schema.Struct({
  title: NonEmpty(500),
  /** Without `code`, the procedure is recorded as uncoded. */
  code: Schema.optionalKey(Coding),
  performedAt: Schema.optionalKey(ClinicalDate),
  /** Who performed it; defaults to the signing clinician. */
  performer: Schema.optionalKey(Text(200)),
  labels: ItemLabels,
});
export type Procedure = typeof Procedure.Type;

const { id: _trackedOrderId, ...writtenOrder } = VisitOrder.fields;
/**
 * An order written in the note, with its own sensitivity labels; the signed record stores the order without them.
 * Tracked laboratory orders are placed separately and join the signed visit by themselves.
 */
export const DocumentationOrder = Schema.Struct({ ...writtenOrder, labels: ItemLabels });

export const DocumentationInput = Schema.Struct({
  /** Complete set of sources for this plan. Omission keeps the stored sources, even when the text
   * changes or is blank. An empty list clears them. */
  carePlanSourceVersionIds: Schema.optionalKey(Schema.Array(VersionId).check(Schema.isMaxLength(20000))),
  /** New note citations. The node retains existing provenance across saves. */
  sourceVersionIds: Schema.optionalKey(Schema.Array(VersionId).check(Schema.isMaxLength(20000))),
  sourceLabels: Schema.optionalKey(Schema.Array(ClinicianLabel).check(Schema.isMaxLength(10))),
  templateId: Schema.NullOr(Identifier),
  sections: defaultEmpty(NoteSection, MAX_NOTE_SECTIONS),
  diagnoses: defaultEmpty(Diagnosis, 50),
  problemUpdates: defaultEmpty(ProblemUpdate, 100),
  orders: Schema.optionalKey(Schema.Array(DocumentationOrder).check(Schema.isMaxLength(50))),
  medicationChanges: defaultEmpty(MedicationChange, 100),
  procedures: defaultEmpty(Procedure, 50),
  carePlan: Text(20_000).pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  /** Visit-wide sensitivity labels. Each published record also retains category and prior labels. */
  labels: defaultEmpty(ClinicianLabel, 10),
});
export type DocumentationInput = typeof DocumentationInput.Type;

export const DocumentationView = Schema.Struct({
  sourceVersionIds: Schema.optionalKey(Schema.Array(VersionId)),
  sourceLabels: Schema.optionalKey(Schema.Array(ClinicianLabel).check(Schema.isMaxLength(10))),
  templateId: Schema.NullOr(Identifier),
  sections: Schema.Array(NoteSection),
  diagnoses: Schema.Array(Diagnosis),
  problemUpdates: Schema.Array(ProblemUpdate),
  orders: Schema.optionalKey(Schema.Array(DocumentationOrder).check(Schema.isMaxLength(50))),
  medicationChanges: Schema.Array(MedicationChange),
  procedures: Schema.Array(Procedure),
  carePlan: Schema.String,
  labels: Schema.Array(ClinicianLabel),
});
export type DocumentationView = typeof DocumentationView.Type;

export const TemplateSection = Schema.Struct({
  key: SectionKey,
  title: NonEmpty(200),
  /** Sign-off is blocked while a required section is blank. */
  required: Schema.Boolean,
  /** Initial text, may contain smart-text tokens such as `.vitals`. */
  defaultText: Text(5000).pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
});
export type TemplateSection = typeof TemplateSection.Type;

/** A reusable clinical phrase: typing `trigger` (e.g. `.normalexam`) inserts `text`. */
export const Phrase = Schema.Struct({
  trigger: Schema.String.check(Schema.isPattern(/^\.[a-z][a-z0-9-]{0,39}$/u)),
  text: NonEmpty(5000),
});
export type Phrase = typeof Phrase.Type;

export const NoteTemplateInput = Schema.Struct({
  name: NonEmpty(200),
  /** Appointment type name this template is the default for; null for none. Unique per clinic. */
  visitType: Schema.NullOr(NonEmpty(200)),
  sections: Schema.Array(TemplateSection).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_NOTE_SECTIONS)),
  phrases: defaultEmpty(Phrase, 200),
});
export type NoteTemplateInput = typeof NoteTemplateInput.Type;

export const NoteTemplate = Schema.Struct({
  id: Identifier,
  name: Schema.String,
  visitType: Schema.NullOr(Schema.String),
  sections: Schema.Array(TemplateSection),
  phrases: Schema.Array(Phrase),
  builtin: Schema.Boolean,
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type NoteTemplate = typeof NoteTemplate.Type;

export const BUILTIN_SOAP_TEMPLATE_ID = "builtin-soap";

/** Always available; a clinic template with the same id overrides it. */
export const BUILTIN_SOAP_TEMPLATE: NoteTemplate = {
  id: BUILTIN_SOAP_TEMPLATE_ID,
  name: "SOAP note",
  visitType: null,
  sections: [
    { key: "subjective", title: "Subjective", required: true, defaultText: ".cc" },
    { key: "objective", title: "Objective", required: false, defaultText: ".vitals" },
    { key: "assessment", title: "Assessment", required: true, defaultText: "" },
    { key: "plan", title: "Plan", required: true, defaultText: "" },
  ],
  phrases: [
    {
      trigger: ".normalexam",
      text: "General: well-appearing, in no acute distress. Heart: regular rate and rhythm. Lungs: clear to auscultation bilaterally.",
    },
    { trigger: ".rtc", text: "Return to clinic if symptoms worsen or fail to improve." },
  ],
  builtin: true,
  updatedAt: null,
};

export const PatientRef = Schema.Struct({
  subject: Subject,
  displayName: Schema.String,
  birthDate: IsoDate,
  mrn: Schema.String,
});

export const Addendum = Schema.Struct({
  id: Identifier,
  encounterId: Identifier,
  text: Schema.String,
  author: StaffRef,
  createdAt: IsoDateTime,
  recordId: RecordId,
  versionId: VersionId,
});
export type Addendum = typeof Addendum.Type;

export const Encounter = Schema.Struct({
  id: Identifier,
  subject: Subject,
  patient: PatientRef,
  appointmentId: Schema.NullOr(Schema.String),
  visitType: Schema.NullOr(Schema.String),
  source: CheckInSource,
  status: EncounterStatus,
  revision: Revision,
  clinician: Schema.NullOr(StaffRef),
  requiresNoteReset: Schema.optionalKey(Schema.Boolean),
  /** Remove these wrong-patient references from retained rooming edits before recovery. */
  withdrawnRecordIds: Schema.optionalKey(Schema.Array(RecordId)),
  canRemoveWithdrawnPlan: Schema.optionalKey(Schema.Boolean),
  rooming: RoomingView,
  documentation: DocumentationView,
  arrivedAt: IsoDateTime,
  roomedAt: Schema.NullOr(IsoDateTime),
  startedAt: Schema.NullOr(IsoDateTime),
  signedAt: Schema.NullOr(IsoDateTime),
  signedBy: Schema.NullOr(StaffRef),
  cancelledAt: Schema.NullOr(IsoDateTime),
  cancelledBy: Schema.NullOr(StaffRef),
  cancelReason: Schema.NullOr(Schema.String),
  publishedVersionIds: Schema.Array(VersionId),
  addenda: Schema.Array(Addendum),
  updatedAt: IsoDateTime,
});
export type Encounter = typeof Encounter.Type;

/** One encounter in a list: no clinical content. */
export const EncounterSummary = Schema.Struct({
  misfiled: Schema.optionalKey(Schema.Boolean),
  id: Identifier,
  subject: Subject,
  patientName: Schema.String,
  /** `YYYY-MM-DD`, to tell apart patients with one name before opening the visit. Null for admins. */
  birthDate: Schema.NullOr(Schema.String),
  /** Tells apart patients who share even that. Null for admins. */
  mrn: Schema.NullOr(Schema.String),
  status: EncounterStatus,
  clinician: Schema.NullOr(StaffRef),
  visitType: Schema.NullOr(Schema.String),
  appointmentId: Schema.NullOr(Schema.String),
  arrivedAt: IsoDateTime,
  signedAt: Schema.NullOr(IsoDateTime),
  cancelledAt: Schema.NullOr(IsoDateTime),
});
export type EncounterSummary = typeof EncounterSummary.Type;

/** An open, unsigned encounter, oldest first. Carries no clinical content (admins see the tracker). */
export const TrackerRow = Schema.Struct({
  ...EncounterSummary.fields,
  ageSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type TrackerRow = typeof TrackerRow.Type;

export const SignedEncounter = Schema.Struct({ encounter: Encounter, published: Schema.Array(ChartRecord) });
export type SignedEncounter = typeof SignedEncounter.Type;

export const SignValidation = Schema.Struct({ ok: Schema.Boolean, missing: Schema.Array(Schema.String) });
export type SignValidation = typeof SignValidation.Type;

/** The current version of one longitudinal record that is neither superseded nor retracted. */
export const ActiveRecord = Schema.Struct({
  recordId: RecordId,
  versionId: VersionId,
  category: CategoryId,
  title: Schema.String,
  code: Schema.optionalKey(Coding),
  clinicalStatus: content.clinicalStatus,
  text: Schema.optionalKey(Schema.String),
  effectiveAt: Schema.optionalKey(Schema.String),
  onsetAt: content.onsetAt,
  allergy: content.allergy,
  medication: content.medication,
  observations: content.observations,
  imaging: content.imaging,
  /** A result with an observation flagged outside normal. */
  abnormal: Schema.optionalKey(Schema.Boolean),
  /**
   * A result or imaging report the patient does not have yet. It reaches them at their first sync from this time,
   * unless a physician releases it sooner. `null`: once a physician lifts the hold on it.
   */
  releaseAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  labels: Schema.Array(ClinicianLabel),
  signedOffAt: IsoDateTime,
  /** Who reported it, when that was not this clinic. No clinician here wrote or signed it. */
  reportedBy: Schema.optionalKey(ExternalAuthor),
});
export type ActiveRecord = typeof ActiveRecord.Type;

/** Whether a note may quote a result: the patient has it, and its laboratory did not withdraw it. */
export const isQuotable = (r: Pick<ActiveRecord, "releaseAt" | "reportedBy">) =>
  r.releaseAt === undefined && r.reportedBy?.status !== "cancelled";

export const RecordRetraction = Schema.Struct({
  id: Identifier,
  recordId: RecordId,
  versionId: Schema.NullOr(VersionId),
  status: RetractionStatus,
  reason: Schema.String,
  issuedAt: IsoDateTime,
});
export type RecordRetraction = typeof RecordRetraction.Type;

export const ClinicalSummary = Schema.Struct({
  smartVersions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(VersionId))),
  smartLabels: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(ClinicianLabel))),
  subject: Subject,
  /** Active problems (`conditions`). */
  problems: Schema.Array(ActiveRecord),
  /** Active medications. */
  medications: Schema.Array(ActiveRecord),
  /** Active allergies, excluding the No Known Allergies statement. */
  allergies: Schema.Array(ActiveRecord),
  /** The latest allergy statement is No Known Allergies and no allergy is active. */
  noKnownAllergies: Schema.Boolean,
  /**
   * The patient shared allergy records from other organizations that this clinician may read. The lists
   * above leave them out. Set by the `clinicalSummary` endpoint only: a chart lists them in `received`.
   */
  sharedAllergies: Schema.optionalKey(Schema.Boolean),
  latestVitals: Schema.NullOr(Schema.Struct({ vitals: VitalsView, recordedAt: IsoDateTime })),
  /** The most recent laboratory results and imaging reports, newest first. */
  recentResults: Schema.Array(ActiveRecord),
  /** Every entered-in-error and wrong-patient retraction of this patient's records, oldest first. */
  retractions: Schema.Array(RecordRetraction),
});
export type ClinicalSummary = typeof ClinicalSummary.Type;

/**
 * Why an outside result needs a review: it arrived, a corrected version replaced it, or its laboratory withdrew it
 * after it was filed. A withdrawn result stays on the chart until a physician retracts it.
 */
export const ResultReviewReason = Schema.Literals(["reported", "corrected", "cancelled"]);
export type ResultReviewReason = typeof ResultReviewReason.Type;

/** One request for a physician to review an outside result, and who did. */
export const ResultReview = Schema.Struct({
  id: Identifier,
  recordId: RecordId,
  versionId: VersionId,
  orderId: Identifier,
  reason: ResultReviewReason,
  openedAt: IsoDateTime,
  /** Still to be done. False with no `reviewed` when a later review replaced it or the result was retracted. */
  open: Schema.Boolean,
  /** Only for critical work: when it is overdue. */
  dueAt: Schema.NullOr(IsoDateTime),
  /** Whose review it is, while that physician is active. */
  physician: Schema.NullOr(StaffRef),
  /** Open and overdue, or without a physician of its own: it is for every physician of the clinic. */
  escalated: Schema.Boolean,
  reviewed: Schema.NullOr(Schema.Struct({ by: StaffRef, at: IsoDateTime })),
});
export type ResultReview = typeof ResultReview.Type;

/** What a hold keeps from a patient: every new laboratory result of theirs, one order's results, or one result. */
export const ResultHoldTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("patient") }),
  Schema.Struct({ kind: Schema.Literal("order"), orderId: Identifier }),
  Schema.Struct({ kind: Schema.Literal("result"), recordId: RecordId }),
]);
export type ResultHoldTarget = typeof ResultHoldTarget.Type;

/** A physician's decision to keep laboratory results from one patient until someone lifts it. */
export const ResultHold = Schema.Struct({
  id: Identifier,
  target: ResultHoldTarget,
  reason: Schema.String,
  setBy: StaffRef,
  setAt: IsoDateTime,
});
export type ResultHold = typeof ResultHold.Type;

/**
 * Something the clinic still has to do about an outside result. `task`: what a physician asked for when they reviewed
 * it. `contact`: telling a patient about a signed note that their app cannot receive. `outdated-note`: the last note
 * to the patient is about a value the laboratory has since replaced or withdrawn.
 */
export const FollowUpKind = Schema.Literals(["task", "contact", "outdated-note"]);
export type FollowUpKind = typeof FollowUpKind.Type;

/** One attempt to reach the patient. `reached` ends the follow-up. */
export const ContactAttemptInput = Schema.Struct({
  /** Becomes the attempt's id, so a repeated request records it once. */
  submissionId: Schema.String.check(Schema.isUUID()),
  method: Schema.Literals(["phone", "in-person", "letter", "other"]),
  outcome: Schema.Literals(["reached", "message-left", "no-answer"]),
  note: Schema.optionalKey(NonEmpty(1000)),
});
export type ContactAttemptInput = typeof ContactAttemptInput.Type;

/** An open follow-up in the clinic's list, without its clinical content. */
export const FollowUpItem = Schema.Struct({
  id: Identifier,
  kind: FollowUpKind,
  patient: PatientRef,
  /** Null once they can no longer do it. It is then for any colleague. */
  owner: Schema.NullOr(StaffRef),
  /** Only for a task. */
  dueOn: Schema.NullOr(IsoDate),
  openedAt: IsoDateTime,
});
export type FollowUpItem = typeof FollowUpItem.Type;

const { patient: _patient, ...followUpFields } = FollowUpItem.fields;
export const FollowUp = Schema.Struct({
  ...followUpFields,
  /** The record of the outside result. */
  recordId: RecordId,
  /** The record of the note to tell the patient about, or that is out of date. Null for a task. */
  noteRecordId: Schema.NullOr(RecordId),
  /** Only for a task. */
  instructions: Schema.NullOr(Schema.String),
  /** Null if a changed result opened it. */
  openedBy: Schema.NullOr(StaffRef),
  attempts: Schema.Array(
    Schema.Struct({
      id: Identifier,
      method: ContactAttemptInput.fields.method,
      outcome: ContactAttemptInput.fields.outcome,
      note: Schema.NullOr(Schema.String),
      by: StaffRef,
      at: IsoDateTime,
    }),
  ),
  /** `by` is null if a later result or note made it unnecessary. */
  closed: Schema.NullOr(
    Schema.Struct({ by: Schema.NullOr(StaffRef), at: IsoDateTime, note: Schema.NullOr(Schema.String) }),
  ),
});
export type FollowUp = typeof FollowUp.Type;

/** One patient's chart at the clinic. Here, not in `schemas.ts`, because it embeds `ClinicalSummary`. */
export const Chart = Schema.Struct({
  patient: Patient,
  records: Schema.Array(ChartRecord),
  recordStatuses: Schema.Array(StatusAssertion),
  drafts: Schema.Array(Draft),
  received: Schema.Array(ReceivedSummary),
  grants: Schema.Array(GrantSummary),
  manifest: Schema.NullOr(Schema.Struct({ categories: Schema.Array(CategoryId), issuedAt: IsoDateTime })),
  requests: Schema.Array(RequestSummary),
  /** The versions of results and imaging reports not yet sent to the patient. `releaseAt` as in `ActiveRecord`. */
  unreleased: Schema.Array(
    Schema.Struct({ recordId: RecordId, versionId: VersionId, releaseAt: Schema.NullOr(IsoDateTime) }),
  ),
  /** The holds in force on this patient's laboratory results, oldest first. */
  resultHolds: Schema.Array(ResultHold),
  /** Every review of the outside results in `records`, oldest first. */
  resultReviews: Schema.Array(ResultReview),
  /** Every follow-up of the outside results in `records`: what is due soonest, then the oldest. */
  followUps: Schema.Array(FollowUp),
  /** Same as `clinicalSummary`, from the same read as `records`: opening a chart is one request and one audited view. */
  summary: ClinicalSummary,
});
export type Chart = typeof Chart.Type;

export const SaveRoomingInput = Schema.Struct({ expectedRevision: Revision, rooming: RoomingInput });
export const SaveDocumentationInput = Schema.Struct({
  expectedRevision: Revision,
  documentation: DocumentationInput,
});
export const RevisionInput = Schema.Struct({ expectedRevision: Revision });
export const CancelEncounterInput = Schema.Struct({ expectedRevision: Revision, reason: NonEmpty(1000) });
export type CancelEncounterInput = typeof CancelEncounterInput.Type;
export const AddendumInput = Schema.Struct({
  submissionId: Schema.String.check(Schema.isUUID()),
  text: NonEmpty(20_000),
});
export const RecordCorrectionInput = Schema.Struct({
  /** The record's current version; anything else is a stale correction (409). */
  expectedVersionId: VersionId,
  content: RecordContent,
  labels: defaultEmpty(ClinicianLabel, 10),
  reason: NonEmpty(1000),
});
export type RecordCorrectionInput = typeof RecordCorrectionInput.Type;
export const RecordRetractionInput = Schema.Struct({
  status: RetractionStatus,
  /** Required for `entered-in-error` (the version in error); ignored for a wrong-patient retraction. */
  versionId: Schema.optionalKey(VersionId),
  reason: NonEmpty(1000),
});
export type RecordRetractionInput = typeof RecordRetractionInput.Type;

// ── Pure helpers shared by the node and the web app ─────────────────────

export const withoutWrongPatientItems = (rooming: RoomingInput, wrong: ReadonlySet<string>): RoomingInput => ({
  ...rooming,
  medicationReconciliation: rooming.medicationReconciliation.filter((item) => !wrong.has(item.recordId)),
  allergyReview: {
    ...rooming.allergyReview,
    items: rooming.allergyReview.items.filter((item) => !wrong.has(item.recordId)),
  },
});

/** Vitals in a clinic's unit system; stored values stay metric and unrounded. */
export function formatVitals(v: VitalsView, units: UnitSystem = "metric"): string {
  const m = (value: number | undefined, unit: string) =>
    value === undefined ? null : formatMeasurement(value, unit, units);
  const parts = [
    v.systolicMmHg !== undefined && v.diastolicMmHg !== undefined
      ? `BP ${v.systolicMmHg}/${v.diastolicMmHg} mmHg`
      : v.systolicMmHg !== undefined
        ? `Systolic ${v.systolicMmHg} mmHg`
        : v.diastolicMmHg !== undefined
          ? `Diastolic ${v.diastolicMmHg} mmHg`
          : null,
    v.heartRateBpm !== undefined ? `HR ${v.heartRateBpm} bpm` : null,
    v.temperatureC !== undefined ? `Temp ${m(v.temperatureC, "Cel")}` : null,
    v.respiratoryRate !== undefined ? `RR ${v.respiratoryRate}/min` : null,
    v.spo2Pct !== undefined ? `SpO2 ${v.spo2Pct}%` : null,
    v.heightCm !== undefined ? `Height ${m(v.heightCm, "cm")}` : null,
    v.weightKg !== undefined ? `Weight ${m(v.weightKg, "kg")}` : null,
    v.bmi !== null ? `BMI ${v.bmi}` : null,
  ];
  return parts.filter((p): p is string => typeof p === "string").join(", ");
}

const listOf = (records: readonly ActiveRecord[], none: string) =>
  records.length === 0
    ? none
    : records
        .map((r) => {
          const dosage = describeDosage(r);
          return `- ${r.title}${dosage ? ` · ${dosage}` : ""}${r.abnormal ? " (abnormal)" : ""}`;
        })
        .join("\n");

/**
 * Expands smart-text tokens with live patient data: `.cc` (chief complaint), `.vitals`
 * (this visit's vitals, else the latest recorded), `.problems`, `.meds`, `.allergies`, and the
 * template's phrases. Unknown tokens are left as typed.
 */
export function expandSmartText(
  text: string,
  data: {
    readonly summary: ClinicalSummary;
    readonly inherit?: (labels: readonly ClinicianLabel[], versions: readonly VersionId[]) => void;
    readonly rooming?: RoomingView;
    readonly phrases?: readonly Phrase[];
    /** The clinic's unit system for `.vitals`. */
    readonly units?: UnitSystem;
  },
): string {
  const { summary, rooming } = data;
  const visitVitals = rooming && Object.keys(rooming.vitals).some((k) => k !== "bmi") ? rooming.vitals : null;
  const vitals = visitVitals ?? summary.latestVitals?.vitals ?? null;
  const tokens: Record<string, () => string> = {
    ".cc": () => rooming?.chiefComplaint ?? "",
    ".vitals": () => (vitals ? formatVitals(vitals, data.units) : "No vitals recorded."),
    // The note reaches the patient at once, so it leaves out what they do not have yet, and withdrawn values.
    ".results": () => listOf(summary.recentResults.filter(isQuotable), "No recent results."),
    ".problems": () => listOf(summary.problems, "No active problems."),
    ".meds": () => listOf(summary.medications, "No active medications."),
    ".allergies": () =>
      summary.allergies.length > 0
        ? listOf(summary.allergies, "")
        : summary.noKnownAllergies
          ? "No known allergies."
          : "Allergies not documented.",
  };
  for (const p of data.phrases ?? []) tokens[p.trigger] ??= () => p.text;
  return text.replace(/\.[a-z][a-z0-9-]*/g, (token, offset: number, whole: string) => {
    const before = offset > 0 ? whole[offset - 1] : "";
    if (before && /[A-Za-z0-9]/.test(before)) return token;
    const expand = tokens[token];
    if (!expand) return token;
    const labels = summary.smartLabels?.[token];
    const versions = summary.smartVersions?.[token];
    if ((labels?.length || versions?.length) && !(token === ".vitals" && visitVitals))
      data.inherit?.(labels ?? [], versions ?? []);
    return expand();
  });
}

/**
 * What still blocks sign-off: `chief-complaint`, `diagnosis` (at least one coded diagnosis), and
 * `section:<key>` for each blank required template section.
 */
export function signOffBlockers(
  rooming: Pick<RoomingInput, "chiefComplaint">,
  documentation: Pick<DocumentationView, "sections" | "diagnoses">,
  template: Pick<NoteTemplate, "sections"> | null,
): string[] {
  const missing: string[] = [];
  if (rooming.chiefComplaint.trim() === "") missing.push("chief-complaint");
  if (!documentation.diagnoses.some((d) => d.code.code.trim() !== "" && d.code.system.trim() !== "")) {
    missing.push("diagnosis");
  }
  for (const s of template?.sections ?? []) {
    if (!s.required) continue;
    const written = documentation.sections.find((x) => x.key === s.key);
    if (!written || written.text.trim() === "") missing.push(`section:${s.key}`);
  }
  return missing;
}

const encounterParam = { encounterId: Identifier };

export class EncountersApi extends HttpApiGroup.make("encounters")
  .add(
    HttpApiEndpoint.get("tracker", "/encounters/unsigned", {
      success: Schema.Struct({ encounters: Schema.Array(TrackerRow) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("listForPatient", "/patients/:subject/encounters", {
      params: { subject: Subject },
      success: Schema.Struct({ encounters: Schema.Array(EncounterSummary) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("get", "/encounters/:encounterId", {
      params: encounterParam,
      success: Encounter,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("saveRooming", "/encounters/:encounterId/rooming", {
      params: encounterParam,
      payload: SaveRoomingInput,
      success: Encounter,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("completeRooming", "/encounters/:encounterId/rooming/complete", {
      params: encounterParam,
      payload: RevisionInput,
      success: Encounter,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("saveDocumentation", "/encounters/:encounterId/documentation", {
      params: encounterParam,
      payload: SaveDocumentationInput,
      success: Encounter,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("resetDocumentation", "/encounters/:encounterId/documentation/reset", {
      params: encounterParam,
      payload: Schema.Struct({ expectedRevision: Revision, planOnly: Schema.optionalKey(Schema.Boolean) }),
      success: Encounter,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("validate", "/encounters/:encounterId/validation", {
      params: encounterParam,
      success: SignValidation,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("sign", "/encounters/:encounterId/sign", {
      params: encounterParam,
      payload: Schema.Struct({
        expectedRevision: Revision,
        reviewedVersions: Schema.optionalKey(Schema.Array(VersionId)),
      }),
      success: SignedEncounter,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("cancel", "/encounters/:encounterId/cancel", {
      params: encounterParam,
      payload: CancelEncounterInput,
      success: Encounter,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("addAddendum", "/encounters/:encounterId/addenda", {
      params: encounterParam,
      payload: AddendumInput,
      success: Addendum,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("clinicalSummary", "/patients/:subject/clinical-summary", {
      params: { subject: Subject },
      success: ClinicalSummary,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("listTemplates", "/note-templates", {
      success: Schema.Struct({ templates: Schema.Array(NoteTemplate) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.put("putTemplate", "/note-templates/:templateId", {
      params: { templateId: Identifier },
      payload: NoteTemplateInput,
      success: NoteTemplate,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("correctRecord", "/records/:recordId/corrections", {
      params: { recordId: RecordId },
      payload: RecordCorrectionInput,
      success: RecordVersion,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("retractRecord", "/records/:recordId/retractions", {
      params: { recordId: RecordId },
      payload: RecordRetractionInput,
      success: RecordRetraction,
      error: DomainErrors,
    }),
  )
  .add(
    /** A physician releases a held imaging report to the patient now: every held version of the record. */
    HttpApiEndpoint.post("releaseResult", "/records/:recordId/release", {
      params: { recordId: RecordId },
      /** The newest held version the physician reviewed; a version signed since then is refused with 409. */
      payload: Schema.Struct({ expectedVersionId: VersionId }),
      success: Schema.Struct({ released: Schema.Array(VersionId) }),
      error: DomainErrors,
    }),
  )
  .add(
    /** A physician keeps laboratory results from a patient, for a reason the clinic records. */
    HttpApiEndpoint.post("holdResults", "/patients/:subject/result-holds", {
      params: { subject: Subject },
      payload: Schema.Struct({ target: ResultHoldTarget, reason: NonEmpty(1000) }),
      success: ResultHold,
      error: DomainErrors,
    }),
  )
  .add(
    /** Ends a hold and sends the patient what no other hold keeps back. */
    HttpApiEndpoint.post("liftResultHold", "/result-holds/:id/lift", {
      params: { id: Identifier },
      success: Schema.Struct({ released: Schema.Array(VersionId) }),
      error: DomainErrors,
    }),
  ) {}

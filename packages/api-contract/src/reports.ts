import {
  ClinicalDate,
  ClinicianId,
  ClinicianLabel,
  Coding,
  Identifier,
  IsoDate,
  IsoDateTime,
  LabObservation,
  RecordContent,
  RecordId,
  Subject,
  VersionId,
} from "@glanis/domain";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import { ContactAttemptInput, FollowUp, FollowUpItem, PatientRef, ResultReview, StaffRef } from "./encounters";
import { DomainErrors } from "./errors";

const Written = (max: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max), Schema.isPattern(/\S/u));

const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

/**
 * `partial`: more will follow. `corrected`: it replaces what the laboratory reported before. `cancelled`: the
 * laboratory has no result to give. Every version of a report keeps its `reportId` and is issued later than the last.
 */
export const ReportStatus = Schema.Literals(["partial", "final", "corrected", "cancelled"]);
export type ReportStatus = typeof ReportStatus.Type;

/** A laboratory report, as a registered source delivers it. */
export const ExternalReport = Schema.Struct({
  reportId: Name,
  status: ReportStatus,
  /** The number of the clinic's order, as sent or printed. Without it the report is held. */
  orderId: Schema.optionalKey(Name),
  /** Who issued the report, which may not be who delivers it. */
  author: Schema.Struct({ organization: Name, responsible: Schema.optionalKey(Name) }),
  /** The patient as the laboratory knows them. */
  patient: Schema.Struct({ mrn: Name, displayName: Name, birthDate: IsoDate }),
  issuedAt: IsoDateTime,
  /** The sensitive categories the source states, if any. Filing adds those of the order and those the codes suggest. */
  sensitivity: Schema.optionalKey(Schema.Array(ClinicianLabel).check(Schema.isMaxLength(10))),
  result: Schema.Struct({
    title: RecordContent.fields.title,
    code: Coding,
    /** When the specimen was collected. */
    effectiveAt: Schema.optionalKey(ClinicalDate),
    /** Empty only in a `cancelled` report. */
    observations: Schema.Array(LabObservation).check(Schema.isMaxLength(100)),
    text: RecordContent.fields.text,
  }),
});
export type ExternalReport = typeof ExternalReport.Type;

/** Why a report waits for reconciliation instead of being filed. */
export const ReportHoldReason = Schema.Literals([
  /** The source is not registered to report for this laboratory. */
  "unknown-author",
  /** No patient has this record number and birth date. */
  "patient-not-matched",
  /** That patient has another name. Case, accents, punctuation and the order of its parts do not count. */
  "patient-name-differs",
  /** It names no order, or not one placed for this patient and this test and sent to this laboratory. */
  "order-not-matched",
  "order-cancelled",
  /** The order's visit was cancelled or retracted. */
  "order-flagged",
  /** The order already has a complete report with another id. */
  "order-already-resulted",
  /** The source delivered this report before, and this version does not clearly replace the one on the chart. */
  "report-changed",
  /** It corrects a report that never arrived. */
  "earlier-report-missing",
  /** The laboratory has no result to give. */
  "cancelled-by-laboratory",
  /** It was filed, and a physician has since retracted that entry. */
  "filing-withdrawn",
]);
export type ReportHoldReason = typeof ReportHoldReason.Type;

/** A held report without its patient or clinical content. */
export const HeldReport = Schema.Struct({
  id: Identifier,
  sourceName: Schema.String,
  authorOrganization: Schema.String,
  reportId: Schema.String,
  status: ReportStatus,
  /** The order the report was last filed for, or else the number it names, which may be no order of the clinic. */
  orderId: Schema.NullOr(Schema.String),
  /** Who chases that order. Without one, the report is for any physician of the clinic. */
  owner: Schema.NullOr(StaffRef),
  receivedAt: IsoDateTime,
  /** Only if the laboratory reported a critical value: when it is overdue. Any physician may resolve it before. */
  dueAt: Schema.NullOr(IsoDateTime),
  reasons: Schema.Array(ReportHoldReason),
});
export type HeldReport = typeof HeldReport.Type;

/** A held report exactly as the laboratory sent it, for the physician who resolves it. */
export const HeldReportDetail = Schema.Struct({ ...HeldReport.fields, report: ExternalReport });
export type HeldReportDetail = typeof HeldReportDetail.Type;

/** Why the physician decided so. Kept in the clinic's audit log. */
const DecisionNote = Written(1000);

/** The physician names the patient as well as the order, so a mistaken order number is refused. */
export const ReportAttachment = Schema.Struct({ subject: Subject, orderId: Identifier, note: DecisionNote });
export type ReportAttachment = typeof ReportAttachment.Type;

/** An outside connection that may deliver reports, and the laboratories it reports for. */
export const ReportSourceInput = Schema.Struct({
  name: Name,
  authors: Schema.Array(Name).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
});
export type ReportSourceInput = typeof ReportSourceInput.Type;
export const ReportSource = Schema.Struct({
  id: Identifier,
  ...ReportSourceInput.fields,
  revokedAt: Schema.NullOr(IsoDateTime),
});
export type ReportSource = typeof ReportSource.Type;

/** An outside result that waits for a physician's review. */
export const UnreviewedResult = Schema.Struct({ ...ResultReview.fields, patient: PatientRef });
export type UnreviewedResult = typeof UnreviewedResult.Type;

/** What a physician does about a result in the same step as acknowledging it. */
export const ResultAcknowledgement = Schema.Struct({
  followUp: Schema.optionalKey(
    Schema.Struct({
      /** An active nurse or physician of the clinic. */
      ownerId: ClinicianId,
      instructions: Written(1000),
      dueOn: IsoDate,
    }),
  ),
  /** A note to the patient, signed by the physician. It reaches their app under the same holds as the result. */
  note: Schema.optionalKey(
    Schema.Struct({
      text: Written(5000),
      /** Who tells a patient whose app cannot receive the note. Defaults to the physician. */
      contactOwnerId: Schema.optionalKey(ClinicianId),
    }),
  ),
});
export type ResultAcknowledgement = typeof ResultAcknowledgement.Type;

/** What a partner's connection calls, with its own credential. */
export class ReportIntakeApi extends HttpApiGroup.make("reportIntake").add(
  HttpApiEndpoint.post("deliver", "/report-deliveries", {
    payload: ExternalReport,
    // The same answer whether the report was filed or held: a partner learns nothing about the clinic's patients.
    success: Schema.Struct({ id: Identifier, receivedAt: IsoDateTime }),
    error: DomainErrors,
  }),
) {}

export class ReportsApi extends HttpApiGroup.make("reports")
  .add(
    HttpApiEndpoint.get("held", "/reports/held", {
      success: Schema.Struct({ reports: Schema.Array(HeldReport) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("heldReport", "/reports/held/:id", {
      params: { id: Identifier },
      success: HeldReportDetail,
      error: DomainErrors,
    }),
  )
  .add(
    // Files the report, still under the laboratory's name, on the chart of the patient the physician names.
    HttpApiEndpoint.post("attachHeld", "/reports/held/:id/attach", {
      params: { id: Identifier },
      payload: ReportAttachment,
      success: Schema.Struct({ recordId: RecordId, versionId: VersionId }),
      error: DomainErrors,
    }),
  )
  .add(
    // Takes the report off the queue without filing it. The clinic keeps it as received.
    HttpApiEndpoint.post("rejectHeld", "/reports/held/:id/reject", {
      params: { id: Identifier },
      payload: Schema.Struct({ note: DecisionNote }),
      success: Schema.Struct({ id: Identifier }),
      error: DomainErrors,
    }),
  )
  .add(
    // Whatever is due soonest comes first, then the oldest.
    HttpApiEndpoint.get("unreviewed", "/result-reviews", {
      success: Schema.Struct({ results: Schema.Array(UnreviewedResult) }),
      error: DomainErrors,
    }),
  )
  .add(
    // Closes one review. If the result changed since, that opened another one and this is refused with 409.
    // Repeating the same request changes nothing, so a lost answer never sends a note twice.
    HttpApiEndpoint.post("acknowledge", "/result-reviews/:id/acknowledge", {
      params: { id: Identifier },
      payload: ResultAcknowledgement,
      success: ResultReview,
      error: DomainErrors,
    }),
  )
  .add(
    // Whatever is due soonest comes first, then the oldest.
    HttpApiEndpoint.get("followUps", "/follow-ups", {
      success: Schema.Struct({ followUps: Schema.Array(FollowUpItem) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("recordContact", "/follow-ups/:id/attempts", {
      params: { id: Identifier },
      payload: ContactAttemptInput,
      success: FollowUp,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("closeFollowUp", "/follow-ups/:id/close", {
      params: { id: Identifier },
      /** What was done, or why nothing more is needed. */
      payload: Schema.Struct({ note: Written(1000) }),
      success: FollowUp,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.get("sources", "/report-sources", {
      success: Schema.Struct({ sources: Schema.Array(ReportSource) }),
      error: DomainErrors,
    }),
  )
  .add(
    // The credential is returned once; the node keeps only its hash.
    HttpApiEndpoint.post("addSource", "/report-sources", {
      payload: ReportSourceInput,
      success: Schema.Struct({ source: ReportSource, token: Schema.String }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("revokeSource", "/report-sources/:sourceId/revoke", {
      params: { sourceId: Identifier },
      success: ReportSource,
      error: DomainErrors,
    }),
  ) {}

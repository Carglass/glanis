import {
  ClinicalDate,
  ClinicianLabel,
  Coding,
  Identifier,
  IsoDate,
  IsoDateTime,
  LabObservation,
  RecordContent,
} from "@glanis/domain";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import { DomainErrors } from "./errors";

const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

/** A final laboratory report, as a registered source delivers it. */
export const ExternalReport = Schema.Struct({
  reportId: Name,
  status: Schema.Literal("final"),
  /** Who issued the report, which may not be who delivers it. */
  author: Schema.Struct({ organization: Name, responsible: Schema.optionalKey(Name) }),
  /** The patient as the laboratory knows them. */
  patient: Schema.Struct({ mrn: Name, displayName: Name, birthDate: IsoDate }),
  issuedAt: IsoDateTime,
  /** The sensitive categories the source states, empty for none. A report that leaves this out is held. */
  sensitivity: Schema.optionalKey(Schema.Array(ClinicianLabel).check(Schema.isMaxLength(10))),
  result: Schema.Struct({
    title: RecordContent.fields.title,
    code: Coding,
    /** When the specimen was collected. */
    effectiveAt: Schema.optionalKey(ClinicalDate),
    observations: Schema.Array(LabObservation).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    text: RecordContent.fields.text,
  }),
});
export type ExternalReport = typeof ExternalReport.Type;

/** Why a report waits for reconciliation instead of being filed. */
export const ReportHoldReason = Schema.Literals([
  /** The source is not registered to report for this laboratory. */
  "unknown-author",
  /** No patient has this record number, birth date and name. */
  "patient-not-matched",
  "sensitivity-not-stated",
  /** The report's codes suggest a sensitivity label the source did not state. */
  "sensitivity-disputed",
  /** The source already delivered other content under this laboratory's report id. */
  "report-changed",
]);
export type ReportHoldReason = typeof ReportHoldReason.Type;

/** A held report without its patient or clinical content. */
export const HeldReport = Schema.Struct({
  id: Identifier,
  sourceName: Schema.String,
  authorOrganization: Schema.String,
  reportId: Schema.String,
  receivedAt: IsoDateTime,
  reasons: Schema.Array(ReportHoldReason),
});
export type HeldReport = typeof HeldReport.Type;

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

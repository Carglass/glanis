import { ClinicianId, ClinicianLabel, Coding, Identifier, IsoDate, IsoDateTime } from "@glanis/domain";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as Schema from "effect/Schema";
import { PatientRef, StaffRef } from "./encounters";
import { DomainErrors } from "./errors";

/**
 * Laboratory orders (docs/roadmap.md, step 1): each has its own identity, visit diagnosis, owner and expected
 * return. What the clinic decided (`status`), what the laboratory confirmed (`delivery`, `cancellation`) and what
 * needs a person's decision (`flag`) are separate facts.
 */

const NonBlank = (max: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max), Schema.isPattern(/\S/u));

/**
 * The clinic's side of the order. `resulted`: a complete report is on the chart; a partial one leaves it `placed`.
 * `reviewed`: a physician has acknowledged every report on it. A later version of one makes it `resulted` again.
 */
export const LabOrderStatus = Schema.Literals(["draft", "placed", "resulted", "reviewed", "cancelled"]);
export type LabOrderStatus = typeof LabOrderStatus.Type;

/** `sent` has no answer yet. `failed` does not prove that the laboratory received nothing. */
export const LabOrderDeliveryStatus = Schema.Literals(["sent", "acknowledged", "failed"]);
export type LabOrderDeliveryStatus = typeof LabOrderDeliveryStatus.Type;

/** Until the laboratory acknowledges a cancellation, the test may still be run. */
export const LabOrderCancellationStatus = Schema.Literals(["pending", "acknowledged"]);
export type LabOrderCancellationStatus = typeof LabOrderCancellationStatus.Type;

/**
 * Why someone must settle an order with the laboratory. The flag never changes the order's own status.
 * `requisition-issued`: the order was cancelled, but its printed requisition may still reach a laboratory.
 */
export const LabOrderFlag = Schema.Literals([
  "visit-cancelled",
  "entered-in-error",
  "retracted-wrong-patient",
  "requisition-issued",
]);
export type LabOrderFlag = typeof LabOrderFlag.Type;

/** What the laboratory said about a flagged order. */
export const LabOrderOutcome = Schema.Literals(["not-received", "will-not-run", "will-run", "already-run"]);
export type LabOrderOutcome = typeof LabOrderOutcome.Type;

/** A physician's record that a flag was settled with the laboratory. */
export const LabOrderReconciliation = Schema.Struct({
  by: StaffRef,
  at: IsoDateTime,
  outcome: LabOrderOutcome,
  /** Also null when a note is withheld because the order was another patient's. */
  note: Schema.NullOr(Schema.String),
});
export type LabOrderReconciliation = typeof LabOrderReconciliation.Type;

const transmission = <S extends Schema.Top>(status: S) =>
  Schema.Struct({
    status,
    attempts: Schema.Int,
    at: Schema.NullOr(IsoDateTime),
    /** Why the last attempt failed. */
    error: Schema.NullOr(Schema.String),
  });

/** Where an order stands, without its clinical content. */
export const LabOrderTracking = Schema.Struct({
  /** Also the order's number at the laboratory. */
  id: Identifier,
  /** Null once the visit was retracted as another patient's, like `patient`. */
  encounterId: Schema.NullOr(Identifier),
  patient: Schema.NullOr(PatientRef),
  status: LabOrderStatus,
  /** Who chases the result. */
  owner: StaffRef,
  /** When the result is expected back. */
  expectedBy: IsoDate,
  placedAt: Schema.NullOr(IsoDateTime),
  destination: Schema.NullOr(Schema.String),
  /** Null until the order is first sent. */
  delivery: Schema.NullOr(transmission(LabOrderDeliveryStatus)),
  /** Null unless an order that may have reached the laboratory was cancelled. */
  cancellation: Schema.NullOr(transmission(LabOrderCancellationStatus)),
  /** When a requisition was last issued. */
  requisitionIssuedAt: Schema.NullOr(IsoDateTime),
  /** Open until it has a `reconciliation`. */
  flag: Schema.NullOr(
    Schema.Struct({
      reason: LabOrderFlag,
      since: IsoDateTime,
      reconciliation: Schema.NullOr(LabOrderReconciliation),
    }),
  ),
});
export type LabOrderTracking = typeof LabOrderTracking.Type;

export const LabOrderDiagnosis = Schema.Struct({ code: Coding, title: Schema.String });
export type LabOrderDiagnosis = typeof LabOrderDiagnosis.Type;

export const LabOrder = Schema.Struct({
  ...LabOrderTracking.fields,
  title: Schema.String,
  code: Coding,
  instructions: Schema.String,
  diagnoses: Schema.Array(LabOrderDiagnosis),
  labels: Schema.Array(ClinicianLabel),
  draftedBy: StaffRef,
  authorizedBy: Schema.NullOr(StaffRef),
  cancelReason: Schema.NullOr(Schema.String),
  /** The visit was signed and its record refers to this order. */
  signed: Schema.Boolean,
});
export type LabOrder = typeof LabOrder.Type;

/** What Glanis knows for a printed requisition. The document adds blanks for what it does not store. */
export const LabRequisition = Schema.Struct({
  orderId: Identifier,
  issuedAt: IsoDateTime,
  clinic: Schema.String,
  /** The laboratory the order was sent to, if it was sent. */
  laboratory: Schema.NullOr(Schema.String),
  patient: Schema.Struct({ displayName: Schema.String, birthDate: IsoDate, mrn: Schema.String }),
  test: Schema.Struct({ title: Schema.String, code: Coding }),
  instructions: Schema.String,
  diagnoses: Schema.Array(LabOrderDiagnosis),
  labels: Schema.Array(ClinicianLabel),
  authorizedBy: Schema.String,
  authorizedAt: IsoDateTime,
  owner: Schema.String,
  expectedBy: IsoDate,
});
export type LabRequisition = typeof LabRequisition.Type;

export const LabOrderReconciliationInput = Schema.Struct({
  /** The flag's `since`: settling one flag never closes a later one. */
  flaggedAt: IsoDateTime,
  outcome: LabOrderOutcome,
  note: Schema.optionalKey(NonBlank(1000)),
});
export type LabOrderReconciliationInput = typeof LabOrderReconciliationInput.Type;

export const LabOrderInput = Schema.Struct({
  /** Becomes the order's id, so a repeated request drafts it once. */
  submissionId: Schema.String.check(Schema.isUUID()),
  title: NonBlank(500),
  /** The ordered test. An uncoded test stays a plain order in the visit note. */
  code: Schema.Struct({ ...Coding.fields, system: NonBlank(200), code: NonBlank(100) }),
  instructions: NonBlank(2000),
  /** Codes of diagnoses on the visit that the test is for. */
  diagnoses: Schema.Array(Coding).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
  /** Defaults to whoever drafts the order. */
  ownerId: Schema.optionalKey(ClinicianId),
  expectedBy: IsoDate,
  /** Added to the labels of its diagnoses and of the visit. */
  labels: Schema.optionalKey(Schema.Array(ClinicianLabel).check(Schema.isMaxLength(10))),
});
export type LabOrderInput = typeof LabOrderInput.Type;

const orderParam = { orderId: Identifier };
const visitParam = { encounterId: Identifier };

export class LabOrdersApi extends HttpApiGroup.make("labOrders")
  .add(
    HttpApiEndpoint.get("listForVisit", "/encounters/:encounterId/lab-orders", {
      params: visitParam,
      success: Schema.Struct({ orders: Schema.Array(LabOrder) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("draft", "/encounters/:encounterId/lab-orders", {
      params: visitParam,
      payload: LabOrderInput,
      success: LabOrder,
      error: DomainErrors,
    }),
  )
  .add(
    // Every order that still needs someone, soonest expected return first.
    HttpApiEndpoint.get("outstanding", "/lab-orders/outstanding", {
      success: Schema.Struct({ orders: Schema.Array(LabOrderTracking) }),
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("authorize", "/lab-orders/:orderId/authorize", {
      params: orderParam,
      success: LabOrder,
      error: DomainErrors,
    }),
  )
  .add(
    // Sends what the laboratory has not acknowledged yet: the order or, once cancelled, its cancellation.
    HttpApiEndpoint.post("send", "/lab-orders/:orderId/send", {
      params: orderParam,
      success: LabOrderTracking,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("cancel", "/lab-orders/:orderId/cancel", {
      params: orderParam,
      payload: Schema.Struct({ reason: NonBlank(1000) }),
      success: LabOrderTracking,
      error: DomainErrors,
    }),
  )
  .add(
    HttpApiEndpoint.post("issueRequisition", "/lab-orders/:orderId/requisition", {
      params: orderParam,
      success: LabRequisition,
      error: DomainErrors,
    }),
  )
  .add(
    // Closes the order's flag. It changes neither the order nor a pending cancellation.
    HttpApiEndpoint.post("reconcile", "/lab-orders/:orderId/reconcile", {
      params: orderParam,
      payload: LabOrderReconciliationInput,
      success: LabOrderTracking,
      error: DomainErrors,
    }),
  ) {}

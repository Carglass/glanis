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

/** The clinic's side of the order. `resulted` and `reviewed` belong to the results workflow; nothing sets them yet. */
export const LabOrderStatus = Schema.Literals(["draft", "placed", "resulted", "reviewed", "cancelled"]);
export type LabOrderStatus = typeof LabOrderStatus.Type;

/** `sent` has no answer yet. `failed` does not prove that the laboratory received nothing. */
export const LabOrderDeliveryStatus = Schema.Literals(["sent", "acknowledged", "failed"]);
export type LabOrderDeliveryStatus = typeof LabOrderDeliveryStatus.Type;

/** Until the laboratory acknowledges a cancellation, the test may still be run. */
export const LabOrderCancellationStatus = Schema.Literals(["pending", "acknowledged"]);
export type LabOrderCancellationStatus = typeof LabOrderCancellationStatus.Type;

/** Why someone must settle an order with the laboratory. The flag never changes the order's own status. */
export const LabOrderFlag = Schema.Literals(["visit-cancelled", "entered-in-error", "retracted-wrong-patient"]);
export type LabOrderFlag = typeof LabOrderFlag.Type;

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
  flag: Schema.NullOr(Schema.Struct({ reason: LabOrderFlag, since: IsoDateTime })),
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
  ) {}

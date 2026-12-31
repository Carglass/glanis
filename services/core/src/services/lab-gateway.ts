import { LabOrderDiagnosis } from "@glanis/api-contract";
import { Coding, ClinicianLabel, IsoDate, IsoDateTime } from "@glanis/domain";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** What a laboratory is told about an order. */
export const LabOrderMessage = Schema.Struct({
  orderId: Schema.String,
  clinic: Schema.Struct({ id: Schema.String, name: Schema.String }),
  patient: Schema.Struct({ mrn: Schema.String, displayName: Schema.String, birthDate: IsoDate }),
  test: Schema.Struct({ title: Schema.String, code: Coding }),
  instructions: Schema.String,
  diagnoses: Schema.Array(LabOrderDiagnosis),
  sensitivity: Schema.Array(ClinicianLabel),
  authorizedBy: Schema.String,
  authorizedAt: IsoDateTime,
});
export type LabOrderMessage = typeof LabOrderMessage.Type;

/** The laboratory refused, or gave no usable answer. Staff read `message`, so keep patient data out of it. */
export class LabGatewayError extends Data.TaggedError("LabGatewayError")<{ readonly message: string }> {}

/**
 * The connection to an outside laboratory. Success means the laboratory acknowledged the message. A clinic's id and
 * its `orderId` together identify an order: two clinics may use the same `orderId`. The laboratory must treat a repeat
 * as the same order, and must never run an order whose cancellation it acknowledged, even if the order arrives later.
 * An implementation bounds its own waiting time.
 */
export interface LabGatewayShape {
  /** The laboratory's name, as shown to staff. */
  readonly destination: string;
  readonly place: (order: LabOrderMessage) => Effect.Effect<void, LabGatewayError>;
  readonly cancel: (order: {
    readonly orderId: string;
    readonly clinicId: string;
  }) => Effect.Effect<void, LabGatewayError>;
}

/** No laboratory is connected unless the node is configured with one; without it nothing is sent. */
export const LabGateway = Context.Reference<LabGatewayShape | undefined>("glanis/LabGateway", {
  defaultValue: () => undefined,
});

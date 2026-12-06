import {
  AccessRequest,
  AuditCheckpoint,
  AuditEvent,
  CategoryId,
  ClinicianLabel,
  DeliveryBinding,
  DeliveryBundle,
  DiscoveryManifest,
  Grant,
  LabelAssertion,
  LinkStatement,
  PatientRestriction,
  Purpose,
  RecordContent,
  RecordVersion,
  RecordVersionHeader,
  RequestDecline,
  Revocation,
  SensitivityLabel,
  Signature,
  Signed,
} from "@glanis/domain";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { z } from "zod";

/**
 * Wire schemas. Domain objects are validated by the domain's Effect Schemas
 * (one source of truth for shapes, limits and branded identifiers); the route
 * table stays on Zod until the API moves to `HttpApi` (ADR-0008 §4, Phase 2).
 * Members the schema does not declare are rejected, never silently dropped:
 * dropping them would change what a signature covers.
 */
export function fromSchema<S extends Schema.Codec<unknown, unknown, never, never>>(
  schema: S,
): z.ZodType<S["Type"], S["Type"]> {
  const decode = Schema.decodeUnknownExit(schema, { onExcessProperty: "error" });
  return z.custom<S["Type"]>().superRefine((value, ctx) => {
    const result = decode(value);
    if (Exit.isFailure(result)) ctx.addIssue({ code: "custom", message: String(result.cause) });
  });
}

export const categoryId = fromSchema(CategoryId);
export const clinicianLabel = fromSchema(ClinicianLabel);
export const sensitivityLabel = fromSchema(SensitivityLabel);
export const signature = fromSchema(Signature);
export const purpose = fromSchema(Purpose);
export const recordContent = fromSchema(RecordContent);
export const recordVersionHeader = fromSchema(RecordVersionHeader);
export const recordVersion = fromSchema(RecordVersion);
export const linkStatement = fromSchema(LinkStatement);
export const deliveryBinding = fromSchema(DeliveryBinding);
export const accessRequest = fromSchema(AccessRequest);
export const grant = fromSchema(Grant);
export const revocation = fromSchema(Revocation);
export const requestDecline = fromSchema(RequestDecline);
export const discoveryManifest = fromSchema(DiscoveryManifest);
export const labelAssertion = fromSchema(LabelAssertion);
export const patientRestriction = fromSchema(PatientRestriction);
export const deliveryBundle = fromSchema(DeliveryBundle);
export const auditEvent = fromSchema(AuditEvent);
export const auditCheckpoint = fromSchema(AuditCheckpoint);

export const signedLinkStatement = fromSchema(Signed(LinkStatement));
export const signedAccessRequest = fromSchema(Signed(AccessRequest));
export const signedGrant = fromSchema(Signed(Grant));
export const signedRevocation = fromSchema(Signed(Revocation));
export const signedRequestDecline = fromSchema(Signed(RequestDecline));
export const signedDiscoveryManifest = fromSchema(Signed(DiscoveryManifest));
export const signedAuditCheckpoint = fromSchema(Signed(AuditCheckpoint));

export const consentAck = z.object({
  objectType: z.enum(["grant", "revocation", "decline", "manifest"]),
  id: z.string().min(1).max(200),
  appliedAt: z.iso.datetime({ offset: true }),
});

/** One entry of a patient's change feed (ADR-0002 §3). */
export const feedEntry = z.discriminatedUnion("kind", [
  z.object({ seq: z.number().int().positive(), kind: z.literal("record-version"), payload: recordVersion }),
  z.object({ seq: z.number().int().positive(), kind: z.literal("access-request"), payload: signedAccessRequest }),
  z.object({ seq: z.number().int().positive(), kind: z.literal("consent-ack"), payload: consentAck }),
  z.object({ seq: z.number().int().positive(), kind: z.literal("audit-event"), payload: auditEvent }),
]);
export type FeedEntry = z.infer<typeof feedEntry>;
export type ConsentAck = z.infer<typeof consentAck>;

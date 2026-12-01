import {
  type AccessRequest,
  AUDIT_EVENT_TYPES,
  type AuditCheckpoint,
  type AuditEvent,
  CATEGORY_IDS,
  CLINICIAN_LABELS,
  type DeliveryBinding,
  type DeliveryBundle,
  type DiscoveryManifest,
  type Grant,
  type LabelAssertion,
  type LinkStatement,
  type PatientRestriction,
  PURPOSE_CODES,
  type RecordContent,
  type RecordVersion,
  type RecordVersionHeader,
  type RequestDecline,
  type Revocation,
  SENSITIVITY_LABELS,
  type Signed,
  type Typed,
} from "@glanis/domain";
import { z } from "zod";

/** Wire schemas for the domain objects. Each is checked against its domain type at compile time. */

const hex = z.string().regex(/^[0-9a-f]+$/);
const isoDateTime = z.iso.datetime({ offset: true });
const id = z.string().min(1).max(200);

export const categoryId = z.enum(CATEGORY_IDS);
export const clinicianLabel = z.enum(CLINICIAN_LABELS);
export const sensitivityLabel = z
  .enum(SENSITIVITY_LABELS as [string, ...string[]])
  .transform((l) => l as (typeof SENSITIVITY_LABELS)[number]);

export const signature = z.object({ keyId: hex.length(64), sig: hex.length(128) });

export function signed<T extends Typed>(body: z.ZodType<T>): z.ZodType<Signed<T>> {
  return z.object({ body, signatures: z.array(signature).min(1).max(4) }) as unknown as z.ZodType<Signed<T>>;
}

export const coding = z.object({
  system: z.string().max(200),
  code: z.string().max(100),
  display: z.string().max(500).optional(),
});

export const recordContent: z.ZodType<RecordContent> = z.object({
  title: z.string().min(1).max(500),
  text: z.string().max(50_000).optional(),
  code: coding.optional(),
  clinicalStatus: z.enum(["active", "resolved", "inactive"]).optional(),
  effectiveAt: z.string().max(40).optional(),
});

export const recordVersionHeader: z.ZodType<RecordVersionHeader> = z.object({
  type: z.literal("record-version"),
  recordId: id,
  versionId: id,
  previousVersionId: id.nullable(),
  organizationId: id,
  nodeId: id,
  subject: id,
  author: z.object({ clinicianId: id, role: z.string().max(100) }),
  authoredAt: isoDateTime,
  signedOffAt: isoDateTime,
  category: categoryId,
  labels: z.array(clinicianLabel),
  taxonomyVersion: z.string(),
  contentHash: hex.length(64),
});

export const recordVersion: z.ZodType<RecordVersion> = z.object({
  header: signed(recordVersionHeader),
  content: recordContent,
});

export const linkStatement: z.ZodType<LinkStatement> = z.object({
  type: z.literal("link-statement"),
  organizationId: id,
  subject: id,
  patientKey: hex.length(64),
  issuedAt: isoDateTime,
});

const bindingParty = z.object({ organizationId: id, subject: id, patientKey: hex.length(64) });
export const deliveryBinding: z.ZodType<DeliveryBinding> = z.object({
  type: z.literal("delivery-binding"),
  source: bindingParty,
  target: bindingParty,
  issuedAt: isoDateTime,
});

export const purpose = z.object({ code: z.enum(PURPOSE_CODES), text: z.string().max(2000) });

export const accessRequest: z.ZodType<AccessRequest> = z.object({
  type: z.literal("access-request"),
  id,
  organizationId: id,
  patientRef: id,
  requester: z.object({ clinicianId: id, displayName: z.string().max(200), role: z.string().max(100) }),
  categories: z.array(categoryId),
  sensitivityScopes: z.array(clinicianLabel),
  purpose,
  requestedDurationDays: z.number().int().min(1).max(3650),
  createdAt: isoDateTime,
});

export const grant: z.ZodType<Grant> = z.object({
  type: z.literal("grant"),
  id,
  patientRef: id,
  grantee: z.object({ organizationId: id, clinicianId: id.optional() }),
  categories: z.array(categoryId).min(1),
  taxonomyVersion: z.string(),
  includeSensitive: z.array(clinicianLabel),
  purpose,
  issuedAt: isoDateTime,
  expiresAt: isoDateTime,
  replaces: id.optional(),
  sourceRequestId: id.optional(),
});

export const revocation: z.ZodType<Revocation> = z.object({
  type: z.literal("revocation"),
  grantId: id,
  patientRef: id,
  issuedAt: isoDateTime,
});

export const requestDecline: z.ZodType<RequestDecline> = z.object({
  type: z.literal("request-decline"),
  requestId: id,
  organizationId: id,
  patientRef: id,
  issuedAt: isoDateTime,
});

export const discoveryManifest: z.ZodType<DiscoveryManifest> = z.object({
  type: z.literal("discovery-manifest"),
  organizationId: id,
  patientRef: id,
  taxonomyVersion: z.string(),
  categories: z.array(categoryId),
  issuedAt: isoDateTime,
});

export const labelAssertion: z.ZodType<LabelAssertion> = z.object({
  type: z.literal("label-assertion"),
  organizationId: id,
  recordId: id,
  versionId: id,
  labels: z.array(clinicianLabel),
  issuedAt: isoDateTime,
});

export const patientRestriction: z.ZodType<PatientRestriction> = z.object({
  type: z.literal("patient-restriction"),
  id,
  organizationId: id,
  patientRef: id,
  recordId: id,
  labels: z.array(sensitivityLabel),
  issuedAt: isoDateTime,
});

export const deliveryBundle: z.ZodType<DeliveryBundle> = z.object({
  version: recordVersion,
  sourceLink: signed(linkStatement),
  binding: signed(deliveryBinding),
  labelAssertions: z.array(signed(labelAssertion)).max(16),
  restrictions: z.array(signed(patientRestriction)).max(16),
});

export const auditEvent: z.ZodType<AuditEvent> = z.object({
  type: z.enum(AUDIT_EVENT_TYPES),
  at: isoDateTime,
  actor: z.object({ kind: z.enum(["clinician", "patient", "system"]), id: z.string() }),
  subject: z.string().nullable(),
  details: z.record(z.string(), z.unknown()),
  organizationId: id,
  seq: z.number().int().positive(),
  prevHash: hex.length(64),
  hash: hex.length(64),
});

export const auditCheckpoint: z.ZodType<AuditCheckpoint> = z.object({
  type: z.literal("audit-checkpoint"),
  organizationId: id,
  seq: z.number().int().nonnegative(),
  head: hex.length(64),
  at: isoDateTime,
});

export const consentAck = z.object({
  objectType: z.enum(["grant", "revocation", "decline", "manifest"]),
  id,
  appliedAt: isoDateTime,
});

/** One entry of a patient's change feed (ADR-0002 §3). */
export const feedEntry = z.discriminatedUnion("kind", [
  z.object({ seq: z.number().int().positive(), kind: z.literal("record-version"), payload: recordVersion }),
  z.object({ seq: z.number().int().positive(), kind: z.literal("access-request"), payload: signed(accessRequest) }),
  z.object({ seq: z.number().int().positive(), kind: z.literal("consent-ack"), payload: consentAck }),
  z.object({ seq: z.number().int().positive(), kind: z.literal("audit-event"), payload: auditEvent }),
]);
export type FeedEntry = z.infer<typeof feedEntry>;
export type ConsentAck = z.infer<typeof consentAck>;

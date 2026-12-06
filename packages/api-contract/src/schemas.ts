import {
  AccessRequest,
  AuditCheckpoint,
  AuditEvent,
  CategoryId,
  ClinicianId,
  ClinicianLabel,
  DeliveryBundle,
  DiscoveryManifest,
  Grant,
  GrantId,
  Identifier,
  IsoDate,
  IsoDateTime,
  LinkStatement,
  NodeId,
  OrganizationId,
  PublicKey,
  Purpose,
  RecordContent,
  RecordId,
  RecordVersion,
  RequestDecline,
  Revocation,
  Signed,
  Subject,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * Wire schemas of the v1 API. Domain objects reuse the domain's Effect Schemas, so shapes,
 * limits and branded identifiers have one source of truth (ADR-0008 §4).
 */

export const SignedLinkStatement = Signed(LinkStatement);
export const SignedAccessRequest = Signed(AccessRequest);
export const SignedGrant = Signed(Grant);
export const SignedRevocation = Signed(Revocation);
export const SignedRequestDecline = Signed(RequestDecline);
export const SignedDiscoveryManifest = Signed(DiscoveryManifest);
export const SignedAuditCheckpoint = Signed(AuditCheckpoint);

const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

export const OrganizationSummary = Schema.Struct({ id: OrganizationId, name: Schema.String, publicKey: PublicKey });
export type OrganizationSummary = typeof OrganizationSummary.Type;

export const SourceOrganization = Schema.Struct({ id: OrganizationId, name: Schema.String });

export const Clinician = Schema.Struct({
  id: ClinicianId,
  displayName: Schema.String,
  role: Schema.String,
  organization: OrganizationSummary,
});
export type Clinician = typeof Clinician.Type;

export const Patient = Schema.Struct({
  subject: Subject,
  displayName: Schema.String,
  birthDate: IsoDate,
  linked: Schema.Boolean,
  createdAt: IsoDateTime,
});
export type Patient = typeof Patient.Type;

export const Draft = Schema.Struct({
  id: Identifier,
  subject: Subject,
  category: CategoryId,
  labels: Schema.Array(ClinicianLabel),
  content: RecordContent,
  updatedAt: IsoDateTime,
});
export type Draft = typeof Draft.Type;

export const DraftInput = Schema.Struct({
  category: CategoryId,
  labels: Schema.Array(ClinicianLabel).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  content: RecordContent,
});
export type DraftInput = typeof DraftInput.Type;

/** Received records are listed with metadata only: listing is not access (ADR-0003 §7). */
export const ReceivedSummary = Schema.Struct({
  versionId: VersionId,
  recordId: RecordId,
  category: CategoryId,
  sourceOrganization: SourceOrganization,
  signedOffAt: IsoDateTime,
  receivedAt: IsoDateTime,
});
export type ReceivedSummary = typeof ReceivedSummary.Type;

export const GrantStatus = Schema.Literals(["active", "revoked", "expired", "replaced"]);

export const GrantSummary = Schema.Struct({
  id: GrantId,
  categories: Schema.Array(CategoryId),
  includeSensitive: Schema.Array(ClinicianLabel),
  clinicianId: Schema.NullOr(Schema.String),
  status: GrantStatus,
  issuedAt: IsoDateTime,
  expiresAt: IsoDateTime,
  deliveredCount: Schema.Int,
  lastDeliveryAt: Schema.NullOr(IsoDateTime),
});
export type GrantSummary = typeof GrantSummary.Type;

export const RequestStatus = Schema.Literals(["pending", "declined", "granted"]);

export const RequestSummary = Schema.Struct({
  id: Identifier,
  categories: Schema.Array(CategoryId),
  sensitivityScopes: Schema.Array(ClinicianLabel),
  purpose: Purpose,
  requestedDurationDays: Schema.Int,
  status: RequestStatus,
  createdAt: IsoDateTime,
  requester: Schema.String,
});
export type RequestSummary = typeof RequestSummary.Type;

export const Chart = Schema.Struct({
  patient: Patient,
  records: Schema.Array(RecordVersion),
  drafts: Schema.Array(Draft),
  received: Schema.Array(ReceivedSummary),
  grants: Schema.Array(GrantSummary),
  manifest: Schema.NullOr(Schema.Struct({ categories: Schema.Array(CategoryId), issuedAt: IsoDateTime })),
  requests: Schema.Array(RequestSummary),
});
export type Chart = typeof Chart.Type;

export const RegisterPatientInput = Schema.Struct({ displayName: Name, birthDate: IsoDate });

export const AccessRequestInput = Schema.Struct({
  categories: Schema.Array(CategoryId),
  sensitivityScopes: Schema.Array(ClinicianLabel).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  purpose: Purpose,
  requestedDurationDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 })),
});
export type AccessRequestInput = typeof AccessRequestInput.Type;

export const LinkCode = Schema.Struct({ code: Schema.String, expiresAt: IsoDateTime });

export const OpenedRecord = Schema.Struct({
  version: RecordVersion,
  sourceOrganization: SourceOrganization,
  grantId: GrantId,
});

export const LinkInput = Schema.Struct({
  code: Schema.String.check(Schema.isMinLength(4), Schema.isMaxLength(64)),
  patientKey: PublicKey,
});

export const LinkResult = Schema.Struct({
  organization: OrganizationSummary,
  nodeId: NodeId,
  subject: Subject,
  linkStatement: SignedLinkStatement,
  deviceToken: Schema.String,
});

export const ConsentAck = Schema.Struct({
  objectType: Schema.Literals(["grant", "revocation", "decline", "manifest"]),
  id: Identifier,
  appliedAt: IsoDateTime,
});
export type ConsentAck = typeof ConsentAck.Type;

const Seq = Schema.Int.check(Schema.isGreaterThan(0));

/** One entry of a patient's change feed (ADR-0002 §3). */
export const FeedEntry = Schema.Union([
  Schema.Struct({ seq: Seq, kind: Schema.Literal("record-version"), payload: RecordVersion }),
  Schema.Struct({ seq: Seq, kind: Schema.Literal("access-request"), payload: SignedAccessRequest }),
  Schema.Struct({ seq: Seq, kind: Schema.Literal("consent-ack"), payload: ConsentAck }),
  Schema.Struct({ seq: Seq, kind: Schema.Literal("audit-event"), payload: AuditEvent }),
]);
export type FeedEntry = typeof FeedEntry.Type;

export const Feed = Schema.Struct({ entries: Schema.Array(FeedEntry), checkpoint: SignedAuditCheckpoint });

export const Applied = Schema.Struct({ appliedAt: IsoDateTime });

export const RevocationResult = Schema.Struct({
  appliedAt: IsoDateTime,
  sealed: Schema.Array(Schema.String),
  deleted: Schema.Array(Schema.String),
});

/** A delivery carries at most this many bundles; the wallet batches larger syncs. */
export const MAX_DELIVERY_BUNDLES = 500;

export const DeliveryInput = Schema.Struct({
  grantId: GrantId,
  bundles: Schema.Array(DeliveryBundle).check(Schema.isMaxLength(MAX_DELIVERY_BUNDLES)),
});

export const DeliveryResult = Schema.Struct({
  accepted: Schema.Array(Schema.String),
  rejected: Schema.Array(Schema.Struct({ versionId: Schema.String, reasons: Schema.Array(Schema.String) })),
});

import {
  AccessRequest,
  AuditCheckpoint,
  AuditEvent,
  CategoryId,
  ClinicianId,
  ClinicianLabel,
  DeliveryBinding,
  DeviceRevocation,
  Digest,
  DiscoveryManifest,
  Grant,
  GrantId,
  Identifier,
  IsoDate,
  IsoDateTime,
  KeyId,
  LabelAssertion,
  LinkStatement,
  NodeId,
  OrganizationId,
  OrgKeyRotation,
  OrgKeyStatus,
  PatientKeyRotation,
  PatientRestriction,
  PublicKey,
  Purpose,
  RecordContent,
  RecordId,
  RecordVersion,
  RecordVersionHeader,
  RequestDecline,
  Revocation,
  Signed,
  StatusAssertion,
  Subject,
  VersionId,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * Wire schemas of the v1 API. Domain objects reuse the domain's Effect Schemas, so shapes,
 * limits and branded identifiers have one source of truth.
 */

export const SignedLinkStatement = Signed(LinkStatement);
export const SignedDeliveryBinding = Signed(DeliveryBinding);
export const SignedLabelAssertion = Signed(LabelAssertion);
export const SignedPatientRestriction = Signed(PatientRestriction);
export const SignedAccessRequest = Signed(AccessRequest);
export const SignedGrant = Signed(Grant);
export const SignedRevocation = Signed(Revocation);
export const SignedRequestDecline = Signed(RequestDecline);
export const SignedDiscoveryManifest = Signed(DiscoveryManifest);
export const SignedAuditCheckpoint = Signed(AuditCheckpoint);
export const SignedOrgKeyRotation = Signed(OrgKeyRotation);
export const SignedPatientKeyRotation = Signed(PatientKeyRotation);
export const SignedDeviceRevocation = Signed(DeviceRevocation);
export const SignedStatusAssertion = Signed(StatusAssertion);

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

/** How a clinician session was established: a browser session cookie (OIDC or development) or a bearer token. */
export const SessionMethod = Schema.Literals(["oidc", "dev", "bearer"]);
export type SessionMethod = typeof SessionMethod.Type;

/** The caller's identity and, for a cookie session, when it ends. */
export const ClinicianSession = Schema.Struct({
  clinician: Clinician,
  method: SessionMethod,
  /**
   * The cookie session's id (not a credential); `null` for a bearer token. The web app sends it back
   * in `SESSION_BINDING_HEADER`, so a request never acts under a session the browser swapped in since.
   */
  sessionId: Schema.NullOr(Schema.String),
  /** Absolute end of a cookie session; `null` for a bearer token. */
  expiresAt: Schema.NullOr(IsoDateTime),
  /** A cookie session ends after this many seconds without a request; `null` for a bearer token. */
  idleTimeoutSeconds: Schema.NullOr(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type ClinicianSession = typeof ClinicianSession.Type;

/** The sign-in methods a node offers its web app. */
export const AuthProviders = Schema.Struct({
  /** Development sign-in by seeded account (`GLANIS_DEV=1` only). */
  devLogin: Schema.Boolean,
  /** OpenID Connect sign-in through the node (authorization code with PKCE). */
  oidc: Schema.Boolean,
});
export type AuthProviders = typeof AuthProviders.Type;

/** A seeded development account. No credential: the web app signs in by account id. */
export const DevClinicianAccount = Schema.Struct({
  id: ClinicianId,
  displayName: Schema.String,
  role: Schema.String,
  organizationName: Schema.String,
});
export type DevClinicianAccount = typeof DevClinicianAccount.Type;

export const DevLoginInput = Schema.Struct({ clinicianId: ClinicianId });
export type DevLoginInput = typeof DevLoginInput.Type;

const LinkGeneration = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const Patient = Schema.Struct({
  subject: Subject,
  displayName: Schema.String,
  birthDate: IsoDate,
  mrn: Name,
  phone: Schema.String,
  email: Schema.String,
  revision: Schema.Int,
  linked: Schema.Boolean,
  /** Current link generation when linked, or `null` before first link. */
  linkGeneration: Schema.NullOr(LinkGeneration),
  /** Set while the linked device's credential is revoked (a remote kill), until a re-link. */
  deviceRevokedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
});
export type Patient = typeof Patient.Type;

export const Draft = Schema.Struct({
  revision: Digest,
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

/** Received records are listed with metadata only: listing is not access. */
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

/**
 * A record version as a clinician reads it back from their own organization, without the signatures
 * (about 6 KB each) that Core keeps. It cannot be verified: the patient's feed carries the signed `RecordVersion`.
 */
export const ChartRecord = Schema.Struct({
  header: Schema.Struct({ body: RecordVersionHeader }),
  content: RecordContent,
});
export type ChartRecord = typeof ChartRecord.Type;

export const Chart = Schema.Struct({
  patient: Patient,
  records: Schema.Array(ChartRecord),
  recordStatuses: Schema.Array(StatusAssertion),
  drafts: Schema.Array(Draft),
  received: Schema.Array(ReceivedSummary),
  grants: Schema.Array(GrantSummary),
  manifest: Schema.NullOr(Schema.Struct({ categories: Schema.Array(CategoryId), issuedAt: IsoDateTime })),
  requests: Schema.Array(RequestSummary),
  /** Results and imaging reports held for review, not yet sent to the patient. */
  resultHolds: Schema.Array(Schema.Struct({ recordId: RecordId, versionId: VersionId, releaseAt: IsoDateTime })),
});
export type Chart = typeof Chart.Type;

const demographics = {
  displayName: Name,
  birthDate: IsoDate,
  mrn: Schema.optionalKey(Name),
  phone: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(40))),
  email: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(254))),
};
export const RegisterPatientInput = Schema.Struct({
  ...demographics,
  confirmDistinct: Schema.optionalKey(Schema.Boolean),
});
export const EditPatientInput = Schema.Struct({ ...demographics, expectedRevision: Schema.Int });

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
  linkGeneration: LinkGeneration,
  linkStatement: SignedLinkStatement,
  deviceToken: Schema.String,
});
export type LinkResult = typeof LinkResult.Type;

export const ReconciledGrant = Schema.Struct({
  grant: SignedGrant,
  appliedAt: IsoDateTime,
  revocation: Schema.NullOr(SignedRevocation),
  revocationAppliedAt: Schema.NullOr(IsoDateTime),
  replacedBy: Schema.NullOr(GrantId),
});
export type ReconciledGrant = typeof ReconciledGrant.Type;

export const ReconciledRequest = Schema.Struct({
  request: SignedAccessRequest,
  status: RequestStatus,
  decidedAt: Schema.NullOr(IsoDateTime),
});
export type ReconciledRequest = typeof ReconciledRequest.Type;

/** Returned by `POST /relinks`: new link binding plus authoritative consent state and signed key history. */
export const RelinkResult = Schema.Struct({
  ...LinkResult.fields,
  grants: Schema.Array(ReconciledGrant),
  requests: Schema.Array(ReconciledRequest),
  patientKeyHistory: Schema.Array(SignedLinkStatement),
});
export type RelinkResult = typeof RelinkResult.Type;

/** One organization signing key in the public directory. */
export const OrganizationKey = Schema.Struct({
  keyId: KeyId,
  publicKey: PublicKey,
  status: OrgKeyStatus,
  validFrom: IsoDateTime,
  retiredAt: Schema.NullOr(IsoDateTime),
  revokedAt: Schema.NullOr(IsoDateTime),
});

/** An organization's keys and the dual-signed rotation statements that chain them. */
export const OrganizationKeys = Schema.Struct({
  organizationId: OrganizationId,
  keys: Schema.Array(OrganizationKey),
  rotations: Schema.Array(SignedOrgKeyRotation),
});
export type OrganizationKeys = typeof OrganizationKeys.Type;

const OneTimeCode = Schema.String.check(Schema.isMinLength(4), Schema.isMaxLength(64));

export const RelinkRedeemInput = Schema.Struct({ code: OneTimeCode });

/**
 * What a re-link code is bound to: the device needs `linkGeneration` and `oldKeyId` to
 * sign its key rotation. Redeeming does not consume the code; the rotation does.
 */
export const RelinkTicket = Schema.Struct({
  organization: OrganizationSummary,
  nodeId: NodeId,
  subject: Subject,
  linkGeneration: LinkGeneration,
  oldKeyId: KeyId,
  expiresAt: IsoDateTime,
});
export type RelinkTicket = typeof RelinkTicket.Type;

export const RelinkInput = Schema.Struct({ code: OneTimeCode, rotation: SignedPatientKeyRotation });

export const DeviceRevocationInput = Schema.Struct({ revocation: SignedDeviceRevocation });

/** Clinician-initiated remote kill bound to the link generation currently shown on the chart. */
export const ClinicianDeviceRevocationInput = Schema.Struct({ linkGeneration: LinkGeneration });

/** A remote kill: every device credential of this link generation is revoked. */
export const DeviceRevoked = Schema.Struct({ revokedAt: IsoDateTime, linkGeneration: LinkGeneration });

export const ConsentAck = Schema.Struct({
  objectType: Schema.Literals(["grant", "revocation", "decline", "manifest"]),
  id: Identifier,
  appliedAt: IsoDateTime,
});
export type ConsentAck = typeof ConsentAck.Type;

const Seq = Schema.Int.check(Schema.isGreaterThan(0));

/** One entry of a patient's change feed. */
export const FeedEntry = Schema.Union([
  Schema.Struct({ seq: Seq, kind: Schema.Literal("record-version"), payload: RecordVersion }),
  Schema.Struct({ seq: Seq, kind: Schema.Literal("access-request"), payload: SignedAccessRequest }),
  Schema.Struct({ seq: Seq, kind: Schema.Literal("consent-ack"), payload: ConsentAck }),
  Schema.Struct({ seq: Seq, kind: Schema.Literal("audit-event"), payload: AuditEvent }),
  // An entered-in-error or wrong-patient retraction of one of this organization's records.
  Schema.Struct({ seq: Seq, kind: Schema.Literal("status-assertion"), payload: SignedStatusAssertion }),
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

/**
 * Shared provenance for one source organization in a delivery batch:
 * sent once per source instead of repeated on every record.
 */
export const DeliverySourceProof = Schema.Struct({
  sourceLink: SignedLinkStatement,
  binding: SignedDeliveryBinding,
});
export type DeliverySourceProof = typeof DeliverySourceProof.Type;

/** One record delivered under a shared proof in `DeliveryInput.proofs`. */
export const DeliveryItem = Schema.Struct({
  version: RecordVersion,
  /** Index into `DeliveryInput.proofs` naming the `(sourceLink, binding)` pair for this record. */
  proofIndex: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_DELIVERY_BUNDLES - 1 })),
  labelAssertions: Schema.optionalKey(Schema.Array(SignedLabelAssertion).check(Schema.isMaxLength(16))),
  restrictions: Schema.optionalKey(Schema.Array(SignedPatientRestriction).check(Schema.isMaxLength(16))),
});
export type DeliveryItem = typeof DeliveryItem.Type;

export const DeliveryInput = Schema.Struct({
  grantId: GrantId,
  /** Shared source-link and delivery-binding proofs referenced by `bundles[i].proofIndex`. */
  proofs: Schema.Array(DeliverySourceProof).check(Schema.isMaxLength(MAX_DELIVERY_BUNDLES)),
  bundles: Schema.Array(DeliveryItem).check(Schema.isMaxLength(MAX_DELIVERY_BUNDLES)),
});
export type DeliveryInput = typeof DeliveryInput.Type;

export const DeliveryResult = Schema.Struct({
  accepted: Schema.Array(Schema.String),
  rejected: Schema.Array(Schema.Struct({ versionId: Schema.String, reasons: Schema.Array(Schema.String) })),
});

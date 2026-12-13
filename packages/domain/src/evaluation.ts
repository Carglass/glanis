import type {
  DeliveryBundle,
  DenialReason,
  EvaluationContext,
  EvaluationMode,
  Grant,
  PatientRestriction,
} from "./consent";
import { isSignedBy, type Signed } from "./crypto";
import { verifyDeliveryBinding, verifyLinkStatement } from "./identity";
import type { ClinicianId, GrantId, OrganizationId, PublicKey, RecordId, RestrictionId, VersionId } from "./primitives";
import { type LabelAssertion, type RecordVersion, verifyRecordVersion } from "./records";
import { PATIENT_RESTRICTED, type SensitivityLabel } from "./taxonomy";

export interface Evaluation {
  covered: boolean;
  reasons: DenialReason[];
}

const before = (a: string, b: string) => Date.parse(a) < Date.parse(b);

/** K_B: the patient's key for the grantee organization, if the grantee link checks out. */
function granteeKey(grant: Signed<Grant>, ctx: EvaluationContext): PublicKey | undefined {
  const org = grant.body.grantee.organizationId;
  const ok = verifyLinkStatement(ctx.crypto, ctx.granteeLink, ctx.organizationKeys[org], {
    organizationId: org,
    subject: grant.body.patientRef,
  });
  return ok ? ctx.granteeLink.body.patientKey : undefined;
}

/** Rule 2: the grant is not expired, revoked or replaced. */
export function grantActivity(grant: Signed<Grant>, ctx: EvaluationContext): DenialReason[] {
  const reasons: DenialReason[] = [];
  const key = granteeKey(grant, ctx);
  const g = grant.body;
  if (!before(ctx.now, g.expiresAt)) reasons.push("grant-expired");
  if (
    ctx.revocations.some(
      (r) => r.body.grantId === g.id && r.body.patientRef === g.patientRef && isSignedBy(ctx.crypto, r, key),
    )
  ) {
    reasons.push("grant-revoked");
  }
  if (
    ctx.replacements.some(
      (r) =>
        r.body.replaces === g.id &&
        r.body.patientRef === g.patientRef &&
        r.body.grantee.organizationId === g.grantee.organizationId &&
        isSignedBy(ctx.crypto, r, key),
    )
  ) {
    reasons.push("grant-replaced");
  }
  return reasons;
}

/** The grant itself is authentic: signed with K_B, which the grantee organization bound to G.patientRef. */
export function verifyGrant(grant: Signed<Grant>, ctx: EvaluationContext): DenialReason[] {
  const key = granteeKey(grant, ctx);
  if (!key) return ["grantee-link-invalid"];
  return isSignedBy(ctx.crypto, grant, key) ? [] : ["grant-signature-invalid"];
}

/** Labels in force on a version: clinician labels, later label assertions and active patient restrictions. */
export function effectiveLabels(
  version: RecordVersion,
  ctx: Pick<EvaluationContext, "crypto" | "organizationKeys" | "labelAssertions" | "restrictions" | "restrictionLifts">,
  restrictionKey: PublicKey | undefined,
): Set<SensitivityLabel> {
  const h = version.header.body;
  const orgKey = ctx.organizationKeys[h.organizationId];
  const labels = new Set<SensitivityLabel>(h.labels);
  for (const a of ctx.labelAssertions) {
    if (
      a.body.versionId === h.versionId &&
      a.body.organizationId === h.organizationId &&
      isSignedBy(ctx.crypto, a, orgKey)
    ) {
      for (const l of a.body.labels) labels.add(l);
    }
  }
  const lifted = new Set(
    ctx.restrictionLifts.filter((l) => isSignedBy(ctx.crypto, l, restrictionKey)).map((l) => l.body.restrictionId),
  );
  for (const r of ctx.restrictions) {
    if (r.body.recordId === h.recordId && !lifted.has(r.body.id) && isSignedBy(ctx.crypto, r, restrictionKey)) {
      for (const l of r.body.labels) labels.add(l);
    }
  }
  return labels;
}

/** Rule 5 (delivery only): the version is current and valid as of what the evaluator holds. */
export function versionValidity(version: RecordVersion, ctx: EvaluationContext): DenialReason[] {
  const h = version.header.body;
  const orgKey = ctx.organizationKeys[h.organizationId];
  const reasons: DenialReason[] = [];
  const fromAuthor = <T extends { organizationId: OrganizationId }>(s: Signed<T & { type: string }>) =>
    s.body.organizationId === h.organizationId && isSignedBy(ctx.crypto, s, orgKey);

  if (
    ctx.retractedRecordIds.has(h.recordId) ||
    ctx.statusAssertions.some(
      (s) => s.body.status === "retracted-wrong-patient" && s.body.recordId === h.recordId && fromAuthor(s),
    )
  ) {
    reasons.push("record-retracted");
  }
  if (
    ctx.statusAssertions.some(
      (s) => s.body.status === "entered-in-error" && s.body.versionId === h.versionId && fromAuthor(s),
    )
  ) {
    reasons.push("version-entered-in-error");
  }
  const superseded =
    ctx.supersessions.some((s) => s.body.versionId === h.versionId && fromAuthor(s)) ||
    ctx.knownVersions.some(
      (v) =>
        v.header.body.previousVersionId === h.versionId &&
        v.header.body.recordId === h.recordId &&
        verifyRecordVersion(ctx.crypto, v, orgKey),
    );
  if (superseded) reasons.push("version-superseded");
  return reasons;
}

/**
 * `grantCovers(G, record, ctx, mode)` with the reasons it fails.
 * Pure: the patient app runs it before sending, the node again on ingest and on every read.
 */
export function evaluateGrant(
  grant: Signed<Grant>,
  bundle: DeliveryBundle,
  ctx: EvaluationContext,
  mode: EvaluationMode,
): Evaluation {
  const g = grant.body;
  const h = bundle.version.header.body;
  const reasons: DenialReason[] = [];

  // Rule 1 — signatures and patient match.
  reasons.push(...verifyGrant(grant, ctx));
  const kB = granteeKey(grant, ctx);
  if (h.organizationId === g.grantee.organizationId) reasons.push("own-record");
  if (!verifyRecordVersion(ctx.crypto, bundle.version, ctx.organizationKeys[h.organizationId])) {
    reasons.push("record-signature-invalid");
  }
  const sourceLinkOk = verifyLinkStatement(ctx.crypto, bundle.sourceLink, ctx.organizationKeys[h.organizationId], {
    organizationId: h.organizationId,
    subject: h.subject,
  });
  const chainOk =
    sourceLinkOk &&
    kB !== undefined &&
    verifyDeliveryBinding(
      ctx.crypto,
      bundle.binding,
      { organizationId: h.organizationId, subject: h.subject, patientKey: bundle.sourceLink.body.patientKey },
      { organizationId: g.grantee.organizationId, subject: g.patientRef, patientKey: kB },
    );
  if (!chainOk) reasons.push("subject-chain-invalid");

  // Rule 2 — still active.
  reasons.push(...grantActivity(grant, ctx));

  // Rule 3 — category.
  if (!g.categories.includes(h.category)) reasons.push("category-not-granted");

  // Rule 4 — sensitivity. The bundle's own attachments always count (still signature-checked);
  // restrictions count only when signed with K_B.
  const labels = effectiveLabels(
    bundle.version,
    {
      ...ctx,
      labelAssertions: [...ctx.labelAssertions, ...bundle.labelAssertions],
      restrictions: [...ctx.restrictions, ...bundle.restrictions],
    },
    kB,
  );
  if (labels.has(PATIENT_RESTRICTED)) reasons.push("patient-restricted");
  for (const label of labels) {
    if (label !== PATIENT_RESTRICTED && !(g.includeSensitive as readonly SensitivityLabel[]).includes(label)) {
      reasons.push("sensitivity-not-granted");
      break;
    }
  }

  // Rule 5 — valid version, delivery only.
  if (mode === "delivery") reasons.push(...versionValidity(bundle.version, ctx));

  return { covered: reasons.length === 0, reasons };
}

export function grantCovers(
  grant: Signed<Grant>,
  bundle: DeliveryBundle,
  ctx: EvaluationContext,
  mode: EvaluationMode,
): boolean {
  return evaluateGrant(grant, bundle, ctx, mode).covered;
}

export interface Reader {
  organizationId: OrganizationId;
  clinicianId: ClinicianId;
}

/**
 * `canRead(reader, G, …)`: grantCovers in `held` mode, plus the reader is an
 * authenticated member of the grantee's care team (and the named clinician, if any).
 * The caller is responsible for authentication; `careTeam` is the grantee organization's members.
 */
export function canRead(
  reader: Reader,
  careTeam: readonly ClinicianId[],
  grant: Signed<Grant>,
  bundle: DeliveryBundle,
  ctx: EvaluationContext,
): boolean {
  const g = grant.body.grantee;
  if (reader.organizationId !== g.organizationId) return false;
  if (!careTeam.includes(reader.clinicianId)) return false;
  if (g.clinicianId !== undefined && g.clinicianId !== reader.clinicianId) return false;
  return grantCovers(grant, bundle, ctx, "held");
}

// ── Crypto-free evaluation over pre-verified facts ─────────

/**
 * A delivery bundle whose signatures and content hash have already been verified
 * outside the organization transaction (or when accepted and stored immutably).
 * Evaluation reads only `version.header.body`, so held-copy callers need not load record content
 * or signatures.
 */
export interface VerifiedBundle {
  readonly version: { readonly header: { readonly body: RecordVersion["header"]["body"] } };
  readonly recordVerified: boolean;
  readonly sourceChainVerified: boolean;
  readonly labelAssertions: readonly Signed<LabelAssertion>[];
  readonly restrictions: readonly Signed<PatientRestriction>[];
}

/**
 * Pre-verified facts for consent evaluation inside `orgTransaction`.
 * Carries zero cryptography: every grant, revocation, replacement, label assertion,
 * restriction and known version has already been verified under the signer recorded
 * when accepted, or in Phase 1 before acquiring the organization lock.
 */
export interface VerifiedEvaluationContext {
  readonly now: string;
  readonly grantVerified: boolean;
  readonly granteeLinkVerified: boolean;
  readonly revokedGrantIds: ReadonlySet<GrantId>;
  readonly replacedGrantIds: ReadonlySet<GrantId>;
  readonly labelAssertions: readonly Signed<LabelAssertion>[];
  readonly restrictions: readonly Signed<PatientRestriction>[];
  readonly liftedRestrictionIds: ReadonlySet<RestrictionId>;
  readonly supersededVersionIds: ReadonlySet<VersionId>;
  readonly enteredInErrorVersionIds: ReadonlySet<VersionId>;
  readonly retractedRecordIds: ReadonlySet<RecordId>;
  readonly verifiedKnownVersions: readonly { readonly header: { readonly body: RecordVersion["header"]["body"] } }[];
}

/**
 * Evaluates the grant rules over pre-verified facts with ZERO cryptography.
 * Used inside `orgTransaction` so ML-DSA-87 verification and content hashing never hold the org lock.
 */
export function evaluateVerifiedGrant(
  grant: Signed<Grant>,
  bundle: VerifiedBundle,
  ctx: VerifiedEvaluationContext,
  mode: EvaluationMode,
): Evaluation {
  const g = grant.body;
  const h = bundle.version.header.body;
  const reasons: DenialReason[] = [];

  // Rule 1 — signatures and patient match (outcomes pre-verified in Phase 1 / on acceptance).
  if (!ctx.granteeLinkVerified) reasons.push("grantee-link-invalid");
  else if (!ctx.grantVerified) reasons.push("grant-signature-invalid");
  if (h.organizationId === g.grantee.organizationId) reasons.push("own-record");
  if (!bundle.recordVerified) reasons.push("record-signature-invalid");
  if (!bundle.sourceChainVerified) reasons.push("subject-chain-invalid");

  // Rule 2 — still active.
  if (!before(ctx.now, g.expiresAt)) reasons.push("grant-expired");
  if (ctx.revokedGrantIds.has(g.id)) reasons.push("grant-revoked");
  if (ctx.replacedGrantIds.has(g.id)) reasons.push("grant-replaced");

  // Rule 3 — category.
  if (!g.categories.includes(h.category)) reasons.push("category-not-granted");

  // Rule 4 — sensitivity. All assertions and restrictions in `ctx` and `bundle` are already verified.
  const labels = new Set<SensitivityLabel>(h.labels);
  const applyLabels = (list: readonly Signed<LabelAssertion>[]) => {
    for (const a of list) {
      if (
        a.body.versionId === h.versionId &&
        a.body.recordId === h.recordId &&
        a.body.organizationId === h.organizationId
      ) {
        for (const l of a.body.labels) labels.add(l);
      }
    }
  };
  applyLabels(ctx.labelAssertions);
  applyLabels(bundle.labelAssertions);
  const applyRestrictions = (list: readonly Signed<PatientRestriction>[]) => {
    for (const r of list) {
      if (r.body.recordId === h.recordId && !ctx.liftedRestrictionIds.has(r.body.id)) {
        for (const l of r.body.labels) labels.add(l);
      }
    }
  };
  applyRestrictions(ctx.restrictions);
  applyRestrictions(bundle.restrictions);
  if (labels.has(PATIENT_RESTRICTED)) reasons.push("patient-restricted");
  for (const label of labels) {
    if (label !== PATIENT_RESTRICTED && !(g.includeSensitive as readonly SensitivityLabel[]).includes(label)) {
      reasons.push("sensitivity-not-granted");
      break;
    }
  }

  // Rule 5 — valid version, delivery only (all knownVersions pre-verified in Phase 1).
  if (mode === "delivery") {
    if (ctx.retractedRecordIds.has(h.recordId)) reasons.push("record-retracted");
    if (ctx.enteredInErrorVersionIds.has(h.versionId)) reasons.push("version-entered-in-error");
    const superseded =
      ctx.supersededVersionIds.has(h.versionId) ||
      ctx.verifiedKnownVersions.some(
        (v) =>
          v.header.body.previousVersionId === h.versionId &&
          v.header.body.recordId === h.recordId &&
          v.header.body.organizationId === h.organizationId,
      );
    if (superseded) reasons.push("version-superseded");
  }

  return { covered: reasons.length === 0, reasons };
}

export function verifiedGrantCovers(
  grant: Signed<Grant>,
  bundle: VerifiedBundle,
  ctx: VerifiedEvaluationContext,
  mode: EvaluationMode,
): boolean {
  return evaluateVerifiedGrant(grant, bundle, ctx, mode).covered;
}

export function canReadVerified(
  reader: Reader,
  careTeam: readonly ClinicianId[],
  grant: Signed<Grant>,
  bundle: VerifiedBundle,
  ctx: VerifiedEvaluationContext,
): boolean {
  const g = grant.body.grantee;
  if (reader.organizationId !== g.organizationId) return false;
  if (!careTeam.includes(reader.clinicianId)) return false;
  if (g.clinicianId !== undefined && g.clinicianId !== reader.clinicianId) return false;
  return verifiedGrantCovers(grant, bundle, ctx, "held");
}

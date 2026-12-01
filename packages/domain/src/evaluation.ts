import {
  verifyGrant,
  verifyRevocation,
  type Grant,
  type Revocation,
} from './consent.js';
import {
  verifyDeliveryBinding,
  verifyLinkStatement,
  type Clinician,
  type DeliveryBinding,
  type IsoTimestamp,
  type LinkStatement,
  type Organization,
  type OrganizationId,
} from './identity.js';
import {
  verifyClinicianLabelAssertion,
  verifyEnteredInErrorAssertion,
  verifyPatientRestriction,
  verifyRecordVersion,
  verifyRetractedWrongPatientAssertion,
  verifySupersessionAssertion,
  type ClinicianLabelAssertion,
  type DerivedVersionStatus,
  type EnteredInErrorAssertion,
  type PatientRestriction,
  type RecordId,
  type RecordVersion,
  type RetractedWrongPatientAssertion,
  type SupersessionAssertion,
} from './records.js';
import {
  CATEGORY_DEFINITIONS,
  CATEGORY_IDS,
  normalizeClinicianLabels,
  type CategoryId,
  type SensitivityLabel,
} from './taxonomy.js';

export interface OrganizationPublicKey {
  signingKeyId?: string;
  publicKeyHex: string;
}

export interface EvaluatorStatusState {
  supersessionAssertions?: readonly SupersessionAssertion[];
  enteredInErrorAssertions?: readonly EnteredInErrorAssertion[];
  retractedWrongPatientAssertions?: readonly RetractedWrongPatientAssertion[];
  retractedRecordIds?: ReadonlySet<RecordId> | readonly RecordId[];
  knownVersions?: readonly RecordVersion[];
}

export interface GrantEvaluationContext {
  organizationPublicKeys: Readonly<Record<OrganizationId, OrganizationPublicKey>>;
  granteeLinkStatement: LinkStatement;
  sourceLinkStatement?: LinkStatement;
  deliveryBinding?: DeliveryBinding;
  statusState?: EvaluatorStatusState;
  /**
   * ADR-0003 §5 Rule 5 & ADR-0002 §2:
   * - 'delivery' (default): superseded versions are NOT covered.
   * - 'held': already-held superseded versions stay in marked history while rules 1–4 hold.
   */
  mode?: 'delivery' | 'held';
}

export type GrantDenialReason =
  | 'missing-grantee-org-key'
  | 'invalid-grantee-link-statement'
  | 'invalid-grant-signature'
  | 'invalid-grant-expiry'
  | 'missing-source-org-key'
  | 'invalid-record-signature'
  | 'missing-source-link-statement'
  | 'invalid-source-link-statement'
  | 'missing-delivery-binding'
  | 'invalid-delivery-binding'
  | 'subject-mismatch'
  | 'grant-expired'
  | 'grant-revoked'
  | 'grant-replaced'
  | 'category-not-covered'
  | 'patient-restricted'
  | 'sensitivity-not-covered'
  | 'record-retracted-wrong-patient'
  | 'version-entered-in-error'
  | 'version-superseded'
  | 'reader-not-in-care-team'
  | 'reader-not-named-clinician';

export interface EvaluationResult {
  allowed: boolean;
  reasons: GrantDenialReason[];
  effectiveLabels: SensitivityLabel[];
  patientRestricted: boolean;
}

function hasRetractedRecordId(
  retractedRecordIds: ReadonlySet<RecordId> | readonly RecordId[] | undefined,
  recordId: RecordId,
): boolean {
  if (!retractedRecordIds) return false;
  if (retractedRecordIds instanceof Set) {
    return retractedRecordIds.has(recordId);
  }
  return (retractedRecordIds as readonly RecordId[]).includes(recordId);
}

/**
 * Derive a version's status from separate signed assertions and known versions (ADR-0002 §2).
 * Statuses are never written into signed versions.
 */
export function deriveVersionStatus(
  record: RecordVersion,
  orgPublicKey: OrganizationPublicKey | undefined,
  statusState?: EvaluatorStatusState,
): DerivedVersionStatus {
  if (hasRetractedRecordId(statusState?.retractedRecordIds, record.recordId)) {
    return 'retracted-wrong-patient';
  }
  if (orgPublicKey && statusState?.retractedWrongPatientAssertions) {
    for (const assertion of statusState.retractedWrongPatientAssertions) {
      if (
        assertion.organizationId === record.originatingOrganizationId &&
        assertion.subject === record.subject &&
        assertion.recordId === record.recordId &&
        verifyRetractedWrongPatientAssertion(assertion, orgPublicKey.publicKeyHex)
      ) {
        return 'retracted-wrong-patient';
      }
    }
  }
  if (orgPublicKey && statusState?.enteredInErrorAssertions) {
    for (const assertion of statusState.enteredInErrorAssertions) {
      if (
        assertion.organizationId === record.originatingOrganizationId &&
        assertion.subject === record.subject &&
        assertion.versionId === record.versionId &&
        verifyEnteredInErrorAssertion(assertion, orgPublicKey.publicKeyHex)
      ) {
        return 'entered-in-error';
      }
    }
  }
  if (orgPublicKey && statusState?.supersessionAssertions) {
    for (const assertion of statusState.supersessionAssertions) {
      if (
        assertion.organizationId === record.originatingOrganizationId &&
        assertion.subject === record.subject &&
        assertion.supersededVersionId === record.versionId &&
        verifySupersessionAssertion(assertion, orgPublicKey.publicKeyHex)
      ) {
        return 'amended';
      }
    }
  }
  if (orgPublicKey && statusState?.knownVersions) {
    for (const other of statusState.knownVersions) {
      if (
        other.versionId !== record.versionId &&
        other.recordId === record.recordId &&
        other.originatingOrganizationId === record.originatingOrganizationId &&
        other.subject === record.subject &&
        other.previousVersionId === record.versionId &&
        verifyRecordVersion(other, orgPublicKey.publicKeyHex, orgPublicKey.signingKeyId)
      ) {
        return 'amended';
      }
    }
  }
  return 'current';
}

/**
 * Compute effective sensitivity labels and patient-restricted flag for a record version
 * from its embedded clinician labels, separate signed clinician label assertions, and
 * signed patient restrictions (ADR-0004 §4).
 */
export function collectEffectiveSensitivity(
  record: RecordVersion,
  labels: readonly ClinicianLabelAssertion[],
  restrictions: readonly PatientRestriction[],
  sourceOrgPublicKeyHex: string | undefined,
  allowedPatientPublicKeys: readonly string[],
): { effectiveLabels: SensitivityLabel[]; patientRestricted: boolean } {
  const labelSet = new Set<SensitivityLabel>(
    normalizeClinicianLabels(record.category, record.sensitivityLabels),
  );
  let patientRestricted = false;

  if (sourceOrgPublicKeyHex) {
    for (const assertion of labels) {
      if (
        assertion.recordId === record.recordId &&
        assertion.versionId === record.versionId &&
        assertion.organizationId === record.originatingOrganizationId &&
        assertion.subject === record.subject &&
        verifyClinicianLabelAssertion(assertion, sourceOrgPublicKeyHex)
      ) {
        for (const l of assertion.addedLabels) {
          labelSet.add(l);
        }
      }
    }
  }

  for (const restriction of restrictions) {
    if (
      restriction.recordId === record.recordId &&
      restriction.versionId === record.versionId &&
      allowedPatientPublicKeys.includes(restriction.signerPublicKeyHex) &&
      verifyPatientRestriction(restriction)
    ) {
      if (restriction.patientRestricted) {
        patientRestricted = true;
      }
      for (const l of restriction.addedLabels) {
        labelSet.add(l);
      }
    }
  }

  return {
    effectiveLabels: Array.from(labelSet).sort(),
    patientRestricted,
  };
}

/**
 * Pure evaluation of ADR-0003 §5 `grantCovers` with diagnostic reasons.
 */
export function evaluateGrantCovers(
  grant: Grant,
  revocations: readonly Revocation[],
  replacements: readonly Grant[],
  record: RecordVersion,
  labels: readonly ClinicianLabelAssertion[],
  restrictions: readonly PatientRestriction[],
  now: IsoTimestamp,
  context: GrantEvaluationContext,
): EvaluationResult {
  const reasons: GrantDenialReason[] = [];
  const mode = context.mode ?? 'delivery';

  // --- Rule 1: Signatures and patient match ---
  const granteeOrgKey = context.organizationPublicKeys[grant.grantee.organizationId];
  let patientKeyAtGrantee: string | undefined;

  if (!granteeOrgKey) {
    reasons.push('missing-grantee-org-key');
  } else {
    const link = context.granteeLinkStatement;
    const granteeLinkOk =
      link.organizationId === grant.grantee.organizationId &&
      link.subject === grant.patientRef &&
      verifyLinkStatement(link, granteeOrgKey.publicKeyHex, granteeOrgKey.signingKeyId);
    if (!granteeLinkOk) {
      reasons.push('invalid-grantee-link-statement');
    } else {
      patientKeyAtGrantee = link.patientPublicKeyHex;
      if (!verifyGrant(grant, patientKeyAtGrantee)) {
        reasons.push('invalid-grant-signature');
      }
    }
  }

  const issuedMs = Date.parse(grant.issuedAt);
  const expiresMs = Date.parse(grant.expiresAt);
  const nowMs = Date.parse(now);
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
    reasons.push('invalid-grant-expiry');
  }

  const sourceOrgKey = context.organizationPublicKeys[record.originatingOrganizationId];
  if (!sourceOrgKey) {
    reasons.push('missing-source-org-key');
  } else if (!verifyRecordVersion(record, sourceOrgKey.publicKeyHex, sourceOrgKey.signingKeyId)) {
    reasons.push('invalid-record-signature');
  }

  let patientKeyAtSource: string | undefined;
  const isCrossOrg = record.originatingOrganizationId !== grant.grantee.organizationId;

  if (isCrossOrg) {
    if (!context.sourceLinkStatement) {
      reasons.push('missing-source-link-statement');
    } else if (sourceOrgKey) {
      const srcLink = context.sourceLinkStatement;
      const srcLinkOk =
        srcLink.organizationId === record.originatingOrganizationId &&
        srcLink.subject === record.subject &&
        verifyLinkStatement(srcLink, sourceOrgKey.publicKeyHex, sourceOrgKey.signingKeyId);
      if (!srcLinkOk) {
        reasons.push('invalid-source-link-statement');
      } else {
        patientKeyAtSource = srcLink.patientPublicKeyHex;
      }
    }

    if (!context.deliveryBinding) {
      reasons.push('missing-delivery-binding');
    } else if (patientKeyAtGrantee && patientKeyAtSource) {
      const b = context.deliveryBinding;
      const bindingMatches =
        b.sourceOrganizationId === record.originatingOrganizationId &&
        b.sourceSubject === record.subject &&
        b.sourcePatientPublicKeyHex === patientKeyAtSource &&
        b.targetOrganizationId === grant.grantee.organizationId &&
        b.targetSubject === grant.patientRef &&
        b.targetPatientPublicKeyHex === patientKeyAtGrantee &&
        verifyDeliveryBinding(b);
      if (!bindingMatches) {
        reasons.push('invalid-delivery-binding');
      }
    }
  } else {
    patientKeyAtSource = patientKeyAtGrantee;
    if (record.subject !== grant.patientRef) {
      reasons.push('subject-mismatch');
    }
  }

  // --- Rule 2: Still active (expiry, revocation, replacement) ---
  if (!Number.isFinite(nowMs) || (Number.isFinite(expiresMs) && nowMs >= expiresMs)) {
    reasons.push('grant-expired');
  }

  if (patientKeyAtGrantee) {
    const isRevoked = revocations.some(
      (rev) =>
        rev.grantId === grant.id &&
        rev.patientRef === grant.patientRef &&
        verifyRevocation(rev, patientKeyAtGrantee!),
    );
    if (isRevoked) {
      reasons.push('grant-revoked');
    }

    const isReplaced = replacements.some(
      (rep) =>
        rep.id !== grant.id &&
        rep.replaces === grant.id &&
        rep.patientRef === grant.patientRef &&
        rep.grantee.organizationId === grant.grantee.organizationId &&
        verifyGrant(rep, patientKeyAtGrantee!),
    );
    if (isReplaced) {
      reasons.push('grant-replaced');
    }
  }

  // --- Rule 3: Category ---
  if (!grant.categories.includes(record.category)) {
    reasons.push('category-not-covered');
  }

  // --- Rule 4: Sensitivity ---
  const allowedPatientKeys = [patientKeyAtGrantee, patientKeyAtSource].filter(
    (k): k is string => typeof k === 'string',
  );
  const { effectiveLabels, patientRestricted } = collectEffectiveSensitivity(
    record,
    labels,
    restrictions,
    sourceOrgKey?.publicKeyHex,
    allowedPatientKeys,
  );

  if (patientRestricted) {
    reasons.push('patient-restricted');
  }
  const missingLabel = effectiveLabels.some((label) => !grant.includeSensitive.includes(label));
  if (missingLabel) {
    reasons.push('sensitivity-not-covered');
  }

  // --- Rule 5: Valid version ---
  const derivedStatus = deriveVersionStatus(record, sourceOrgKey, context.statusState);
  if (derivedStatus === 'retracted-wrong-patient') {
    reasons.push('record-retracted-wrong-patient');
  } else if (derivedStatus === 'entered-in-error') {
    reasons.push('version-entered-in-error');
  } else if (derivedStatus === 'amended' && mode === 'delivery') {
    reasons.push('version-superseded');
  }

  return {
    allowed: reasons.length === 0,
    reasons,
    effectiveLabels,
    patientRestricted,
  };
}

/**
 * ADR-0003 §5 pure function `grantCovers`.
 */
export function grantCovers(
  grant: Grant,
  revocations: readonly Revocation[],
  replacements: readonly Grant[],
  record: RecordVersion,
  labels: readonly ClinicianLabelAssertion[],
  restrictions: readonly PatientRestriction[],
  now: IsoTimestamp,
  context: GrantEvaluationContext,
): boolean {
  return evaluateGrantCovers(
    grant,
    revocations,
    replacements,
    record,
    labels,
    restrictions,
    now,
    context,
  ).allowed;
}

/**
 * Pure evaluation of ADR-0003 §5 `canRead` with diagnostic reasons.
 * Evaluates held-version semantics (superseded versions remain in marked history
 * while an active grant covers rules 1–4; ADR-0002 §2).
 */
export function evaluateCanRead(
  reader: Clinician,
  granteeOrganization: Organization,
  grant: Grant,
  revocations: readonly Revocation[],
  replacements: readonly Grant[],
  record: RecordVersion,
  labels: readonly ClinicianLabelAssertion[],
  restrictions: readonly PatientRestriction[],
  now: IsoTimestamp,
  context: GrantEvaluationContext,
): EvaluationResult {
  const base = evaluateGrantCovers(
    grant,
    revocations,
    replacements,
    record,
    labels,
    restrictions,
    now,
    { ...context, mode: 'held' },
  );
  const reasons = [...base.reasons];

  const isMember =
    granteeOrganization.id === grant.grantee.organizationId &&
    reader.organizationId === grant.grantee.organizationId &&
    granteeOrganization.careTeam.some((member) => member.id === reader.id);

  if (!isMember) {
    reasons.push('reader-not-in-care-team');
  }

  if (grant.grantee.clinicianId !== undefined && reader.id !== grant.grantee.clinicianId) {
    reasons.push('reader-not-named-clinician');
  }

  return {
    ...base,
    allowed: reasons.length === 0,
    reasons,
  };
}

/**
 * ADR-0003 §5 pure function `canRead`.
 */
export function canRead(
  reader: Clinician,
  granteeOrganization: Organization,
  grant: Grant,
  revocations: readonly Revocation[],
  replacements: readonly Grant[],
  record: RecordVersion,
  labels: readonly ClinicianLabelAssertion[],
  restrictions: readonly PatientRestriction[],
  now: IsoTimestamp,
  context: GrantEvaluationContext,
): boolean {
  return evaluateCanRead(
    reader,
    granteeOrganization,
    grant,
    revocations,
    replacements,
    record,
    labels,
    restrictions,
    now,
    context,
  ).allowed;
}

export interface DiscoveryOverrides {
  includedCategories?: readonly CategoryId[];
  excludedCategories?: readonly CategoryId[];
}

/**
 * ADR-0003 §3 & ADR-0004 §4: Compute the categories that appear in a discovery manifest
 * for `targetOrganizationId`, using only current valid records authored elsewhere.
 */
export function computeDiscoveryCategories(
  records: readonly RecordVersion[],
  labels: readonly ClinicianLabelAssertion[],
  restrictions: readonly PatientRestriction[],
  targetOrganizationId: OrganizationId,
  organizationPublicKeys: Readonly<Record<OrganizationId, OrganizationPublicKey>>,
  patientPublicKeys: readonly string[],
  statusState?: EvaluatorStatusState,
  overrides?: DiscoveryOverrides,
): CategoryId[] {
  const externalCurrent = records.filter((rec) => {
    if (rec.originatingOrganizationId === targetOrganizationId) return false;
    const status = deriveVersionStatus(
      rec,
      organizationPublicKeys[rec.originatingOrganizationId],
      statusState,
    );
    return status === 'current';
  });

  const byCategory = new Map<CategoryId, RecordVersion[]>();
  for (const rec of externalCurrent) {
    const list = byCategory.get(rec.category) ?? [];
    list.push(rec);
    byCategory.set(rec.category, list);
  }

  const included = new Set(overrides?.includedCategories ?? []);
  const excluded = new Set(overrides?.excludedCategories ?? []);

  const result: CategoryId[] = [];
  for (const category of CATEGORY_IDS) {
    const recs = byCategory.get(category);
    if (!recs || recs.length === 0) continue;
    if (excluded.has(category)) continue;
    if (included.has(category)) {
      result.push(category);
      continue;
    }

    const def = CATEGORY_DEFINITIONS[category];
    if (!def.discoverableByDefault) continue;

    // Default rule (ADR-0004 §4): hidden if EVERY record in the category carries a label or restriction
    const hasOrdinaryRecord = recs.some((rec) => {
      const { effectiveLabels, patientRestricted } = collectEffectiveSensitivity(
        rec,
        labels,
        restrictions,
        organizationPublicKeys[rec.originatingOrganizationId]?.publicKeyHex,
        patientPublicKeys,
      );
      return effectiveLabels.length === 0 && !patientRestricted;
    });

    if (hasOrdinaryRecord) {
      result.push(category);
    }
  }

  return result;
}

export interface WithheldCategoryWarning {
  category: CategoryId;
  withheldCount: number;
  totalCount: number;
  hasPatientRestricted: boolean;
  missingLabels: SensitivityLabel[];
  safetyCritical: boolean;
}

/**
 * ADR-0003 §5: Compute withheld-record warnings for the patient approval UI when a
 * selected category contains sensitive or patient-restricted records that won't be shared.
 */
export function computeWithheldWarnings(
  selectedCategories: readonly CategoryId[],
  includeSensitive: readonly SensitivityLabel[],
  records: readonly RecordVersion[],
  labels: readonly ClinicianLabelAssertion[],
  restrictions: readonly PatientRestriction[],
  targetOrganizationId: OrganizationId,
  organizationPublicKeys: Readonly<Record<OrganizationId, OrganizationPublicKey>>,
  patientPublicKeys: readonly string[],
  statusState?: EvaluatorStatusState,
): WithheldCategoryWarning[] {
  const warnings: WithheldCategoryWarning[] = [];

  for (const category of selectedCategories) {
    const recs = records.filter((rec) => {
      if (rec.category !== category) return false;
      if (rec.originatingOrganizationId === targetOrganizationId) return false;
      const status = deriveVersionStatus(
        rec,
        organizationPublicKeys[rec.originatingOrganizationId],
        statusState,
      );
      return status === 'current';
    });

    let withheldCount = 0;
    let hasPatientRestricted = false;
    const missingLabelSet = new Set<SensitivityLabel>();

    for (const rec of recs) {
      const { effectiveLabels, patientRestricted } = collectEffectiveSensitivity(
        rec,
        labels,
        restrictions,
        organizationPublicKeys[rec.originatingOrganizationId]?.publicKeyHex,
        patientPublicKeys,
      );
      const missingForRec = effectiveLabels.filter((l) => !includeSensitive.includes(l));
      if (patientRestricted || missingForRec.length > 0) {
        withheldCount += 1;
        if (patientRestricted) hasPatientRestricted = true;
        for (const l of missingForRec) missingLabelSet.add(l);
      }
    }

    if (withheldCount > 0) {
      warnings.push({
        category,
        withheldCount,
        totalCount: recs.length,
        hasPatientRestricted,
        missingLabels: Array.from(missingLabelSet).sort(),
        safetyCritical: CATEGORY_DEFINITIONS[category].safetyCritical,
      });
    }
  }

  return warnings;
}

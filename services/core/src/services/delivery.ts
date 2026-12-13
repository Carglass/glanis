import type {
  Conflict,
  DeliveryItem,
  DeliverySourceProof,
  Invalid,
  NotFound,
  Unauthorized,
} from "@glanis/api-contract";
import {
  type AuditEventInput,
  Crypto,
  type CryptoShape,
  canonicalBytes,
  type DeliveryBundle,
  type Digest,
  deliveryReceipt,
  digest,
  disclosureKeys,
  evaluateVerifiedGrant,
  hashCanonical,
  type KeyId,
  type LabelAssertion,
  type OrganizationId,
  type PatientRestriction,
  type PublicKey,
  type RecordVersion,
  type RecordVersionHeader,
  type Signed,
  type StatusAssertion,
  signingInput,
  statusKey,
  type VerifiedBundle,
  verifySignedBytes,
  verifySignedBytesWithKeys,
} from "@glanis/domain";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { conflict, invalid, notFound, unauthorized } from "../errors";
import { appendAudit, appendAuditBatch } from "../repos/audit";
import { getGrant } from "../repos/consent";
import { listOrganizationKeysForOrgs, lockOrganizationKeysForShare } from "../repos/organizations";
import { getLinkAuth, isValidDeviceTokenHash, type PatientLinkAuth } from "../repos/patients";
import {
  type BatchReceivedItem,
  getReceivedStates,
  insertDisclosuresBatch,
  insertReceivedBatch,
  insertVerifiedAttachments,
  listReceivedHeaders,
  type PrecomputedAttachment,
  type ReceivedHeader,
  receivedStatusKeys,
  storeReceivedStatus,
} from "../repos/received";
import { assertCurrentDeviceLink, expireDue } from "./consent";
import { CurrentDeviceTokenHash, type DevicePrincipal, nowIso, orgRead, orgTransaction } from "./context";
import { nodeVerifiedEvaluationContext } from "./evaluation-context";
import { reconcileHoldings } from "./retention";

/** One organization key whose signature on a copy of the assertion verified in Phase 1. */
interface LabelSigner {
  readonly keyId: KeyId;
  readonly publicKey: PublicKey;
  /** The copy that key signed, stored with it if Phase 2 picks this signer. */
  readonly assertion: Signed<LabelAssertion>;
}

/**
 * A label assertion, deduplicated by body, with every key that verifiably signed it: if one of
 * them is revoked before Phase 2, another still-valid signer keeps the label (it is never dropped
 * while valid evidence for it was received).
 */
interface Phase1LabelAssertion {
  readonly signedBytes: Uint8Array;
  readonly bodyHash: Digest;
  readonly signers: LabelSigner[];
}

const firstValidSigner = (a: Phase1LabelAssertion, isValid: (keyId: KeyId) => boolean): LabelSigner | undefined =>
  a.signers.find((s) => isValid(s.keyId));

interface Phase1Restriction {
  readonly restriction: Signed<PatientRestriction>;
  readonly signedBytes: Uint8Array;
  readonly bodyHash: Digest;
  readonly patientKeyId: KeyId;
  readonly patientKey: PublicKey;
  readonly linkGeneration: number;
}

interface Phase1Bundle {
  readonly raw: DeliveryBundle;
  readonly headerSignedBytes: Uint8Array;
  readonly contentCanonicalBytes: Uint8Array;
  readonly sourceLinkSignedBytes: Uint8Array;
  readonly bindingSignedBytes: Uint8Array;
  readonly headerKeyId: KeyId | undefined;
  readonly contentHashValid: boolean;
  readonly sourceLinkKeyId: KeyId | undefined;
  readonly sourceChainMetadataAndKaValid: boolean;
  readonly targetBindingKbValid: boolean;
  readonly labelAssertions: readonly Phase1LabelAssertion[];
  readonly restrictions: readonly Phase1Restriction[];
}

interface Phase1Result {
  readonly linkSnapshot: PatientLinkAuth;
  readonly bundles: readonly Phase1Bundle[];
  readonly reliedOrgKeyIds: readonly KeyId[];
  readonly allVerifiedLabelAssertions: readonly Phase1LabelAssertion[];
  readonly allVerifiedRestrictions: readonly Phase1Restriction[];
}

interface VerifiedProof {
  readonly proof: DeliverySourceProof;
  readonly sourceLinkSignedBytes: Uint8Array;
  readonly bindingSignedBytes: Uint8Array;
  readonly sourceLinkKeyId: KeyId | undefined;
  readonly sourceOrgId: OrganizationId;
  readonly sourceSubject: string;
  readonly kaValid: boolean;
  readonly kbValid: boolean;
}

function collectBatchOrgIds(proofs: readonly DeliverySourceProof[], items: readonly DeliveryItem[]): OrganizationId[] {
  const orgIds = new Set<OrganizationId>();
  for (const p of proofs) orgIds.add(p.sourceLink.body.organizationId);
  for (const item of items) {
    orgIds.add(item.version.header.body.organizationId);
    for (const a of item.labelAssertions ?? []) orgIds.add(a.body.organizationId);
  }
  return [...orgIds];
}

function verifyDeliveryPhase1(
  crypto: CryptoShape,
  device: DevicePrincipal,
  proofs: readonly DeliverySourceProof[],
  items: readonly DeliveryItem[],
  linkSnapshot: PatientLinkAuth,
  nonRevokedOrgKeys: ReadonlyMap<OrganizationId, readonly PublicKey[]>,
): Phase1Result {
  const reliedOrgKeyIds = new Set<KeyId>();
  const keysFor = (orgId: OrganizationId): readonly PublicKey[] => nonRevokedOrgKeys.get(orgId) ?? [];

  // Verify each shared `(sourceLink, binding)` proof once instead of once per record.
  const verifiedProofs: VerifiedProof[] = proofs.map((proof) => {
    const sourceLinkBody = proof.sourceLink.body;
    const sourceLinkSignedBytes = signingInput(sourceLinkBody);
    const bindingSignedBytes = signingInput(proof.binding.body);
    const sourceKeys = keysFor(sourceLinkBody.organizationId);
    const sourceLinkKeyId = verifySignedBytesWithKeys(
      crypto,
      sourceLinkSignedBytes,
      proof.sourceLink.signatures,
      sourceKeys,
    );
    if (sourceLinkKeyId) reliedOrgKeyIds.add(sourceLinkKeyId);

    const src = proof.binding.body.source;
    const tgt = proof.binding.body.target;
    const bindingMatchesLinkAndTarget =
      src.organizationId === sourceLinkBody.organizationId &&
      src.subject === sourceLinkBody.subject &&
      src.patientKey === sourceLinkBody.patientKey &&
      tgt.organizationId === device.organizationId &&
      tgt.subject === device.subject &&
      tgt.patientKey === linkSnapshot.patientKey;

    // K_A (source patient signature) is verified ONLY here in Phase 1 against sourceLink.body.patientKey.
    const kaValid =
      bindingMatchesLinkAndTarget &&
      verifySignedBytes(crypto, bindingSignedBytes, proof.binding.signatures, sourceLinkBody.patientKey);
    // K_B (recipient patient signature) is verified here against linkSnapshot.patientKey; Phase 2 re-checks
    // that linkSnapshot.patientKeyId is still the subject's current key for the locked link generation.
    const kbValid =
      bindingMatchesLinkAndTarget &&
      verifySignedBytes(crypto, bindingSignedBytes, proof.binding.signatures, linkSnapshot.patientKey);

    return {
      proof,
      sourceLinkSignedBytes,
      bindingSignedBytes,
      sourceLinkKeyId,
      sourceOrgId: sourceLinkBody.organizationId,
      sourceSubject: sourceLinkBody.subject,
      kaValid,
      kbValid,
    };
  });

  // Deduplicate and verify all label assertions & patient restrictions across the batch once.
  const verifiedLabelsByHash = new Map<Digest, Phase1LabelAssertion>();
  const verifiedRestrictionsByHash = new Map<Digest, Phase1Restriction>();

  for (const item of items) {
    for (const a of item.labelAssertions ?? []) {
      let bodyHash: Digest;
      let signedBytes: Uint8Array;
      try {
        bodyHash = hashCanonical(crypto, a.body);
        signedBytes = signingInput(a.body);
      } catch {
        continue;
      }
      const entry = verifiedLabelsByHash.get(bodyHash) ?? { signedBytes, bodyHash, signers: [] };
      for (const publicKey of keysFor(a.body.organizationId)) {
        const keyId = crypto.keyIdOf(publicKey);
        if (entry.signers.some((s) => s.keyId === keyId)) continue;
        if (!verifySignedBytes(crypto, signedBytes, a.signatures, publicKey)) continue;
        entry.signers.push({ keyId, publicKey, assertion: a });
        reliedOrgKeyIds.add(keyId);
      }
      if (entry.signers.length > 0) verifiedLabelsByHash.set(bodyHash, entry);
    }

    for (const r of item.restrictions ?? []) {
      if (r.body.organizationId !== device.organizationId || r.body.patientRef !== device.subject) continue;
      let bodyHash: Digest;
      let signedBytes: Uint8Array;
      try {
        bodyHash = hashCanonical(crypto, r.body);
        if (verifiedRestrictionsByHash.has(bodyHash)) continue;
        signedBytes = signingInput(r.body);
      } catch {
        continue;
      }
      if (!verifySignedBytes(crypto, signedBytes, r.signatures, linkSnapshot.patientKey)) continue;
      verifiedRestrictionsByHash.set(bodyHash, {
        restriction: r,
        signedBytes,
        bodyHash,
        patientKeyId: linkSnapshot.patientKeyId,
        patientKey: linkSnapshot.patientKey,
        linkGeneration: linkSnapshot.linkGeneration,
      });
    }
  }

  const allVerifiedLabelAssertions = [...verifiedLabelsByHash.values()];
  const allVerifiedRestrictions = [...verifiedRestrictionsByHash.values()];

  const phase1Bundles: Phase1Bundle[] = items.map((item) => {
    const vp = verifiedProofs[item.proofIndex] as VerifiedProof;
    const h = item.version.header.body;
    const headerSignedBytes = signingInput(h);
    const contentCanonicalBytes = canonicalBytes(item.version.content);

    const sourceKeys = keysFor(h.organizationId);
    const headerKeyId = verifySignedBytesWithKeys(
      crypto,
      headerSignedBytes,
      item.version.header.signatures,
      sourceKeys,
    );
    if (headerKeyId) reliedOrgKeyIds.add(headerKeyId);
    const contentHashValid = digest(crypto, contentCanonicalBytes) === h.contentHash;

    // Source organization's link is treated strictly as cryptographic evidence, NEVER a locked DB row.
    const proofMatchesRecord = vp.sourceOrgId === h.organizationId && vp.sourceSubject === h.subject;
    const sourceLinkKeyId = proofMatchesRecord ? vp.sourceLinkKeyId : undefined;

    // Re-attach every verified assertion in the batch that applies to this record/version.
    const matchingLabels = allVerifiedLabelAssertions.filter((a) => {
      const body = (a.signers[0] as LabelSigner).assertion.body;
      return body.organizationId === h.organizationId && body.recordId === h.recordId && body.versionId === h.versionId;
    });
    const matchingRestrictions = allVerifiedRestrictions.filter((r) => r.restriction.body.recordId === h.recordId);

    const raw: DeliveryBundle = {
      version: item.version,
      sourceLink: vp.proof.sourceLink,
      binding: vp.proof.binding,
      labelAssertions: item.labelAssertions ?? [],
      restrictions: item.restrictions ?? [],
    };

    return {
      raw,
      headerSignedBytes,
      contentCanonicalBytes,
      sourceLinkSignedBytes: vp.sourceLinkSignedBytes,
      bindingSignedBytes: vp.bindingSignedBytes,
      headerKeyId,
      contentHashValid,
      sourceLinkKeyId,
      sourceChainMetadataAndKaValid: sourceLinkKeyId !== undefined && vp.kaValid,
      targetBindingKbValid: proofMatchesRecord && vp.kbValid,
      labelAssertions: matchingLabels,
      restrictions: matchingRestrictions,
    };
  });

  return {
    linkSnapshot,
    bundles: phase1Bundles,
    reliedOrgKeyIds: [...reliedOrgKeyIds],
    allVerifiedLabelAssertions,
    allVerifiedRestrictions,
  };
}

/**
 * Two-phase delivery ingest:
 *
 * - **Phase 1 (no transaction, no org lock):** reads only the relevant organizations' public keys
 *   and this organization's patient link auth metadata, builds exact canonical bytes, and verifies
 *   EVERY ML-DSA-87 signature and content hash across the batch.
 * - **Phase 2 (inside `orgTransaction`, ZERO signature verification and ZERO content hashing):**
 *   acquires locks in fixed order (`audit_heads FOR UPDATE` -> `patient_links FOR SHARE` ->
 *   `organization_keys FOR SHARE` -> `grants FOR UPDATE`), re-checks device credential, current
 *   patient key, and non-revoked status of every relied-on org key (retired stays valid, revoked fails),
 *   evaluates `evaluateVerifiedGrant`, and commits holdings + attachments + disclosures + audit in
 *   batched SQL statements.
 */
export const ingestDelivery = (
  device: DevicePrincipal,
  grantId: string,
  proofs: readonly DeliverySourceProof[],
  bundles: readonly DeliveryItem[],
): Effect.Effect<
  { accepted: string[]; rejected: { versionId: string; reasons: string[] }[] },
  Invalid | NotFound | Conflict | Unauthorized | SqlError,
  SqlClient.SqlClient | Crypto
> =>
  Effect.gen(function* () {
    for (const item of bundles) {
      if (item.proofIndex < 0 || item.proofIndex >= proofs.length) {
        return yield* invalid(`Delivery bundle proofIndex ${item.proofIndex} is out of range`);
      }
    }
    const crypto = yield* Crypto;
    const currentTokenHash = yield* CurrentDeviceTokenHash;

    // ── Phase 1: Targeted read-only snapshot + ALL signature verification OUTSIDE orgTransaction ──
    const relevantOrgs = collectBatchOrgIds(proofs, bundles);
    const relevantOrgKeys = yield* listOrganizationKeysForOrgs(relevantOrgs);
    const nonRevokedOrgKeys = new Map<OrganizationId, PublicKey[]>();
    for (const k of relevantOrgKeys) {
      if (k.status === "revoked") continue;
      const list = nonRevokedOrgKeys.get(k.organizationId) ?? [];
      list.push(k.publicKey);
      nonRevokedOrgKeys.set(k.organizationId, list);
    }

    const linkSnapshot = yield* orgRead(device.organizationId, getLinkAuth(device.organizationId, device.subject));
    if (!linkSnapshot || linkSnapshot.deviceRevokedAt !== null) {
      return yield* unauthorized("Device credential has been revoked");
    }
    if (currentTokenHash !== undefined && !isValidDeviceTokenHash(linkSnapshot, currentTokenHash)) {
      return yield* unauthorized("Device credential is no longer valid");
    }

    const phase1 = verifyDeliveryPhase1(crypto, device, proofs, bundles, linkSnapshot, nonRevokedOrgKeys);

    // ── Phase 2: Commit inside orgTransaction with fixed lock order and ZERO cryptography ──
    return yield* orgTransaction(
      device.organizationId,
      Effect.gen(function* () {
        // Lock order #1: audit_heads FOR UPDATE (acquired by orgTransaction).
        // Lock order #2: Authorization row — this organization's patient_links row FOR SHARE.
        const lockedLink = yield* getLinkAuth(device.organizationId, device.subject, { lock: "share" });
        if (!lockedLink || lockedLink.deviceRevokedAt !== null) {
          return yield* unauthorized("Device credential has been revoked");
        }
        if (currentTokenHash !== undefined && !isValidDeviceTokenHash(lockedLink, currentTokenHash)) {
          return yield* unauthorized("Device credential is no longer valid");
        }
        const patientKeyCurrent =
          lockedLink.patientKeyId === phase1.linkSnapshot.patientKeyId &&
          lockedLink.linkGeneration === phase1.linkSnapshot.linkGeneration;

        // Lock order #3: Relied-on key-directory rows FOR SHARE in deterministic key_id order.
        const keyStatuses = yield* lockOrganizationKeysForShare(phase1.reliedOrgKeyIds);
        // Retired keys stay valid for verification; only revoked (or missing) keys are rejected.
        const isOrgKeyValid = (keyId: KeyId | undefined): boolean => {
          if (!keyId) return false;
          const status = keyStatuses.get(keyId);
          return status === "active" || status === "retired";
        };

        // Clock read under the organization lock, and overdue expiries processed first.
        const at = yield* nowIso;
        yield* expireDue(device.organizationId, device.subject, at);

        // Lock order #4: Target grant row FOR UPDATE.
        const stored = yield* getGrant(device.organizationId, grantId, { lock: true });
        if (!stored || stored.grant.body.patientRef !== device.subject) return yield* notFound("Grant");
        if (stored.status !== "active") return yield* conflict(`Grant is ${stored.status}`);

        // Filter Phase 1 verified attachments by Phase 2 locked key statuses (zero crypto).
        const survivingAttachments: PrecomputedAttachment[] = [];
        for (const a of phase1.allVerifiedLabelAssertions) {
          const signer = firstValidSigner(a, isOrgKeyValid);
          if (!signer) continue;
          survivingAttachments.push({
            kind: "label-assertion",
            recordId: signer.assertion.body.recordId,
            object: signer.assertion,
            bodyHash: a.bodyHash,
            signedBytes: a.signedBytes,
            signerKey: signer.publicKey,
            signerKeyId: signer.keyId,
            linkGeneration: lockedLink.linkGeneration,
          });
        }
        if (patientKeyCurrent) {
          for (const r of phase1.allVerifiedRestrictions) {
            survivingAttachments.push({
              kind: "patient-restriction",
              recordId: r.restriction.body.recordId,
              object: r.restriction,
              bodyHash: r.bodyHash,
              signedBytes: r.signedBytes,
              signerKey: r.patientKey,
              signerKeyId: r.patientKeyId,
              linkGeneration: r.linkGeneration,
            });
          }
        }

        // Verified labels and restrictions are stored first in one batch, whatever happens to the
        // records they are about: they only ever narrow access, and must outlive any copy.
        let reconcile =
          (yield* insertVerifiedAttachments(device.organizationId, device.subject, survivingAttachments, at)) > 0;

        // Pre-verified versions in this batch that survived Phase 2 org-key checks count for supersession.
        const verifiedBatchVersions: RecordVersion[] = [];
        for (const pb of phase1.bundles) {
          if (pb.contentHashValid && isOrgKeyValid(pb.headerKeyId)) {
            verifiedBatchVersions.push(pb.raw.version);
          }
        }

        const heldHeaders = yield* listReceivedHeaders(device.organizationId, device.subject);
        const { ctx, grants, attachments } = yield* nodeVerifiedEvaluationContext(
          device.organizationId,
          device.subject,
          at,
          heldHeaders,
          verifiedBatchVersions,
          { linkVerified: true },
        );

        const withdrawn = yield* receivedStatusKeys(device.organizationId, device.subject);
        const receipts: string[] = [];
        const accepted: string[] = [];
        const rejected: { versionId: string; reasons: string[] }[] = [];
        // Check cross-patient collision for incoming version IDs (the patient's own held versions are in heldHeaders).
        const existingStates = yield* getReceivedStates(
          device.organizationId,
          phase1.bundles.map((pb) => pb.raw.version.header.body.versionId),
        );

        const toInsert: BatchReceivedItem[] = [];
        const newHeaders: ReceivedHeader[] = [];
        const disclosures: { grantId: string; header: RecordVersionHeader }[] = [];

        for (const pb of phase1.bundles) {
          const h = pb.raw.version.header.body;
          const versionId = h.versionId;
          const existing = existingStates.get(versionId);
          if (existing && existing.subject !== device.subject) {
            rejected.push({ versionId, reasons: ["version-held-for-another-patient"] });
            continue;
          }
          if (existing?.state === "sealed") reconcile = true;

          const validLabels = pb.labelAssertions.flatMap((a) => {
            const signer = firstValidSigner(a, isOrgKeyValid);
            return signer ? [signer.assertion] : [];
          });
          const validRestrictions = patientKeyCurrent ? pb.restrictions.map((r) => r.restriction) : [];

          const verifiedBundle: VerifiedBundle = {
            version: pb.raw.version,
            recordVerified: pb.contentHashValid && isOrgKeyValid(pb.headerKeyId),
            sourceChainVerified:
              pb.sourceChainMetadataAndKaValid &&
              isOrgKeyValid(pb.sourceLinkKeyId) &&
              pb.targetBindingKbValid &&
              patientKeyCurrent,
            labelAssertions: validLabels,
            restrictions: validRestrictions,
          };

          const evaluation = evaluateVerifiedGrant(stored.grant, verifiedBundle, ctx, "delivery");
          if (!evaluation.covered) {
            rejected.push({ versionId, reasons: evaluation.reasons });
            continue;
          }
          const header = pb.raw.version.header.body;
          const keys = disclosureKeys(header);
          if (keys.some((key) => withdrawn.has(key))) {
            rejected.push({ versionId, reasons: ["record-retracted"] });
            continue;
          }
          receipts.push(deliveryReceipt(crypto, grantId, pb.raw.version.header));
          if (!existing) {
            const cleanBundle: DeliveryBundle = {
              version: pb.raw.version,
              sourceLink: pb.raw.sourceLink,
              binding: pb.raw.binding,
              labelAssertions: validLabels,
              restrictions: validRestrictions,
            };
            toInsert.push({
              bundle: cleanBundle,
              precomputed: {
                headerSignedBytes: pb.headerSignedBytes,
                contentCanonicalBytes: pb.contentCanonicalBytes,
                sourceLinkSignedBytes: pb.sourceLinkSignedBytes,
                bindingSignedBytes: pb.bindingSignedBytes,
              },
            });
            newHeaders.push({
              organizationId: device.organizationId,
              versionId: h.versionId,
              recordId: h.recordId,
              subject: device.subject,
              sourceOrgId: h.organizationId,
              category: h.category,
              headerBody: h,
              state: "active",
              firstAccessedAt: null,
              receivedAt: at,
            });
            existingStates.set(versionId, { subject: device.subject, state: "active" });
            // Disclosed under every active grant that covers it, not only the one delivering it.
            reconcile = true;
          }
          disclosures.push({ grantId, header });
          accepted.push(versionId);
        }

        yield* insertReceivedBatch(device.organizationId, device.subject, toInsert, at, lockedLink.linkGeneration);
        yield* insertDisclosuresBatch(device.organizationId, disclosures, at);

        const actor = { kind: "patient" as const, id: device.subject };
        const auditInputs: AuditEventInput[] = [];
        if (accepted.length) {
          auditInputs.push({
            type: "records-delivered",
            at,
            actor,
            subject: device.subject,
            details: { grantId, versionIds: accepted, receipts },
          });
        }
        if (rejected.length) {
          auditInputs.push({
            type: "delivery-rejected",
            at,
            actor,
            subject: device.subject,
            details: { grantId, rejected },
          });
        }
        yield* appendAuditBatch(device.organizationId, auditInputs);

        if (reconcile) {
          yield* reconcileHoldings(
            device.organizationId,
            device.subject,
            at,
            actor,
            { grantId, reason: "delivery" },
            {
              linkVerified: true,
              held: [...newHeaders, ...heldHeaders],
              grants,
              attachments,
              withdrawn,
            },
          );
        }
        return { accepted, rejected };
      }),
    );
  });

/** The issuer signs the notice. A prior disclosure authorizes it even after grant expiry. */
export const receiveStatus = (device: DevicePrincipal, assertion: Signed<StatusAssertion>) =>
  Effect.gen(function* () {
    const keys = (yield* listOrganizationKeysForOrgs([assertion.body.organizationId])).filter(
      (k) => k.status !== "revoked",
    );
    const keyId = verifySignedBytesWithKeys(
      yield* Crypto,
      signingInput(assertion.body),
      assertion.signatures,
      keys.map((k) => k.publicKey),
    );
    if (!keyId) return yield* invalid("Invalid issuer signature on record status");
    return yield* orgTransaction(
      device.organizationId,
      Effect.gen(function* () {
        yield* assertCurrentDeviceLink(device);
        const status = (yield* lockOrganizationKeysForShare([keyId])).get(keyId);
        if (status !== "active" && status !== "retired") return yield* invalid("Issuer key is no longer valid");
        const at = yield* nowIso;
        const result = yield* storeReceivedStatus(device.organizationId, device.subject, assertion, at);
        if (result === "unknown") return yield* notFound("Disclosure");
        if (result === "stored") {
          const actor = { kind: "patient" as const, id: device.subject };
          yield* appendAudit(device.organizationId, {
            type: "record-status-received",
            at,
            actor,
            subject: device.subject,
            details: { statusKey: statusKey(assertion.body), status: assertion.body.status },
          });
          yield* reconcileHoldings(device.organizationId, device.subject, at, actor, { reason: "record-status" });
        }
        return { appliedAt: at };
      }),
    );
  });
